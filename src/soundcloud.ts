import Soundcloud, {
	type SoundcloudPlaylist,
	type SoundcloudTrack,
	type SoundcloudTrackSearch,
	type SoundcloudUser,
} from 'soundcloud.ts';
import { chromeCurl } from './chromeCurl';
import { PROVIDER_LABELS } from './gateProviders';
import { apiProxy, fetchProxy } from './proxy';
import {
	checkSoundcloudAccess,
	envSoundcloudTokenRefresher,
	type SoundcloudTokenRefresher,
} from './soundcloudAuth';
import {
	SoundcloudRateLimitError,
	type SoundcloudReadOptions,
	SoundcloudReadQueue,
} from './soundcloudReadQueue';
import type { CleanupResult, SoundcloudLoginState } from './types';
import {
	errorMessage,
	extractAndResolveGateUrl,
	extractCaptchaDeliveryUrl,
	loadCookies,
} from './utils';

/** Shared, so a rate limit also slows down the clients that gates create. */
const sharedReadQueue = new SoundcloudReadQueue();

const MAX_ARTWORK_BYTES = 20 * 1024 * 1024;

interface SoundcloudCredentials {
	clientId: string;
	oauthToken?: string;
	/** Renews the token; without it the client uses [oauthToken] as it is. */
	tokenRefresher?: SoundcloudTokenRefresher;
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

/** True when `.env` holds enough for a SoundCloud login. */
export function hasSoundcloudLogin(): boolean {
	const env = process.env;
	return Boolean(
		env.SC_CLIENT_ID && (env.SC_OAUTH_TOKEN || env.SC_REFRESH_TOKEN?.trim()),
	);
}

type MutateMethod = 'PUT' | 'POST' | 'DELETE';

interface Answer {
	/** 0 when no answer came; `body` then says why. */
	status: number;
	body: string;
}

const isOk = (status: number) => status >= 200 && status < 300;

const GRAPHQL_URL = 'https://graph.soundcloud.com/graphql';
/** What SoundCloud's web player sends for its Repost button. */
const REPOST_MUTATION = `mutation RepostTrack($trackUrn: ID!) {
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
}`;

let warnedAboutCookies = false;

/** The saved cookies a browser would send to `url`, as headers. */
async function cookieHeaders(url: string): Promise<Record<string, string>> {
	const host = new URL(url).hostname;
	try {
		const cookies = (await loadCookies('soundcloud-cookies.json')).filter(
			({ domain = '', expires }) =>
				(!expires || expires > Date.now() / 1000) &&
				(domain.startsWith('.')
					? `.${host}`.endsWith(domain)
					: host === domain),
		);
		if (cookies.length === 0) return {};
		const datadome = cookies.find((cookie) => cookie.name === 'datadome');
		return {
			Cookie: cookies.map(({ name, value }) => `${name}=${value}`).join('; '),
			...(datadome && { 'x-datadome-clientid': datadome.value }),
		};
	} catch (error) {
		if (!warnedAboutCookies) {
			console.warn(`Ignoring soundcloud-cookies.json: ${errorMessage(error)}`);
		}
		warnedAboutCookies = true;
		return {};
	}
}

async function sendWithBun(
	method: MutateMethod,
	url: string,
	headers: Record<string, string>,
	json?: unknown,
	proxy?: string,
): Promise<Answer> {
	const response = await fetch(url, {
		method,
		headers: {
			...headers,
			...(json === undefined ? {} : { 'Content-Type': 'application/json' }),
		},
		body: json === undefined ? undefined : JSON.stringify(json),
		signal: AbortSignal.timeout(30_000),
		proxy,
	});
	return {
		status: response.status,
		body: await response.text().catch(() => ''),
	};
}

/**
 * Sends a refused write again the way Chrome does: with curl-impersonate, the
 * saved cookies and the configured proxy. Without curl-impersonate only a
 * proxy makes a second try worth it, so the answer is null without both.
 */
async function sendWithChrome(
	method: MutateMethod,
	url: string,
	headers: Record<string, string>,
	json?: unknown,
): Promise<Answer | null> {
	const curl = await chromeCurl();
	if (!curl) {
		const proxy = fetchProxy();
		return proxy ? sendWithBun(method, url, headers, json, proxy) : null;
	}
	const option = (name: string, value: string) =>
		`${name} = "${value.replace(/[\\"]/g, '\\$&')}"`;
	// curl-impersonate sends the User-Agent that fits its TLS fingerprint.
	const { 'User-Agent': _, ...ownHeaders } = headers;
	const allHeaders = { ...ownHeaders, ...(await cookieHeaders(url)) };
	const proxy = apiProxy();
	// Tokens, cookies and the proxy's password stay out of argv, which `ps` shows.
	const config = [
		option('url', url),
		...Object.entries(allHeaders).map(([name, value]) =>
			option('header', `${name}: ${value}`),
		),
		...(proxy ? [option('proxy', proxy)] : []),
		...(json === undefined
			? []
			: [
					option('header', 'Content-Type: application/json'),
					option('data-binary', JSON.stringify(json)),
				]),
	];
	const curlProcess = Bun.spawn(
		[
			...curl,
			'--max-time',
			'30',
			'-sS',
			'-w',
			'\n__STATUS__:%{http_code}',
			'-X',
			method,
			'--config',
			'-',
		],
		{
			stdin: new Response(`${config.join('\n')}\n`),
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);
	const [stdout, stderr] = await Promise.all([
		new Response(curlProcess.stdout).text(),
		new Response(curlProcess.stderr).text(),
		curlProcess.exited,
	]);
	const status = Number(/__STATUS__:(\d+)\s*$/.exec(stdout)?.[1] ?? 0);
	const body = stdout.replace(/\n__STATUS__:\d+\s*$/, '');
	return { status, body: status ? body : `${body}\n${stderr}`.trim() };
}

/** Why SoundCloud refused a write, also the way Chrome sends it. */
async function refusedError({ status, body }: Answer): Promise<Error> {
	const blocked =
		!!extractCaptchaDeliveryUrl(body) || /you have been blocked/i.test(body);
	if (blocked) {
		return new Error(
			`SoundCloud's bot protection (DataDome) refused it (HTTP ${status}). ${
				(await chromeCurl())
					? 'Set SC_API_PROXY or CLOAKBROWSER_PROXY to a residential proxy and retry.'
					: 'Install curl-impersonate and retry.'
			}`,
		);
	}
	return new Error(
		status
			? `SoundCloud refused it (HTTP ${status})`
			: `SoundCloud did not answer: ${body.slice(0, 200) || 'curl failed'}`,
	);
}

/** Why a GraphQL answer is not a saved repost; null when it is one. */
function repostRefusal({ status, body }: Answer): string | null {
	if (!status) return body.slice(0, 200) || 'no answer';
	if (!isOk(status)) return `HTTP ${status}`;
	try {
		const { data, errors } = JSON.parse(body) as {
			data?: {
				repostTrack?: { __typename?: string; errorMessage?: string };
			};
			errors?: { message?: string }[];
		};
		const result = data?.repostTrack;
		if (result?.__typename === 'Repost') return null;
		return (
			result?.errorMessage ||
			errors?.[0]?.message ||
			result?.__typename ||
			'unexpected answer'
		);
	} catch {
		return 'unreadable answer';
	}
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
	/** Uses the gate login from `.env`, not explicit credentials. */
	private readonly envLogin: boolean;

	constructor(options?: SoundcloudClientOptions) {
		this.readQueue = options?.readQueue ?? sharedReadQueue;
		const credentials = options?.credentials;
		const clientId = credentials?.clientId ?? process.env.SC_CLIENT_ID;
		const oauthToken = credentials
			? credentials.oauthToken
			: process.env.SC_OAUTH_TOKEN;
		const refreshToken = credentials
			? undefined
			: process.env.SC_REFRESH_TOKEN?.trim();

		if (
			!clientId ||
			(!oauthToken && !refreshToken && !credentials?.tokenRefresher)
		) {
			throw new Error(
				'SC_CLIENT_ID and SC_REFRESH_TOKEN or SC_OAUTH_TOKEN are required. Please set them in your .env file.',
			);
		}

		this.clientId = clientId;
		this.envLogin = !credentials;
		this.soundcloud = new Soundcloud(clientId, oauthToken);
		this.tokenRefresher = refreshToken
			? envSoundcloudTokenRefresher(clientId, refreshToken, oauthToken)
			: credentials?.tokenRefresher;
	}

	/** Start check; see `checkSoundcloudAccess`. */
	async checkLogin(): Promise<Exclude<SoundcloudLoginState, 'missing'>> {
		const { state } = await checkSoundcloudAccess(this.clientId, async () => {
			await this.refreshLogin();
			return this.soundcloud.api.oauthToken ?? '';
		});
		return state;
	}

	/** Swaps in a renewed access token before calls that need the account. */
	private async refreshLogin(): Promise<void> {
		if (!this.tokenRefresher) return;
		const token = await this.tokenRefresher.accessToken();
		if (token === this.soundcloud.api.oauthToken) return;
		// soundcloud.ts keeps the token in static fields, so rebuild the client.
		this.soundcloud = new Soundcloud(this.clientId, token);
		if (this.envLogin) process.env.SC_OAUTH_TOKEN = token;
	}

	async getTrack(url: string, options?: SoundcloudReadOptions) {
		await this.refreshLogin();
		return this.readQueue.run(() => this.soundcloud.tracks.get(url), options);
	}

	/** A playlist or album, with the details of every track it lists. */
	async getPlaylist(url: string | number, options?: SoundcloudReadOptions) {
		await this.refreshLogin();
		return this.readQueue.run(
			() => this.soundcloud.playlists.get(url),
			options,
		);
	}

	/**
	 * Search is public, so it sends only the client ID. SoundCloud rejects the
	 * whole request with 401 when the account token has expired. Someone waits
	 * for the results, so a rate limit fails at once.
	 */
	async searchTracks(
		query: string,
		limit: number,
		offset: number,
	): Promise<SoundcloudTrackSearch> {
		const search = async () => {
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
		};
		return this.readQueue.run(search, { failFast: true });
	}

	/** True if this track is already in the account's reposts. */
	async isTrackReposted(trackUrlOrId: string): Promise<boolean> {
		try {
			const { id } = await this.getTrack(trackUrlOrId, { failFast: true });
			const reposts = await this.paginateCollection<number>(
				'me/track_reposts/ids',
			);
			return reposts.includes(Number(id));
		} catch (error) {
			console.warn(
				`Could not check the SoundCloud repost of ${trackUrlOrId}: ${errorMessage(error).slice(0, 160)}`,
			);
			throw error;
		}
	}

	/**
	 * Reposts the track, as SoundCloud's web player does it (GraphQL) and over
	 * the v2 API when that is refused.
	 */
	async repostTrack(trackUrlOrId: string): Promise<void> {
		const track = await this.getTrack(trackUrlOrId);
		if (await this.repostViaGraphql(track.id)) return;
		const answer = await this.write('PUT', `me/track_reposts/${track.id}`);
		// 409 and 422: the track is already reposted.
		if (isOk(answer.status) || [409, 422].includes(answer.status)) return;
		throw await refusedError(answer);
	}

	private async repostViaGraphql(trackId: number): Promise<boolean> {
		const url = `${GRAPHQL_URL}?${new URLSearchParams({ client_id: this.clientId })}`;
		const headers = {
			accept: '*/*',
			origin: 'https://soundcloud.com',
			referer: 'https://soundcloud.com/',
			'apollographql-client-name': 'webi',
			'apollographql-client-version': '0.1.0',
			'app-locale': 'en',
			Authorization: `OAuth ${this.soundcloud.api.oauthToken}`,
		};
		const json = {
			query: REPOST_MUTATION,
			variables: { trackUrn: `soundcloud:tracks:${trackId}` },
		};
		let answer: Answer;
		try {
			const cookies = await cookieHeaders(url);
			answer = await sendWithBun('POST', url, { ...headers, ...cookies }, json);
			if (answer.status === 403) {
				answer = (await sendWithChrome('POST', url, headers, json)) ?? answer;
			}
		} catch (error) {
			answer = { status: 0, body: errorMessage(error) };
		}
		const refusal = repostRefusal(answer);
		if (refusal) {
			console.warn(
				`SoundCloud's GraphQL API did not take the repost (${refusal}); trying the v2 API.`,
			);
		}
		return !refusal;
	}

	/**
	 * Sends a write to the v2 API. SoundCloud's bot shield (DataDome) often
	 * refuses Bun's own request with 403, so a refused one is sent again the
	 * way Chrome sends it.
	 */
	private async write(
		method: MutateMethod,
		endpoint: string,
		json?: unknown,
	): Promise<Answer> {
		await this.refreshLogin();
		const answer = await this.bunMutate(method, endpoint, json);
		if (answer.status !== 403) return answer;
		return (await this.chromeTlsMutate(method, endpoint, json)) ?? answer;
	}

	private bunMutate(method: MutateMethod, endpoint: string, json?: unknown) {
		return sendWithBun(
			method,
			this.apiUrl(endpoint),
			this.soundcloud.api.headers,
			json,
		);
	}

	private chromeTlsMutate(
		method: MutateMethod,
		endpoint: string,
		json?: unknown,
	) {
		return sendWithChrome(
			method,
			this.apiUrl(endpoint),
			{
				...this.soundcloud.api.headers,
				Accept: 'application/json, text/javascript, */*; q=0.01',
			},
			json,
		);
	}

	private apiUrl(endpoint: string): string {
		const params = new URLSearchParams({
			client_id: this.clientId,
			oauth_token: this.soundcloud.api.oauthToken ?? '',
		});
		return `https://api-v2.soundcloud.com/${endpoint}?${params}`;
	}

	/** True if this account follows the user with [userId]. */
	async isFollowing(userId: number | string): Promise<boolean> {
		const meId = this.getMeId(await this.getMe());
		const ids = await this.paginateCollection<number>(
			`users/${meId}/followings/ids`,
			5000,
		);
		return ids.includes(Number(userId));
	}

	/** True if this account likes the track with [trackId]. */
	async isTrackLiked(trackId: number | string): Promise<boolean> {
		await this.refreshLogin();
		const ids = await this.paginateCollection<number>('me/track_likes/ids');
		return ids.includes(Number(trackId));
	}

	/** True if this account has commented on the track with [trackId]. */
	async hasCommentedOn(trackId: number | string): Promise<boolean> {
		const meId = this.getMeId(await this.getMe());
		const comments = await this.getComments(meId);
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

	private async engage(
		method: MutateMethod,
		endpoint: string,
		json?: unknown,
	): Promise<void> {
		const answer = await this.write(method, endpoint, json);
		if (!isOk(answer.status)) throw await refusedError(answer);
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
		const providerLabel = PROVIDER_LABELS[gate.provider];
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

	/** Unfollows and unlikes everything, and deletes all comments and reposts. */
	async cleanup(): Promise<CleanupResult> {
		const meId = this.getMeId(await this.getMe());
		return this.undo(meId, {
			users: await this.getAllFollowedUsers(meId),
			tracks: await this.getAllLikedTracks(meId),
			comments: await this.getComments(meId),
			reposts: await this.paginateCollection<number>('me/track_reposts/ids'),
		});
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
		const meId = this.getMeId(await this.getMe());
		if (gate.accountId !== null && gate.accountId !== meId) {
			throw new Error(
				'This download ran on another SoundCloud account than the one signed in now, so it was not undone.',
			);
		}
		const track = await this.getTrack(trackUrl);
		const added = gate.followed;
		if (!added) {
			console.log('Not unfollowing anyone: whom this gate followed is unknown');
		}
		const following = added ? await this.getAllFollowedUsers(meId) : [];
		const comments = await this.getComments(meId);
		const result = await this.undo(
			meId,
			{
				users: following.filter((user) => added?.has(Number(user.id))),
				tracks: [track],
				comments: comments.filter(
					(comment) => Number(comment.track_id) === Number(track.id),
				),
				reposts: [track.id],
			},
			false,
		);
		return { ...result, unfollowsSkipped: !added };
	}

	/**
	 * Deletes the given account items. Without [countGone], a like or repost
	 * that was already gone is not counted: one track's may never have been
	 * there.
	 */
	private async undo(
		meId: string,
		items: {
			users: SoundcloudUser[];
			tracks: SoundcloudTrack[];
			comments: { id: number }[];
			reposts: number[];
		},
		countGone = true,
	): Promise<CleanupResult> {
		const failures: Error[] = [];
		const unfollowed = await this.deleteEach(
			{ items: 'users to unfollow', verb: 'unfollow', done: 'Unfollowed' },
			items.users.map((user) => ({
				endpoint: `me/followings/${user.id}`,
				label: `${user.username} (${user.id})`,
			})),
			failures,
		);
		const unliked = await this.deleteEach(
			{ items: 'tracks to unlike', verb: 'unlike', done: 'Unliked' },
			items.tracks.map((track) => ({
				endpoint: `users/${meId}/track_likes/${track.id}`,
				label: `${track.title} (${track.id})`,
			})),
			failures,
			countGone,
		);
		const deletedComments = await this.deleteEach(
			{
				items: 'comments to delete',
				verb: 'delete comment',
				done: 'Deleted comment',
			},
			items.comments.map(({ id }) => ({
				endpoint: `comments/${id}`,
				label: String(id),
			})),
			failures,
		);
		const deletedReposts = await this.deleteEach(
			{
				items: 'reposts to delete',
				verb: 'delete repost',
				done: 'Deleted repost',
			},
			items.reposts.map((id) => ({
				endpoint: `me/track_reposts/${id}`,
				label: String(id),
			})),
			failures,
			countGone,
		);
		return {
			unfollowed,
			unliked,
			deletedComments,
			deletedReposts,
			failed: failures.length,
			firstError: failures[0] ? errorMessage(failures[0]) : null,
		};
	}

	/**
	 * Deletes each item, logs how it went and adds failures to [failures]. After
	 * a rate limit the rest fails unsent, as more requests would only prolong it.
	 */
	private async deleteEach(
		what: { items: string; verb: string; done: string },
		items: { endpoint: string; label: string }[],
		failures: Error[],
		countGone = true,
	): Promise<number> {
		if (!items.length) {
			console.log(`No ${what.items}`);
			return 0;
		}
		if (countGone) console.log(`Found ${items.length} ${what.items}`);

		let count = 0;
		for (const item of items) {
			const last = failures.at(-1);
			if (last instanceof SoundcloudRateLimitError) {
				failures.push(last);
				continue;
			}
			try {
				const note = await this.deleteIfPresent(item.endpoint);
				if (countGone || !note) {
					console.log(`✓ ${what.done} ${item.label}${note}`);
					count++;
				} else {
					console.log(`· Nothing to ${what.verb}: ${item.label}`);
				}
			} catch (error) {
				console.error(
					`✗ Failed to ${what.verb} ${item.label}:`,
					errorMessage(error),
				);
				failures.push(
					error instanceof Error ? error : new Error(errorMessage(error)),
				);
			}
		}
		return count;
	}

	/**
	 * Deletes an account item. A 404 means it is already gone, such as a
	 * repost of a track its owner removed, which counts as done.
	 */
	private async deleteIfPresent(endpoint: string): Promise<string> {
		let answer = await this.write('DELETE', endpoint);
		if (answer.status === 429) {
			answer = await this.readQueue.run(async () => {
				const retried = await this.write('DELETE', endpoint);
				if (retried.status === 429) throw new Error('Status code 429');
				return retried;
			});
		}
		if (isOk(answer.status)) return '';
		if (answer.status === 404) return ' (already gone)';
		throw await refusedError(answer);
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
			50,
		);
	}

	private async getAllLikedTracks(meId: string): Promise<SoundcloudTrack[]> {
		const likes = await this.paginateCollection<{ track?: SoundcloudTrack }>(
			`users/${meId}/likes`,
			50,
		);
		return likes.flatMap((like) => (like.track ? [like.track] : []));
	}

	private getComments(
		meId: string,
	): Promise<{ id: number; track_id?: number }[]> {
		return this.paginateCollection(`users/${meId}/comments`);
	}

	private async getRepostedTracks(): Promise<SoundcloudTrack[]> {
		const trackIds = await this.paginateCollection<number>(
			'me/track_reposts/ids',
		);
		if (!trackIds.length) return [];
		return await this.soundcloud.tracks.getArray(trackIds, true);
	}

	private async getOwnedPlaylists(meId: string): Promise<SoundcloudPlaylist[]> {
		const playlists = await this.paginateCollection<SoundcloudPlaylist>(
			`users/${meId}/playlists`,
			50,
		);
		return await Promise.all(playlists.map(({ id }) => this.getPlaylist(id)));
	}

	private async getRepostedPlaylists(): Promise<SoundcloudPlaylist[]> {
		const playlistIds = await this.paginateCollection<number>(
			'me/playlist_reposts/ids',
		);
		return await Promise.all(playlistIds.map((id) => this.getPlaylist(id)));
	}

	/** Every page of an account list, [limit] entries at a time. */
	private async paginateCollection<T>(
		endpoint: string,
		limit = 200,
	): Promise<T[]> {
		const collection: T[] = [];
		const seen = new Set<string>();
		let page = await this.soundcloud.api.getV2(endpoint, { limit, offset: 0 });
		for (;;) {
			if (!Array.isArray(page?.collection)) {
				throw new Error(`SoundCloud answered ${endpoint} without a list`);
			}
			collection.push(...page.collection);
			const next: string | null | undefined = page.next_href;
			if (!next) return collection;
			if (seen.has(next)) {
				console.warn(`Stopped reading ${endpoint} at a repeated page.`);
				return collection;
			}
			seen.add(next);
			const url = new URL(next);
			page = await this.soundcloud.api.getURL(
				`${url.origin}${url.pathname}`,
				Object.fromEntries(url.searchParams),
			);
		}
	}
}
