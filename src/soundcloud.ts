import { confirm } from '@inquirer/prompts';
import Soundcloud, {
	type SoundcloudPlaylist,
	type SoundcloudTrack,
	type SoundcloudTrackSearch,
	type SoundcloudUser,
} from 'soundcloud.ts';
import { chromeCurl } from './chromeCurl';
import {
	envSoundcloudTokenRefresher,
	SoundcloudTokenRefreshError,
	type SoundcloudTokenRefresher,
} from './soundcloudAuth';
import { SoundcloudReadQueue } from './soundcloudReadQueue';
import {
	extractAndResolveGateUrl,
	extractCaptchaDeliveryUrl,
	type GateProvider,
	loadCookies,
} from './utils';

const MAX_ARTWORK_BYTES = 20 * 1024 * 1024;

const GATE_PROVIDER_LABELS: Record<GateProvider, string> = {
	droploud: 'Droploud',
	fangate: 'Fangate',
	backyardmix: 'Backyard Mix',
	artistfy: 'Artistfy',
	gaterush: 'GateRush',
	downloadgater: 'DownloadGater',
	stillhype: 'StillHype',
	pumpyoursound: 'PumpYourSound',
	mypresskit: 'MyPressKit',
	direct: 'direct download',
	bandcamp: 'Bandcamp',
	soundcloud: 'SoundCloud',
	hypeddit: 'Hypeddit',
};

interface SoundcloudCredentials {
	clientId: string;
	oauthToken: string;
}

interface SoundcloudClientOptions {
	credentials?: SoundcloudCredentials;
	readQueue?: SoundcloudReadQueue;
}

interface ManagedAccountExport {
	me: Record<string, unknown>;
	followedUsers: SoundcloudUser[];
	likedTracks: SoundcloudTrack[];
	repostedTracks: SoundcloudTrack[];
	ownedPlaylists: SoundcloudPlaylist[];
	repostedPlaylists: SoundcloudPlaylist[];
}

export type SoundcloudLoginState =
	'valid' | 'missing' | 'invalid' | 'unverifiable';

/** True when `.env` holds enough for a SoundCloud login. */
export function hasSoundcloudLogin(): boolean {
	const env = process.env;
	return Boolean(
		env.SC_CLIENT_ID && (env.SC_OAUTH_TOKEN || env.SC_REFRESH_TOKEN?.trim()),
	);
}

/** One line for a failed cleanup item, instead of a stack trace dump. */
function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** soundcloud.ts reports an HTTP error as "Status code <n>". */
function isNotFound(error: unknown): boolean {
	return error instanceof Error && /^Status code 404$/.test(error.message);
}

type MutateMethod = 'PUT' | 'POST' | 'DELETE';

/** An id collection lists plain ids or objects with one. */
function idOf(entry: number | { id?: number | string } | null | undefined) {
	return typeof entry === 'number' ? entry : Number(entry?.id);
}

/** Why SoundCloud refused a write that was already sent the way Chrome sends it. */
function refusedError(status: number, body: string): Error {
	const blocked =
		!!extractCaptchaDeliveryUrl(body) || /you have been blocked/i.test(body);
	return new Error(
		blocked
			? `SoundCloud's bot protection (DataDome) refused it (HTTP ${status}). Set SC_API_PROXY or CLOAKBROWSER_PROXY to a residential proxy and retry.`
			: status
				? `SoundCloud refused it (HTTP ${status})`
				: `SoundCloud did not answer: ${body.slice(0, 200) || 'curl failed'}`,
	);
}

/** What an account cleanup did, and how many items SoundCloud refused. */
export interface CleanupResult {
	unfollowed: number;
	unliked: number;
	deletedComments: number;
	deletedReposts: number;
	failed: number;
	/** Why the first refused item failed. */
	firstError: string | null;
	/** One track's cleanup could not tell whom its gate followed, so it unfollowed nobody. */
	unfollowsSkipped?: boolean;
}

/** Users an account follows, or that a gate made it follow. */
export interface AccountFollowings {
	accountId: string;
	ids: Set<number>;
}

export class SoundcloudClient {
	private soundcloud: Soundcloud;
	private readonly clientId: string;
	private readonly readQueue: SoundcloudReadQueue;
	private readonly tokenRefresher?: SoundcloudTokenRefresher;

	constructor(options?: SoundcloudClientOptions) {
		this.readQueue = options?.readQueue ?? new SoundcloudReadQueue();
		const clientId = options?.credentials?.clientId ?? process.env.SC_CLIENT_ID;
		const oauthToken =
			options?.credentials?.oauthToken ?? process.env.SC_OAUTH_TOKEN;
		const refreshToken = options?.credentials
			? undefined
			: process.env.SC_REFRESH_TOKEN?.trim();

		if (!clientId || (!oauthToken && !refreshToken)) {
			throw new Error(
				'SC_CLIENT_ID and SC_REFRESH_TOKEN or SC_OAUTH_TOKEN are required. Please set them in your .env file.',
			);
		}

		this.clientId = clientId;
		this.soundcloud = new Soundcloud(clientId, oauthToken);
		if (refreshToken) {
			this.tokenRefresher = envSoundcloudTokenRefresher(
				clientId,
				refreshToken,
				oauthToken,
			);
		}
	}

