import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { CookieData } from 'puppeteer';
import { loadCookies } from './utils';

const TOKEN_URL = 'https://secure.soundcloud.com/oauth/token';
export const SOUNDCLOUD_TOKEN_FILE = 'soundcloud-token.json';
const LOGIN_HINT = 'Log in again with `bun start --login`.';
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
	/** How to sign in again, for the error when SoundCloud rejects the login. */
	loginHint?: string;
	fetch?: (input: string, init: RequestInit) => Promise<Response>;
	now?: () => number;
}

/** A refresh SoundCloud answered with an error status. */
export class SoundcloudTokenRefreshError extends Error {
	constructor(
		readonly status: number,
		loginHint = LOGIN_HINT,
	) {
		super(`SoundCloud token refresh failed with HTTP ${status}. ${loginHint}`);
		this.name = 'SoundcloudTokenRefreshError';
	}
}

function tokenClaims(token: string): Record<string, unknown> | null {
	const payload = token.split('.')[1];
	if (!payload) return null;
	try {
		const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
		return claims && typeof claims === 'object' ? claims : null;
	} catch {
		return null;
	}
}

/** The account a JWT access token belongs to (`soundcloud:users:<id>`), or null. */
export function tokenAccount(token: string): string | null {
	const sub = tokenClaims(token)?.sub;
	return typeof sub === 'string' && sub ? sub : null;
}

/** Expiry of a JWT access token in ms, or null for classic `2-…` tokens. */
export function tokenExpiresAt(token: string): number | null {
	const exp = tokenClaims(token)?.exp;
	return typeof exp === 'number' ? exp * 1000 : null;
}

/**
 * Keeps a SoundCloud web login alive. Its JWT access tokens last 24 hours and
 * every refresh replaces the refresh token, so the latest pair is saved to a
 * file. The file also lets other processes in the same folder reuse it.
 */
export class SoundcloudTokenRefresher {
	private tokens: StoredTokens | null = null;
	private refreshing: Promise<string> | null = null;
	private retired = false;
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

	/**
	 * After a sign-out: waits for a renewal that is under way and keeps it from
	 * writing the tokens to the file again.
	 */
	async retire(): Promise<void> {
		this.retired = true;
		await this.refreshing?.catch(() => {});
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
				throw new SoundcloudTokenRefreshError(
					response.status,
					this.options.loginHint,
				);
			}
			this.tokens = latest;
			if (this.isFresh(latest.accessToken)) return latest.accessToken;
			response = await this.requestRefresh(latest.refreshToken);
			if (!response.ok) {
				throw new SoundcloudTokenRefreshError(
					response.status,
					this.options.loginHint,
				);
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
		if (this.retired) return;
		const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
		try {
			await writeFile(temporary, `${JSON.stringify(tokens, null, 2)}\n`, {
				mode: 0o600,
			});
			if (!this.retired) await rename(temporary, this.file);
		} finally {
			await rm(temporary, { force: true }).catch(() => {});
		}
	}
}

/**
 * Shared so every user in this process rotates the same `.env` login. A new
 * login (`bun start --login`) changes the seed and gets a new refresher. Each
 * account's login has its own token file.
 */
const envRefreshers = new Map<
	string,
	{ key: string; refresher: SoundcloudTokenRefresher }
>();

export function envSoundcloudTokenRefresher(
	clientId: string,
	refreshToken: string,
	accessToken?: string,
	{
		file = SOUNDCLOUD_TOKEN_FILE,
		loginHint,
	}: Pick<SoundcloudTokenRefresherOptions, 'file' | 'loginHint'> = {},
): SoundcloudTokenRefresher {
	const key = `${clientId}\n${refreshToken}`;
	const current = envRefreshers.get(file);
	if (current?.key === key) return current.refresher;
	const refresher = new SoundcloudTokenRefresher({
		clientId,
		refreshToken,
		accessToken,
		file,
		loginHint,
	});
	envRefreshers.set(file, { key, refresher });
	return refresher;
}

export interface SoundcloudLoginCheck {
	state: 'valid' | 'invalid' | 'unverifiable';
	/** The account's name, when SoundCloud answered. */
	username: string | null;
}

/**
 * Renews the login when needed and reads `/me` once. Only a rejection counts
 * as invalid; network errors, rate limits and server errors are unverifiable.
 */
