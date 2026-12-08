import { readFile, rename, rm, writeFile } from 'node:fs/promises';

const TOKEN_URL = 'https://secure.soundcloud.com/oauth/token';
export const SOUNDCLOUD_TOKEN_FILE = 'soundcloud-token.json';
/** Refresh an hour early so a long cleanup never runs into the expiry. */
const REFRESH_MARGIN_MS = 60 * 60_000;

interface StoredTokens {
	accessToken: string;
	refreshToken: string;
	/** The SC_REFRESH_TOKEN this chain started from; a new one replaces the file. */
	seed: string;
}

export interface SoundcloudTokenRefresherOptions {
	clientId: string;
	refreshToken: string;
	accessToken?: string;
	file?: string;
	fetch?: (input: string, init: RequestInit) => Promise<Response>;
	now?: () => number;
}

/** A refresh SoundCloud answered with an error status. */
export class SoundcloudTokenRefreshError extends Error {
	constructor(readonly status: number) {
		super(
			`SoundCloud token refresh failed with HTTP ${status}. Log in again with \`bun start --login\`.`,
		);
		this.name = 'SoundcloudTokenRefreshError';
	}
}

/** Expiry of a JWT access token in ms, or null for classic `2-…` tokens. */
export function tokenExpiresAt(token: string): number | null {
	const payload = token.split('.')[1];
	if (!payload) return null;
	try {
		const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString());
		return typeof exp === 'number' ? exp * 1000 : null;
	} catch {
		return null;
	}
}

/**
 * Keeps a SoundCloud web login alive. Its JWT access tokens last 24 hours and
 * every refresh replaces the refresh token, so the latest pair is saved to a
 * file. The file also lets other processes in the same folder reuse it.
 */
export class SoundcloudTokenRefresher {
	private tokens: StoredTokens | null = null;
	private refreshing: Promise<string> | null = null;
	private readonly file: string;
	private readonly fetch: NonNullable<SoundcloudTokenRefresherOptions['fetch']>;
	private readonly now: () => number;

	constructor(private readonly options: SoundcloudTokenRefresherOptions) {
		this.file = options.file ?? SOUNDCLOUD_TOKEN_FILE;
		this.fetch = options.fetch ?? fetch;
		this.now = options.now ?? Date.now;
	}

	async accessToken(): Promise<string> {
		if (this.tokens && this.isFresh(this.tokens.accessToken)) {
			return this.tokens.accessToken;
		}
		this.refreshing ??= this.loadOrRefresh().finally(() => {
			this.refreshing = null;
		});
		return this.refreshing;
	}

	private isFresh(token: string): boolean {
		if (!token) return false;
		const expiresAt = tokenExpiresAt(token);
		return expiresAt === null || expiresAt - this.now() > REFRESH_MARGIN_MS;
	}

	private async loadOrRefresh(): Promise<string> {
		// Another process may have refreshed since this one last looked.
		this.tokens = await this.load();
		if (this.isFresh(this.tokens.accessToken)) return this.tokens.accessToken;

		let response = await this.requestRefresh(this.tokens.refreshToken);
		if (!response.ok) {
			// Another process may have used this refresh token first and saved
			// its successor in the meantime; try that one once.
			const latest = await this.load();
			if (latest.refreshToken === this.tokens.refreshToken) {
				throw new SoundcloudTokenRefreshError(response.status);
			}
			this.tokens = latest;
			if (this.isFresh(latest.accessToken)) return latest.accessToken;
			response = await this.requestRefresh(latest.refreshToken);
			if (!response.ok) {
				throw new SoundcloudTokenRefreshError(response.status);
			}
		}
		const body = (await response.json()) as {
			access_token?: unknown;
			refresh_token?: unknown;
		};
		if (typeof body.access_token !== 'string') {
			throw new Error('SoundCloud token refresh returned no access token.');
		}
		this.tokens = {
			accessToken: body.access_token,
			refreshToken:
				typeof body.refresh_token === 'string'
					? body.refresh_token
					: this.tokens.refreshToken,
			seed: this.tokens.seed,
		};
		await this.save(this.tokens);
		return this.tokens.accessToken;
	}

	private requestRefresh(refreshToken: string): Promise<Response> {
		return this.fetch(TOKEN_URL, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
				Origin: 'https://soundcloud.com',
				Referer: 'https://soundcloud.com/',
			},
			body: new URLSearchParams({
				client_id: this.options.clientId,
				grant_type: 'refresh_token',
				refresh_token: refreshToken,
			}),
			signal: AbortSignal.timeout(15_000),
		});
	}

	private async load(): Promise<StoredTokens> {
		const seed = this.options.refreshToken;
		try {
			const stored = JSON.parse(
				await readFile(this.file, 'utf8'),
			) as Partial<StoredTokens>;
			if (
				stored.seed === seed &&
				typeof stored.accessToken === 'string' &&
				typeof stored.refreshToken === 'string'
			) {
				return stored as StoredTokens;
			}
		} catch {
			// No saved chain yet.
		}
		return {
			accessToken: this.options.accessToken ?? '',
			refreshToken: seed,
			seed,
		};
	}

	private async save(tokens: StoredTokens): Promise<void> {
		const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
		try {
			await writeFile(temporary, `${JSON.stringify(tokens, null, 2)}\n`, {
				mode: 0o600,
			});
			await rename(temporary, this.file);
		} finally {
			await rm(temporary, { force: true }).catch(() => {});
		}
	}
}

/**
 * Shared so every user in this process rotates the same `.env` login. A new
 * login (`bun start --login`) changes the seed and gets a new refresher.
 */
let envRefresher: { key: string; refresher: SoundcloudTokenRefresher } | null =
	null;

export function envSoundcloudTokenRefresher(
	clientId: string,
	refreshToken: string,
	accessToken?: string,
): SoundcloudTokenRefresher {
	const key = `${clientId}\n${refreshToken}`;
	if (envRefresher?.key !== key) {
		envRefresher = {
			key,
			refresher: new SoundcloudTokenRefresher({
				clientId,
				refreshToken,
				accessToken,
			}),
		};
	}
	return envRefresher.refresher;
}

/**
 * The current access token of the `.env` login, renewed when needed. JWT
 * access tokens expire after a day, so the `oauth_token` saved in
 * soundcloud-cookies.json goes stale long before the cookie does.
 */
export async function envSoundcloudAccessToken(): Promise<string | undefined> {
	const clientId = process.env.SC_CLIENT_ID;
	const refreshToken = process.env.SC_REFRESH_TOKEN?.trim();
	const oauthToken = process.env.SC_OAUTH_TOKEN || undefined;
	// An expired token must not replace a cookie that may still work.
	const expiresAt = oauthToken ? tokenExpiresAt(oauthToken) : null;
	const fallback =
		expiresAt !== null && expiresAt <= Date.now() ? undefined : oauthToken;
	if (!clientId || !refreshToken) return fallback;
	try {
		return await envSoundcloudTokenRefresher(
			clientId,
			refreshToken,
			oauthToken,
		).accessToken();
	} catch {
		return fallback;
	}
}
