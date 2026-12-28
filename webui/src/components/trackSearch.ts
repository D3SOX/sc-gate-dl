import type { SearchResult, SearchSource } from '../../../src/types';

export const SEARCH_SOURCE_LABELS: Partial<Record<SearchSource, string>> = {
	download: 'Free download',
	gate: 'Gate',
};

/** A link is fetched as a track; anything else is searched. */
export function isTrackUrlInput(value: string): boolean {
	return /^https?:\/\//i.test(value.trim());
}

/** A `soundcloud.com/artist/sets/name` playlist or album link. */
export function isPlaylistUrlInput(value: string): boolean {
	try {
		const url = new URL(value.trim());
		const [artist, sets, name] = url.pathname.split('/').filter(Boolean);
		return (
			/^((www|m)\.)?soundcloud\.com$/i.test(url.hostname) &&
			Boolean(artist && name) &&
			sets === 'sets'
		);
	} catch {
		return false;
	}
}

/** `m:ss`, or `h:mm:ss` for mixes. */
export function formatDuration(ms: number): string {
	const totalSeconds = Math.round(ms / 1000);
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = String(totalSeconds % 60).padStart(2, '0');
	return hours > 0
		? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
		: `${minutes}:${seconds}`;
}

/** Append a page, skipping tracks SoundCloud repeats across offsets. */
export function appendSearchResults<Result extends SearchResult>(
	current: Result[],
	page: Result[],
): Result[] {
	const seen = new Set(current.map((result) => result.id));
	return [...current, ...page.filter((result) => !seen.has(result.id))];
}

/** How long ago a feed track was posted, or after a week the date. */
export function formatPostedAgo(iso: string, now = new Date()): string {
	const date = new Date(iso);
	const minutes = Math.floor((now.getTime() - date.getTime()) / 60_000);
	if (Number.isNaN(minutes)) return '';
	if (minutes < 1) return 'Just now';
	if (minutes < 60) return `${minutes} min ago`;
	if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
	if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / (24 * 60))} d ago`;
	return date.toLocaleDateString(undefined, {
		day: 'numeric',
		month: 'short',
		year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
	});
}

/** The genre and tags without repeats, in SoundCloud's order. */
export function trackTags({
	genre,
	tags,
}: Pick<SearchResult, 'genre' | 'tags'>): string[] {
	const seen = new Set<string>();
	return (genre ? [genre, ...tags] : tags).filter((tag) => {
		const key = tag.toLowerCase();
		return !seen.has(key) && seen.add(key);
	});
}

/** Splits text at its links; those are the odd parts. */
export function splitLinks(text: string): string[] {
	// Punctuation at the end belongs to the sentence, not to the link, unless it
	// closes a bracket of the link.
	return text.split(
		/(https?:\/\/(?:[^\s<>"()]|\([^\s<>"()]*\))*(?:[^\s<>"()'.,;:!?\]]|\([^\s<>"()]*\)))/i,
	);
}

/** The track's audio, which the server fetches from SoundCloud. */
export function streamUrl(apiBase: string, trackUrl: string): string {
	return `${apiBase}/api/stream?${new URLSearchParams({ url: trackUrl })}`;
}

/** Load a cover through the API's artwork proxy, see [searchThumbnailUrl]. */
export function artworkProxyUrl(apiBase: string, artworkUrl: string): string {
	return `${apiBase}/api/artwork?${new URLSearchParams({ url: artworkUrl })}`;
}

/**
 * Load the 100px cover through the API's artwork proxy, so a search never
 * makes the browser contact SoundCloud. Results carry 500px artwork URLs.
 */
export function searchThumbnailUrl(
	apiBase: string,
	artworkUrl: string,
): string {
	return artworkProxyUrl(apiBase, artworkUrl.replace('-t500x500.', '-large.'));
}
