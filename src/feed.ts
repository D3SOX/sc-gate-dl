import type { SoundcloudTrack } from 'soundcloud.ts';
import type { ManagedLogin } from './managedAccount';
import {
	DEFAULT_SEARCH_LIMIT,
	MAX_SEARCH_LIMIT,
	parseCount,
	toSearchResult,
} from './search';
import { SoundcloudTokenRefreshError } from './soundcloudAuth';
import type { FeedItem, FeedResponse } from './types';

/** Pages without a track, such as ones of playlists only, to skip at once. */
const MAX_EMPTY_PAGES = 5;

export interface FeedQuery {
	limit: number;
	cursor: string | null;
}

/** Returns the parsed query, or an error message for a 400 response. */
export function parseFeedQuery(params: URLSearchParams): FeedQuery | string {
	const limit = parseCount(params.get('limit'), DEFAULT_SEARCH_LIMIT);
	if (limit === null || limit < 1 || limit > MAX_SEARCH_LIMIT) {
		return `limit must be between 1 and ${MAX_SEARCH_LIMIT}`;
	}
	return { limit, cursor: params.get('cursor') || null };
}

/** An entry of SoundCloud's own `/stream` answer. */
interface StreamEntry {
	type?: string;
	created_at?: string;
	user?: { username?: string } | null;
	track?: SoundcloudTrack | null;
}

/**
 * The feed's tracks, in its order. Playlists and promoted tracks (ads) are
 * left out, and a track several people posted is listed once.
 */
export function toFeedItems(entries: StreamEntry[]): FeedItem[] {
	const items = new Map<number, FeedItem>();
	for (const { type, created_at, user, track } of entries) {
		if (type !== 'track' && type !== 'track-repost') continue;
		if (!track?.permalink_url || !track.title || !track.user) continue;
		if (items.has(track.id)) continue;
		items.set(track.id, {
			...toSearchResult(track),
			postedAt: created_at ?? null,
			repostedBy: type === 'track-repost' ? (user?.username ?? null) : null,
		});
	}
	return [...items.values()];
}

/** SoundCloud pages the feed by an opaque `offset` in its next link. */
function nextCursor(nextHref: unknown): string | null {
	if (typeof nextHref !== 'string') return null;
	try {
		return new URL(nextHref).searchParams.get('offset');
	} catch {
		return null;
	}
}

/** SoundCloud no longer accepts the sign-in, so only a new one helps. */
export class FeedSignInError extends Error {
	constructor() {
		super(
			'SoundCloud no longer accepts the sign-in. Sign in to your own account again.',
		);
		this.name = 'FeedSignInError';
	}
}

const REJECTED = new Set([400, 401, 403]);

/** One page of the account's feed, newest first. */
export async function readFeed(
	login: Pick<ManagedLogin, 'clientId' | 'accessToken'>,
	{ limit, cursor }: FeedQuery,
	request: (input: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<FeedResponse> {
	const token = await login.accessToken().catch((error) => {
		throw error instanceof SoundcloudTokenRefreshError &&
			REJECTED.has(error.status)
			? new FeedSignInError()
			: error;
	});
	let next = cursor;
	for (let page = 1; ; page++) {
		const params = new URLSearchParams({
			client_id: login.clientId,
			limit: String(limit),
			linked_partitioning: '1',
			...(next && { offset: next }),
		});
		const response = await request(
			`https://api-v2.soundcloud.com/stream?${params}`,
			{
				headers: {
					Origin: 'https://soundcloud.com',
					Referer: 'https://soundcloud.com/',
					Authorization: `OAuth ${token}`,
				},
				signal: AbortSignal.timeout(15_000),
			},
		);
		if (!response.ok) {
			if (response.status === 401 || response.status === 403) {
				throw new FeedSignInError();
			}
			throw new Error(`SoundCloud answered with HTTP ${response.status}`);
		}
		const body = (await response.json()) as {
			collection?: StreamEntry[];
			next_href?: unknown;
		};
		const results = toFeedItems(body.collection ?? []);
		const following = nextCursor(body.next_href);
		// A cursor that does not move would be asked for forever.
		next = following === next ? null : following;
		if (results.length > 0 || !next || page >= MAX_EMPTY_PAGES) {
			return { results, nextCursor: next };
		}
	}
}
