import type { FeedItem, SearchResult } from '../../../src/types';

/** A played track of the feed, and where in the feed it was. */
export interface FeedPosition {
	id: number;
	title: string;
	artist: string;
	postedAt: string;
}

/** Both ends of what was played: the feed's newest track and its oldest. */
export interface FeedPositions {
	newest: FeedPosition | null;
	oldest: FeedPosition | null;
}

export const NO_POSITIONS: FeedPositions = { newest: null, oldest: null };

/** What to look for in the feed: a played track, or one by its [trackPath]. */
export type FeedTarget = FeedPosition | { path: string };

/** This many older tracks mean the feed is past a position. */
const OLDER_TRACKS_TO_PASS = 5;

/** Tracks from search results and playlists have no place in the feed. */
export function feedPositionOf(track: SearchResult): FeedPosition | null {
	const { id, title, artist, postedAt } = track as SearchResult &
		Partial<FeedItem>;
	return postedAt && !Number.isNaN(Date.parse(postedAt))
		? { id, title, artist, postedAt }
		: null;
}

/** Moves the ends that [played] lies beyond, and sets the ones not set yet. */
export function extendPositions(
	{ newest, oldest }: FeedPositions,
	played: FeedPosition,
): FeedPositions {
	const time = Date.parse(played.postedAt);
	return {
		newest: newest && Date.parse(newest.postedAt) > time ? newest : played,
		oldest: oldest && Date.parse(oldest.postedAt) < time ? oldest : played,
	};
}

export function parsePositions(stored: string | null): FeedPositions {
	try {
		const parsed = JSON.parse(stored ?? '{}');
		return {
			newest: parsed.newest ? feedPositionOf(parsed.newest) : null,
			oldest: parsed.oldest ? feedPositionOf(parsed.oldest) : null,
		};
	} catch {
		return NO_POSITIONS;
	}
}

/** `artist/track` of a SoundCloud track link, or null for any other text. */
export function trackPath(link: string): string | null {
	try {
		const url = new URL(link.trim());
		if (!/^((www|m)\.)?soundcloud\.com$/i.test(url.hostname)) return null;
		const parts = url.pathname.toLowerCase().split('/').filter(Boolean);
		// The new listen page is /n/artist/track.
		if (parts[0] === 'n' && parts.length > 2) parts.shift();
		const [artist, track] = parts;
		return artist && track && track !== 'sets' ? `${artist}/${track}` : null;
	} catch {
		return null;
	}
}

/** A share link of the SoundCloud app, which only the server can resolve, over HTTPS. */
export function isShareLink(link: string): boolean {
	return /^https:\/\/on\.soundcloud\.com\/./i.test(link.trim());
}

/** Whether [item] is the played track, at the place where it was played. */
export function isAtPosition(item: FeedItem, position: FeedPosition): boolean {
	return item.id === position.id && item.postedAt === position.postedAt;
}

/**
 * The index of [target] in the loaded part of the feed, or null while it may
 * still follow. A played track that is gone or was posted again leads to what
 * now follows its place. -1 means the whole feed does not have it.
 */
export function findInFeed(
	items: FeedItem[],
	target: FeedTarget,
	hasMore: boolean,
): number | null {
	if ('path' in target) {
		const index = items.findIndex(({ url }) => trackPath(url) === target.path);
		return index < 0 && hasMore ? null : index;
	}
	const exact = items.findIndex((item) => isAtPosition(item, target));
	if (exact >= 0) return exact;
	const time = Date.parse(target.postedAt);
	const next =
		items.findLastIndex(
			({ postedAt }) => postedAt !== null && Date.parse(postedAt) > time,
		) + 1;
	const older = items
		.slice(next)
		.filter(({ postedAt }) => postedAt !== null && Date.parse(postedAt) < time);
	if (hasMore && older.length < OLDER_TRACKS_TO_PASS) return null;
	return Math.min(next, items.length - 1);
}