	/**
	 * Start check: renews the login when needed and reads `/me` once. Only a
	 * rejection counts as invalid; network errors, rate limits and server errors
	 * are unverifiable.
	 */
	async checkLogin(): Promise<Exclude<SoundcloudLoginState, 'missing'>> {
		try {
			await this.refreshLogin();
		} catch (error) {
			return error instanceof SoundcloudTokenRefreshError &&
				[400, 401, 403].includes(error.status)
				? 'invalid'
				: 'unverifiable';
		}
		try {
			const url = new URL('https://api-v2.soundcloud.com/me');
			url.searchParams.set('client_id', this.clientId);
			const response = await fetch(url, {
				headers: {
					...this.soundcloud.api.headers,
					Authorization: `OAuth ${this.soundcloud.api.oauthToken ?? ''}`,
				},
				signal: AbortSignal.timeout(15_000),
			});
			await response.body?.cancel();
			if (response.ok) return 'valid';
			return response.status === 401 || response.status === 403
				? 'invalid'
				: 'unverifiable';
		} catch {
			return 'unverifiable';
		}
	}

	/** Swaps in a renewed access token before calls that need the account. */
	private async refreshLogin(): Promise<void> {
		if (!this.tokenRefresher) return;
		const token = await this.tokenRefresher.accessToken();
		if (token === this.soundcloud.api.oauthToken) return;
		// soundcloud.ts keeps the token in static fields, so rebuild the client.
		this.soundcloud = new Soundcloud(this.clientId, token);
		process.env.SC_OAUTH_TOKEN = token;
	}