export async function checkSoundcloudAccess(
	clientId: string,
	accessToken: () => Promise<string>,
	request: (input: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<SoundcloudLoginCheck> {
	const answer = (
		state: SoundcloudLoginCheck['state'],
		username: string | null = null,
	) => ({ state, username });
	let token: string;
	try {
		token = await accessToken();
	} catch (error) {
		return answer(
			error instanceof SoundcloudTokenRefreshError &&
				[400, 401, 403].includes(error.status)
				? 'invalid'
				: 'unverifiable',
		);
	}
	try {
		const response = await request(
			`https://api-v2.soundcloud.com/me?${new URLSearchParams({ client_id: clientId })}`,
			{
				headers: {
					Origin: 'https://soundcloud.com',
					Referer: 'https://soundcloud.com/',
					Authorization: `OAuth ${token}`,
				},
				signal: AbortSignal.timeout(15_000),
			},
		);
		if (response.ok) {
			const me = (await response.json().catch(() => null)) as {
				username?: unknown;
			} | null;
			return answer(
				'valid',
				typeof me?.username === 'string' ? me.username : null,
			);
		}
		await response.body?.cancel();
		return answer(
			response.status === 401 || response.status === 403
				? 'invalid'
				: 'unverifiable',
		);
	} catch {
		return answer('unverifiable');
	}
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

const AUTHORIZE_HOST = 'api-auth.soundcloud.com';
const AUTHORIZE_SESSION_COOKIE = '_soundcloud_session';
/** Name and domain, with or without the leading dot browsers may save. */
const cookieKey = (cookie: CookieData) =>
	`${cookie.name}@${(cookie.domain ?? '').replace(/^\./, '')}`;

/**
 * The access token inside api-auth's session cookie, a signed
 * `base64(token)--signature` value.
 */
export function authorizeSessionToken(value: string): string {
	const sealed = value.replace(/^"|"$/g, '').split('--')[0] ?? '';
	return Buffer.from(sealed, 'base64').toString();
}

/** A `Set-Cookie` header as a cookie of `host`; `deleted` for `Max-Age=0`. */
function parseSetCookie(
	header: string,
	host: string,
): { cookie: CookieData; deleted: boolean } | null {
	const [pair = '', ...attributes] = header.split(';');
	const eq = pair.indexOf('=');
	if (eq <= 0) return null;
	const cookie: CookieData = {
		name: pair.slice(0, eq).trim(),
		value: pair.slice(eq + 1).trim(),
		domain: host,
		path: '/',
	};
	let deleted = false;
	for (const attribute of attributes) {
		const [key = '', value = ''] = attribute
			.split('=', 2)
			.map((part) => part.trim());
		switch (key.toLowerCase()) {
			case 'domain':
				cookie.domain = `.${value.replace(/^\./, '')}`;
				break;
			case 'path':
				cookie.path = value;
				break;
			case 'max-age':
				deleted = Number(value) <= 0;
				cookie.expires = Date.now() / 1000 + Number(value);
				break;
			case 'secure':
				cookie.secure = true;
				break;
			case 'httponly':
				cookie.httpOnly = true;
				break;
		}
	}
	return { cookie, deleted };
}

export interface LoadSoundcloudCookiesOptions {
	accessToken?: () => Promise<string | undefined>;
	fetch?: (input: string, init: RequestInit) => Promise<Response>;
	now?: () => number;
	log?: (line: string) => void;
}

/**
 * soundcloud-cookies.json for a gate browser. Gates connect SoundCloud through
 * api-auth.soundcloud.com, whose session cookie only wraps an access token, so
 * it stops working a day after the sign-in although the cookie lasts a week.
 * SoundCloud's web app re-seals it with every new token; this does the same
 * with the `.env` login's current token, if it is the same account.
 */
export async function loadSoundcloudCookies(
	file = 'soundcloud-cookies.json',
	{
		accessToken = envSoundcloudAccessToken,
		fetch: request = fetch,
		now = Date.now,
		log = console.log,
	}: LoadSoundcloudCookiesOptions = {},
): Promise<CookieData[]> {
	const cookies = await loadCookies(file);
	const session = cookies.find(
		(cookie) =>
			cookieKey(cookie) === `${AUTHORIZE_SESSION_COOKIE}@${AUTHORIZE_HOST}`,
	);
	if (!session) return cookies;
	const sealed = authorizeSessionToken(session.value);
	const expiresAt = tokenExpiresAt(sealed);
	if (expiresAt === null || expiresAt - now() > REFRESH_MARGIN_MS) {
		return cookies;
	}

	const token = await accessToken();
	const claims = token ? tokenClaims(token) : null;
	if (
		!token ||
		!claims ||
		claims.sub !== tokenClaims(sealed)?.sub ||
		typeof claims.client_id !== 'string'
	) {
		return cookies;
	}
	try {
		const response = await request(
			`https://${AUTHORIZE_HOST}/connect/session?client_id=${encodeURIComponent(claims.client_id)}`,
			{
				method: 'POST',
				headers: {
					Accept: 'application/json',
					'Content-Type': 'application/json',
					Origin: 'https://soundcloud.com',
					Referer: 'https://soundcloud.com/',
				},
				body: JSON.stringify({ session: { access_token: token } }),
				signal: AbortSignal.timeout(15_000),
			},
		);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const answer = response.headers
			.getSetCookie()
			.map((header) => parseSetCookie(header, AUTHORIZE_HOST))
			.filter((parsed) => parsed !== null);
		const renewed = answer
			.filter(({ deleted }) => !deleted)
			.map(({ cookie }) => cookie);
		if (!renewed.some((cookie) => cookie.name === AUTHORIZE_SESSION_COOKIE)) {
			throw new Error('no session cookie in the answer');
		}
		// Set and deleted cookies both replace their saved copies.
		const replaced = new Set(answer.map(({ cookie }) => cookieKey(cookie)));
		return [
			...cookies.filter((cookie) => !replaced.has(cookieKey(cookie))),
			...renewed,
		];
	} catch (error) {
		log(
			`Could not renew the SoundCloud gate session (${error instanceof Error ? error.message : String(error)}); a gate may ask to sign in.`,
		);
		return cookies;
	}
}