	/**
	 * Chrome-TLS curl with argv + optional stdin; never throws on non-zero exit.
	 * Like the Bun fallback, it gives up after 30 s instead of waiting forever.
	 */
	private async runCurl(
		curlCommand: string[],
		args: string[],
		stdin?: string,
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		const proc = Bun.spawn([...curlCommand, '--max-time', '30', ...args], {
			stdin: stdin !== undefined ? new Response(stdin) : 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { stdout, stderr, exitCode };
	}

	/** Parse curl `-w __STATUS__:%{http_code}` from stdout only (stderr must not break the marker). */
	private parseCurlHttpOutput(result: { stdout: string; stderr: string }): {
		status: number;
		body: string;
	} {
		const statusMatch = result.stdout.match(/__STATUS__:(\d+)\s*$/);
		const status = statusMatch ? Number(statusMatch[1]) : 0;
		let body = result.stdout.replace(/\n__STATUS__:\d+\s*$/, '');
		if (status === 0 && result.stderr.trim()) {
			body = `${body}\n${result.stderr}`.trim();
		}
		return { status, body };
	}

	async getTrack(url: string, onRateLimit?: (milliseconds: number) => void) {
		await this.refreshLogin();
		return this.readQueue.run(
			() => this.soundcloud.tracks.get(url),
			onRateLimit,
		);
	}

	/** A playlist or album, with the details of every track it lists. */
	async getPlaylist(url: string) {
		await this.refreshLogin();
		return this.readQueue.run(() => this.soundcloud.playlists.get(url));
	}

	/**
	 * Search is public, so it sends only the client ID. SoundCloud rejects the
	 * whole request with 401 when the account token has expired.
	 */
	async searchTracks(
		query: string,
		limit: number,
		offset: number,
	): Promise<SoundcloudTrackSearch> {
		return this.readQueue.run(async () => {
			const params = new URLSearchParams({
				q: query,
				limit: String(limit),
				offset: String(offset),
				client_id: this.clientId,
			});
			const { Authorization: _, ...headers } = this.soundcloud.api.headers;
			const response = await fetch(
				`https://api-v2.soundcloud.com/search/tracks?${params}`,
				{ headers, signal: AbortSignal.timeout(15_000) },
			);
			if (!response.ok) throw new Error(`Status code ${response.status}`);
			return (await response.json()) as SoundcloudTrackSearch;
		});
	}

	/**
	 * True if this track is already in the account's reposts (GET, not DataDome PUT).
	 */
	async isTrackReposted(trackUrlOrId: string): Promise<boolean> {
		const track = await this.getTrack(trackUrlOrId);
		const trackId = Number(track.id);
		try {
			const reposts = await this.paginateCollection<
				number | { id?: number | string }
			>('me/track_reposts/ids', { limit: 200, offset: 0 });
			return reposts.some((entry) => {
				const id = typeof entry === 'number' ? entry : Number(entry?.id);
				return id === trackId;
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.warn(
				`SoundCloud isTrackReposted check failed for ${trackId}: ${message.slice(0, 160)}`,
			);
			throw error;
		}
	}

	/**
	 * Webi/MUI SoundCloud uses GraphQL `RepostTrack` (not classic PUT
	 * me/track_reposts). Prefer that; fall back to PUT + Chrome-TLS curl.
	 */
	async repostTrack(trackUrlOrId: string): Promise<SoundcloudTrack> {
		const track = await this.getTrack(trackUrlOrId);

		const gql = await this.repostTrackViaGraphql(track);
		if (gql.ok) return track;

		// Bun/fetch GraphQL is often DataDome 403; retry with Chrome TLS.
		if (gql.status === 403 || /captcha-delivery/i.test(gql.body)) {
			const chromeGql = await this.chromeTlsGraphqlRepost(track);
			if (chromeGql.ok) return track;
			gql.status = chromeGql.status;
			gql.reason = chromeGql.reason;
			gql.body = chromeGql.body;
		}

		const endpoint = `me/track_reposts/${track.id}`;
		try {
			await this.soundcloud.api.putV2(endpoint);
			return track;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!/status code 403/i.test(message) && !/403/.test(message)) {
				if (/status code (422|409)/i.test(message)) return track;
				throw error;
			}
		}

		const chromeResult = await this.chromeTlsMutate('PUT', endpoint);
		if (
			chromeResult.status === 200 ||
			chromeResult.status === 201 ||
			chromeResult.status === 204 ||
			chromeResult.status === 422 ||
			chromeResult.status === 409
		) {
			return track;
		}

		const captchaUrl =
			extractCaptchaDeliveryUrl(chromeResult.body) ||
			extractCaptchaDeliveryUrl(gql.body);
		const hardBlocked = /you have been blocked|unusual activity/i.test(
			`${chromeResult.body}\n${gql.body}`,
		);
		const proxyHint =
			' Engagement writes are DataDome-protected. Set SC_API_PROXY or CLOAKBROWSER_PROXY to a residential proxy and retry.';
		const error = new Error(
			hardBlocked
				? `Failed to repost SoundCloud track ${track.id}: DataDome hard-blocked this IP.${proxyHint}`
				: `Failed to repost SoundCloud track ${track.id}: GraphQL ${gql.status}/${gql.reason}; PUT HTTP ${chromeResult.status}${chromeResult.body ? ` ${chromeResult.body.slice(0, 160)}` : ''}.${proxyHint}`,
		) as Error & { captchaUrl?: string; status?: number };
		error.status = chromeResult.status || gql.status;
		if (captchaUrl) error.captchaUrl = captchaUrl;
		throw error;
	}

	/**
	 * Same mutation the webi player fires on Repost
	 * (apollographql-client-name: webi).
	 */
	async repostTrackViaGraphql(
		track: SoundcloudTrack | string,
	): Promise<{ ok: boolean; status: number; reason: string; body: string }> {
		await this.refreshLogin();
		const resolved =
			typeof track === 'string' ? await this.getTrack(track) : track;
		const trackUrn = `soundcloud:tracks:${resolved.id}`;
		const clientId =
			this.soundcloud.api.clientId ?? process.env.SC_CLIENT_ID ?? '';
		const oauthToken =
			this.soundcloud.api.oauthToken ?? process.env.SC_OAUTH_TOKEN ?? '';

		const url = new URL('https://graph.soundcloud.com/graphql');
		url.searchParams.set('client_id', clientId);

		const query = `
    mutation RepostTrack($trackUrn: ID!) {
  repostTrack(trackRepost: {urn: $trackUrn}) {
    __typename
    ... on Repost {
      caption
    }
    ... on TrackRepostFailedError {
      errorMessage
    }
    ... on TrackRepostCaptionFailedError {
      errorMessage
    }
  }
}
    `;

		const headers: Record<string, string> = {
			accept: '*/*',
			'content-type': 'application/json',
			origin: 'https://soundcloud.com',
			referer: 'https://soundcloud.com/',
			'apollographql-client-name': 'webi',
			'apollographql-client-version': '0.1.0',
			'app-locale': 'en',
			Authorization: `OAuth ${oauthToken}`,
		};

		try {
			const cookies = await loadCookies('soundcloud-cookies.json');
			const datadome = cookies.find((c) => c.name === 'datadome')?.value;
			if (cookies.length) {
				headers.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
			}
			if (datadome) headers['x-datadome-clientid'] = datadome;
		} catch {
			// optional
		}

		let response: Response;
		try {
			response = await fetch(url, {
				method: 'POST',
				headers,
				body: JSON.stringify({
					query,
					variables: { trackUrn },
				}),
				signal: AbortSignal.timeout(30_000),
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				ok: false,
				status: 0,
				reason: `fetch-failed:${message.slice(0, 80)}`,
				body: '',
			};
		}
		const body = await response.text().catch(() => '');

		if (!response.ok) {
			return {
				ok: false,
				status: response.status,
				reason: `http-${response.status}`,
				body,
			};
		}

		try {
			const json = JSON.parse(body) as {
				data?: {
					repostTrack?: {
						__typename?: string;
						errorMessage?: string;
					};
				};
				errors?: { message?: string }[];
			};
			const result = json.data?.repostTrack;
			const typename = result?.__typename || '';
			if (typename === 'Repost') {
				return { ok: true, status: 200, reason: 'repost', body };
			}
			if (/FailedError$/i.test(typename)) {
				return {
					ok: false,
					status: 200,
					reason: result?.errorMessage || typename,
					body,
				};
			}
			if (json.errors?.length) {
				return {
					ok: false,
					status: 200,
					reason: json.errors[0]?.message || 'graphql-errors',
					body,
				};
			}
			// Already reposted often still returns a Repost-like payload; accept empty ok typename edge cases via ids check later
			if (typename) {
				return { ok: true, status: 200, reason: typename, body };
			}
		} catch {
			// fall through
		}

		return { ok: false, status: response.status, reason: 'parse-failed', body };
	}

	private async chromeTlsGraphqlRepost(
		track: SoundcloudTrack,
	): Promise<{ ok: boolean; status: number; reason: string; body: string }> {
		const curlCommand = await chromeCurl();
		if (!curlCommand) {
			return {
				ok: false,
				status: 0,
				reason: 'no-curl-chrome',
				body: '',
			};
		}

		const clientId =
			this.soundcloud.api.clientId ?? process.env.SC_CLIENT_ID ?? '';
		const oauthToken =
			this.soundcloud.api.oauthToken ?? process.env.SC_OAUTH_TOKEN ?? '';
		const trackUrn = `soundcloud:tracks:${track.id}`;
		const url = `https://graph.soundcloud.com/graphql?client_id=${encodeURIComponent(clientId)}`;
		const payload = JSON.stringify({
			query: `
    mutation RepostTrack($trackUrn: ID!) {
  repostTrack(trackRepost: {urn: $trackUrn}) {
    __typename
    ... on Repost {
      caption
    }
    ... on TrackRepostFailedError {
      errorMessage
    }
    ... on TrackRepostCaptionFailedError {
      errorMessage
    }
  }
}
    `,
			variables: { trackUrn },
		});

		const escapeCurlConfig = (value: string) =>
			value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
		const configLines = [
			`url = "${escapeCurlConfig(url)}"`,
			`header = "Authorization: OAuth ${escapeCurlConfig(oauthToken)}"`,
		];
		const args = [
			'-sS',
			'-w',
			'\n__STATUS__:%{http_code}',
			'-X',
			'POST',
			'-H',
			'Origin: https://soundcloud.com',
			'-H',
			'Referer: https://soundcloud.com/',
			'-H',
			'content-type: application/json',
			'-H',
			'apollographql-client-name: webi',
			'-H',
			'apollographql-client-version: 0.1.0',
			'-H',
			'app-locale: en',
			'-H',
			'accept: */*',
			'--data-binary',
			payload,
		];

		try {
			const cookies = await loadCookies('soundcloud-cookies.json');
			const datadome = cookies.find((c) => c.name === 'datadome')?.value;
			if (cookies.length) {
				const cookieHeader = cookies
					.map((c) => `${c.name}=${c.value}`)
					.join('; ');
				configLines.push(
					`header = "Cookie: ${escapeCurlConfig(cookieHeader)}"`,
				);
			}
			if (datadome) {
				configLines.push(
					`header = "x-datadome-clientid: ${escapeCurlConfig(datadome)}"`,
				);
			}
		} catch {
			// optional
		}

		const proxy =
			process.env.SC_API_PROXY?.trim() ||
			process.env.CLOAKBROWSER_PROXY?.trim() ||
			process.env.PROXY_URL?.trim();
		if (proxy) args.push('-x', proxy);
		args.push('--config', '-');

		const result = await this.runCurl(
			curlCommand,
			args,
			`${configLines.join('\n')}\n`,
		);
		const { status, body } = this.parseCurlHttpOutput(result);

		if (status < 200 || status >= 300) {
			return { ok: false, status, reason: `http-${status}`, body };
		}
		try {
			const json = JSON.parse(body) as {
				data?: { repostTrack?: { __typename?: string; errorMessage?: string } };
			};
			const typename = json.data?.repostTrack?.__typename || '';
			if (
				typename === 'Repost' ||
				(!!typename && !/FailedError$/i.test(typename))
			) {
				return { ok: true, status, reason: typename || 'ok', body };
			}
			return {
				ok: false,
				status,
				reason: json.data?.repostTrack?.errorMessage || typename || 'failed',
				body,
			};
		} catch {
			return { ok: false, status, reason: 'parse-failed', body };
		}
	}

	/**
	 * Chrome-TLS write via the newest curl_chrome* wrapper (same OAuth query
	 * params as soundcloud.ts fetchRequest), with `json` as the request body.
	 * Optional SC_API_PROXY / CLOAKBROWSER_PROXY / PROXY_URL.
	 */
	private async chromeTlsMutate(
		method: MutateMethod,
		endpoint: string,
		json?: unknown,
	): Promise<{ status: number; body: string }> {
		const curlCommand = await chromeCurl();
		if (!curlCommand) {
			// Fall back to Bun with the exact same headers/query as putV2.
			return this.bunMutate(method, endpoint, json);
		}

		const clientId =
			this.soundcloud.api.clientId ?? process.env.SC_CLIENT_ID ?? '';
		const oauthToken =
			this.soundcloud.api.oauthToken ?? process.env.SC_OAUTH_TOKEN ?? '';
		const path = endpoint.startsWith('/') ? endpoint.slice(1) : endpoint;
		const url = new URL(`https://api-v2.soundcloud.com/${path}`);
		url.searchParams.set('client_id', clientId);
		url.searchParams.set('oauth_token', oauthToken);

		const headers = { ...this.soundcloud.api.headers };
		const escapeCurlConfig = (value: string) =>
			value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
		// Keep OAuth out of argv (visible in `ps`); pass via curl --config stdin.
		const configLines = [
			`url = "${escapeCurlConfig(url.toString())}"`,
			`header = "Authorization: OAuth ${escapeCurlConfig(oauthToken)}"`,
		];

		const args = [
			'-sS',
			'-w',
			'\n__STATUS__:%{http_code}',
			'-X',
			method,
			'-H',
			`Origin: ${headers.Origin ?? 'https://soundcloud.com'}`,
			'-H',
			`Referer: ${headers.Referer ?? 'https://soundcloud.com/'}`,
			'-H',
			'Accept: application/json, text/javascript, */*; q=0.01',
		];
		if (json !== undefined) {
			args.push(
				'-H',
				'Content-Type: application/json',
				'--data-binary',
				JSON.stringify(json),
			);
		}

		try {
			const cookies = await loadCookies('soundcloud-cookies.json');
			const datadome = cookies.find((c) => c.name === 'datadome')?.value;
			if (cookies.length) {
				const cookieHeader = cookies
					.map((c) => `${c.name}=${c.value}`)
					.join('; ');
				configLines.push(
					`header = "Cookie: ${escapeCurlConfig(cookieHeader)}"`,
				);
			}
			if (datadome) {
				configLines.push(
					`header = "x-datadome-clientid: ${escapeCurlConfig(datadome)}"`,
				);
			}
		} catch {
			// optional
		}

		const proxy =
			process.env.SC_API_PROXY?.trim() ||
			process.env.CLOAKBROWSER_PROXY?.trim() ||
			process.env.PROXY_URL?.trim();
		if (proxy) {
			args.push('-x', proxy);
		}

		args.push('--config', '-');

		const result = await this.runCurl(
			curlCommand,
			args,
			`${configLines.join('\n')}\n`,
		);
		return this.parseCurlHttpOutput(result);
	}

	private async bunMutate(
		method: MutateMethod,
		endpoint: string,
		json?: unknown,
	): Promise<{ status: number; body: string }> {
		const clientId =
			this.soundcloud.api.clientId ?? process.env.SC_CLIENT_ID ?? '';
		const oauthToken =
			this.soundcloud.api.oauthToken ?? process.env.SC_OAUTH_TOKEN ?? '';
		const path = endpoint.startsWith('/') ? endpoint.slice(1) : endpoint;
		const url = new URL(`https://api-v2.soundcloud.com/${path}`);
		url.searchParams.set('client_id', clientId);
		url.searchParams.set('oauth_token', oauthToken);
		const response = await fetch(url, {
			method,
			headers: {
				...this.soundcloud.api.headers,
				...(json === undefined ? {} : { 'Content-Type': 'application/json' }),
			},
			body: json === undefined ? undefined : JSON.stringify(json),
			signal: AbortSignal.timeout(30_000),
		});
		return {
			status: response.status,
			body: await response.text().catch(() => ''),
		};
	}

	/** True if this account follows the user with [userId]. */
	async isFollowing(userId: number | string): Promise<boolean> {
		const meId = this.getMeId(await this.getMe());
		const ids = await this.paginateCollection<number | { id?: number }>(
			`users/${meId}/followings/ids`,
			{ limit: 5000, offset: 0 },
		);
		return ids.some((entry) => idOf(entry) === Number(userId));
	}

	/** True if this account likes the track with [trackId]. */
	async isTrackLiked(trackId: number | string): Promise<boolean> {
		await this.refreshLogin();
		const ids = await this.paginateCollection<number | { id?: number }>(
			'me/track_likes/ids',
			{ limit: 200, offset: 0 },
		);
		return ids.some((entry) => idOf(entry) === Number(trackId));
	}

	/** True if this account has commented on the track with [trackId]. */
	async hasCommentedOn(trackId: number | string): Promise<boolean> {
		const meId = this.getMeId(await this.getMe());
		const comments = await this.paginateCollection<{ track_id?: number }>(
			`users/${meId}/comments`,
			{ limit: 200, offset: 0 },
		);
		return comments.some(
			(comment) => Number(comment.track_id) === Number(trackId),
		);
	}

	/** Follows the user with [userId]. */
	async followUser(userId: number | string): Promise<void> {
		await this.engage('POST', `me/followings/${userId}`);
	}

	/** Likes the track with [trackId]. */
	async likeTrack(trackId: number | string): Promise<void> {
		const meId = this.getMeId(await this.getMe());
		await this.engage('PUT', `users/${meId}/track_likes/${trackId}`);
	}

	/** Posts [body] as a comment at [timestamp] milliseconds into the track. */
	async commentOnTrack(
		trackId: number | string,
		body: string,
		timestamp: number,
	): Promise<void> {
		await this.engage('POST', `tracks/${trackId}/comments`, {
			comment: { body, timestamp },
		});
	}

	/**
	 * Sends an engagement write. SoundCloud's bot shield (DataDome) guards
	 * these much harder than deletes and often refuses Bun's own request with
	 * 403, so a refused one is sent again the way Chrome sends it.
	 */
	private async engage(
		method: MutateMethod,
		endpoint: string,
		json?: unknown,
	): Promise<void> {
		await this.refreshLogin();
		let { status, body } = await this.bunMutate(method, endpoint, json);
		if (status === 403) {
			({ status, body } = await this.chromeTlsMutate(method, endpoint, json));
		}
		if (status >= 200 && status < 300) return;
		throw refusedError(status, body);
	}

	async getMe(): Promise<Record<string, unknown>> {
		await this.refreshLogin();
		return await this.soundcloud.api.getV2('me');
	}

	async getGateURL(track: SoundcloudTrack) {
		const gate = await extractAndResolveGateUrl(track);
		if (!gate) {
			return null;
		}
		const providerLabel = GATE_PROVIDER_LABELS[gate.provider];
		const sourceLabel = {
			purchase_url: 'purchase URL',
			description: 'description',
			buy_module: 'Free download box',
		}[gate.type];
		console.log(
			`Found ${providerLabel} URL from SoundCloud track ${sourceLabel}:`,
			gate.url,
		);
		return gate;
	}

	/** @deprecated Prefer getGateURL */
	async getHypedditURL(track: SoundcloudTrack) {
		const gate = await this.getGateURL(track);
		return gate?.provider === 'hypeddit' ? gate.url : null;
	}

	getArtworkUrl(track: SoundcloudTrack): string {
		if (track.artwork_url) {
			return track.artwork_url;
		}
		console.log("Track has no artwork, falling back to uploader's avatar...");
		return track.user.avatar_url;
	}

	async fetchArtwork(
		artworkUrl: string,
	): Promise<{ buffer: ArrayBuffer; fileName: string }> {
		const originalArtworkUrl = artworkUrl.replace('large', 'original');
		const fileName = originalArtworkUrl.split('/').pop() || 'artwork.jpg';
		// The serial job queue waits on this, so a stalled CDN must not hold it.
		const response = await fetch(originalArtworkUrl, {
			signal: AbortSignal.timeout(15_000),
		});
		if (!response.ok) {
			throw new Error(`Failed to fetch artwork: ${response.statusText}`);
		}
		const chunks: Uint8Array[] = [];
		let size = 0;
		for await (const chunk of response.body ?? []) {
			size += chunk.byteLength;
			// Throwing exits the loop, which cancels the response stream.
			if (size > MAX_ARTWORK_BYTES) {
				throw new Error(`Artwork is larger than ${MAX_ARTWORK_BYTES} bytes`);
			}
			chunks.push(chunk);
		}
		return { buffer: Bun.concatArrayBuffers(chunks), fileName };
	}

	async cleanup(prompt = true): Promise<CleanupResult | undefined> {
		if (prompt) {
			const cleanupSoundcloudConfirm = await confirm({
				message:
					'Do you want to cleanup your SoundCloud account (unfollow all users, unlike all tracks, delete all comments and reposts)?',
				default: true,
			});

			if (!cleanupSoundcloudConfirm) {
				return;
			}
		}

		const me = await this.getMe();
		if (!me) {
			throw new Error(
				'Failed to fetch your SoundCloud account. Please check your SoundCloud credentials.',
			);
		}
		const meId = this.getMeId(me);
		const failures: string[] = [];

		const following = await this.getAllFollowedUsers(meId);
		const unfollowed = await this.deleteEach(
			{ items: 'users to unfollow', verb: 'unfollow', done: 'Unfollowed' },
			following.map((user) => ({
				endpoint: `me/followings/${user.id}`,
				label: `${user.username} (${user.id})`,
			})),
			failures,
		);
		const likes = await this.getAllLikedTracks(meId);
		const unliked = await this.deleteEach(
			{ items: 'tracks to unlike', verb: 'unlike', done: 'Unliked' },
			likes.map((track) => ({
				endpoint: `users/${meId}/track_likes/${track.id}`,
				label: `${track.title} (${track.id})`,
			})),
			failures,
		);
		const comments = await this.paginateCollection<{ id: number }>(
			`users/${meId}/comments`,
			{ limit: 200, offset: 0 },
		);
		const deletedComments = await this.deleteEach(
			{
				items: 'comments to delete',
				verb: 'delete comment',
				done: 'Deleted comment',
			},
			comments.map((comment) => ({
				endpoint: `comments/${comment.id}`,
				label: String(comment.id),
			})),
			failures,
		);
		const reposts = await this.paginateCollection<number>(
			'me/track_reposts/ids',
			{ limit: 200, offset: 0 },
		);
		const deletedReposts = await this.deleteEach(
			{
				items: 'reposts to delete',
				verb: 'delete repost',
				done: 'Deleted repost',
			},
			reposts.map((repost) => ({
				endpoint: `me/track_reposts/${repost}`,
				label: String(repost),
			})),
			failures,
		);

		return {
			unfollowed,
			unliked,
			deletedComments,
			deletedReposts,
			failed: failures.length,
			firstError: failures[0] ?? null,
		};
	}

	/** The users this account follows, to tell later which a gate added. */
	async followings(): Promise<AccountFollowings> {
		const me = await this.getMe();
		const accountId = this.getMeId(me);
		const users = await this.getAllFollowedUsers(accountId);
		return { accountId, ids: new Set(users.map((user) => Number(user.id))) };
	}

	/**
	 * Undoes what a gate did for one track: unfollows the users the gate made
	 * this account follow, and removes the account's like, repost and comments
	 * on the track. Without [gate].followed nobody is unfollowed. Refuses to
	 * touch an account other than the one the gate ran on.
	 */
	async cleanupTrack(
		trackUrl: string,
		gate: { accountId: string | null; followed: Set<number> | null },
	): Promise<CleanupResult> {
		const me = await this.getMe();
		const meId = this.getMeId(me);
		if (gate.accountId !== null && gate.accountId !== meId) {
			throw new Error(
				'This download ran on another SoundCloud account than the one signed in now, so it was not undone.',
			);
		}
		const track = await this.getTrack(trackUrl);
		const failures: string[] = [];

		const added = gate.followed;
		if (!added) {
			console.log('Not unfollowing anyone: whom this gate followed is unknown');
		}
		const following = added ? await this.getAllFollowedUsers(meId) : [];
		const unfollowed = await this.deleteEach(
			{ items: 'users to unfollow', verb: 'unfollow', done: 'Unfollowed' },
			following
				.filter((user) => added?.has(Number(user.id)))
				.map((user) => ({
					endpoint: `me/followings/${user.id}`,
					label: `${user.username} (${user.id})`,
				})),
			failures,
		);
		const unliked = await this.deleteEach(
			{ items: 'tracks to unlike', verb: 'unlike', done: 'Unliked' },
			[
				{
					endpoint: `users/${meId}/track_likes/${track.id}`,
					label: `${track.title} (${track.id})`,
				},
			],
			failures,
			false,
		);
		const comments = await this.paginateCollection<{
			id: number;
			track_id?: number;
		}>(`users/${meId}/comments`, { limit: 200, offset: 0 });
		const deletedComments = await this.deleteEach(
			{
				items: 'comments to delete',
				verb: 'delete comment',
				done: 'Deleted comment',
			},
			comments
				.filter((comment) => Number(comment.track_id) === Number(track.id))
				.map((comment) => ({
					endpoint: `comments/${comment.id}`,
					label: String(comment.id),
				})),
			failures,
		);
		const deletedReposts = await this.deleteEach(
			{
				items: 'reposts to delete',
				verb: 'delete repost',
				done: 'Deleted repost',
			},
			[{ endpoint: `me/track_reposts/${track.id}`, label: String(track.id) }],
			failures,
			false,
		);

		return {
			unfollowed,
			unliked,
			deletedComments,
			deletedReposts,
			failed: failures.length,
			firstError: failures[0] ?? null,
			unfollowsSkipped: !added,
		};
	}

	/**
	 * Deletes each item, logs how it went and adds failures to [failures].
	 * Without [countGone], an item that was already gone is not counted: one
	 * track's like or repost may never have been there.
	 */
	private async deleteEach(
		what: { items: string; verb: string; done: string },
		items: { endpoint: string; label: string }[],
		failures: string[],
		countGone = true,
	): Promise<number> {
		if (!items.length) {
			console.log(`No ${what.items}`);
			return 0;
		}
		if (countGone) console.log(`Found ${items.length} ${what.items}`);

		let count = 0;
		for (const item of items) {
			try {
				const note = await this.deleteIfPresent(item.endpoint);
				if (countGone || !note) {
					console.log(`✓ ${what.done} ${item.label}${note}`);
					count++;
				} else {
					console.log(`· Nothing to ${what.verb}: ${item.label}`);
				}
			} catch (error) {
				const message = errorMessage(error);
				console.error(`✗ Failed to ${what.verb} ${item.label}:`, message);
				failures.push(message);
			}
		}
		return count;
	}

	/**
	 * Deletes an account item. A 404 means it is already gone, such as a
	 * repost of a track its owner removed, which counts as done. SoundCloud's
	 * bot shield (DataDome) often refuses Bun's own requests with 403, so
	 * those are sent again the way Chrome sends them.
	 */
	private async deleteIfPresent(endpoint: string): Promise<string> {
		try {
			await this.soundcloud.api.deleteV2(endpoint);
			return '';
		} catch (error) {
			if (isNotFound(error)) return ' (already gone)';
			if (!/\b403\b/.test(errorMessage(error))) throw error;
		}
		const { status, body } = await this.chromeTlsMutate('DELETE', endpoint);
		if (status >= 200 && status < 300) return '';
		if (status === 404) return ' (already gone)';
		throw refusedError(status, body);
	}

	async exportManagedAccountData(): Promise<ManagedAccountExport> {
		const me = await this.getMe();
		const meId = this.getMeId(me);

		const [
			followedUsers,
			likedTracks,
			repostedTracks,
			ownedPlaylists,
			repostedPlaylists,
		] = await Promise.all([
			this.getAllFollowedUsers(meId),
			this.getAllLikedTracks(meId),
			this.getRepostedTracks(),
			this.getOwnedPlaylists(meId),
			this.getRepostedPlaylists(),
		]);

		return {
			me,
			followedUsers,
			likedTracks,
			repostedTracks,
			ownedPlaylists,
			repostedPlaylists,
		};
	}

	private getMeId(me: Record<string, unknown>): string {
		const meId = me.id;
		if (typeof meId !== 'number' && typeof meId !== 'string') {
			throw new Error(
				'Failed to determine the SoundCloud account id from the API response.',
			);
		}
		return String(meId);
	}

	private async getAllFollowedUsers(meId: string): Promise<SoundcloudUser[]> {
		return await this.paginateCollection<SoundcloudUser>(
			`users/${meId}/followings`,
			{ limit: 50, offset: 0 },
		);
	}

	private async getAllLikedTracks(meId: string): Promise<SoundcloudTrack[]> {
		const likes = await this.paginateCollection<{ track?: SoundcloudTrack }>(
			`users/${meId}/likes`,
			{ limit: 50, offset: 0 },
		);
		return likes.flatMap((like) => (like.track ? [like.track] : []));
	}

	private async getRepostedTracks(): Promise<SoundcloudTrack[]> {
		const trackIds = await this.paginateCollection<number>(
			'me/track_reposts/ids',
			{
				limit: 200,
				offset: 0,
			},
		);

		if (!trackIds.length) {
			return [];
		}

		return await this.soundcloud.tracks.getArray(trackIds, true);
	}

	private async getOwnedPlaylists(meId: string): Promise<SoundcloudPlaylist[]> {
		const playlists = await this.paginateCollection<SoundcloudPlaylist>(
			`users/${meId}/playlists`,
			{ limit: 50, offset: 0 },
		);

		if (!playlists.length) {
			return [];
		}

		return await Promise.all(
			playlists.map((playlist) => this.soundcloud.playlists.get(playlist.id)),
		);
	}

	private async getRepostedPlaylists(): Promise<SoundcloudPlaylist[]> {
		const playlistIds = await this.paginateCollection<number>(
			'me/playlist_reposts/ids',
			{ limit: 200, offset: 0 },
		);

		if (!playlistIds.length) {
			return [];
		}

		return await Promise.all(
			playlistIds.map((playlistId) =>
				this.soundcloud.playlists.get(playlistId),
			),
		);
	}

	private async paginateCollection<T>(
		endpoint: string,
		params: Record<string, string | number>,
	): Promise<T[]> {
		const response = await this.soundcloud.api.getV2(endpoint, params);
		const collection = Array.isArray(response?.collection)
			? [...response.collection]
			: [];
		let nextHref = response?.next_href as string | null | undefined;
		const seen = new Set<string>();
		const maxPages = 500;
		let pages = 0;

		while (nextHref) {
			if (seen.has(nextHref) || ++pages > maxPages) {
				console.warn(
					`Stopped paginating ${endpoint} after ${pages} pages (repeated or excessive cursor).`,
				);
				break;
			}
			seen.add(nextHref);
			const url = new URL(nextHref);
			const nextParams: Record<string, string> = {};
			for (const [key, value] of url.searchParams.entries()) {
				nextParams[key] = value;
			}

			const nextPage = await this.soundcloud.api.getURL(
				`${url.origin}${url.pathname}`,
				nextParams,
			);
			if (Array.isArray(nextPage?.collection)) {
				collection.push(...nextPage.collection);
			}
			nextHref = nextPage?.next_href as string | null | undefined;
		}

		return collection as T[];
	}
}
