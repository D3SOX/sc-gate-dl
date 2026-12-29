import type {
	SoundcloudPlaylist,
	SoundcloudTrack,
	SoundcloudTrackSearch,
} from 'soundcloud.ts';
import type { SoundcloudClient } from './soundcloud';
import { isSoundcloudDownloadEnabled } from './soundcloudDownload';
import { trackPlayback } from './trackStream';
import type {
	PlaylistResponse,
	SearchResponse,
	SearchResult,
	SearchSource,
} from './types';
import {
	extractGateUrl,
	getDefaultMetadata,
	isSoundcloudUrl,
	resolveSoundcloudUrl,
} from './utils';

export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 50;

export interface SearchQuery {
	q: string;
	limit: number;
	offset: number;
}

/** Returns the parsed query, or an error message for a 400 response. */
export function parseSearchQuery(
	params: URLSearchParams,
): SearchQuery | string {
	const q = params.get('q')?.trim() ?? '';
	if (!q) return 'q is required';
	const limit = parseCount(params.get('limit'), DEFAULT_SEARCH_LIMIT);
	if (limit === null || limit < 1 || limit > MAX_SEARCH_LIMIT) {
		return `limit must be between 1 and ${MAX_SEARCH_LIMIT}`;
	}
	const offset = parseCount(params.get('offset'), 0);
	if (offset === null) return 'offset must be 0 or greater';
	return { q, limit, offset };
}

export function parseCount(
	value: string | null,
	fallback: number,
): number | null {
	if (value === null || value === '') return fallback;
	return /^\d+$/.test(value) ? Number(value) : null;
}

export function searchSource(track: SoundcloudTrack): SearchSource {
	if (isSoundcloudDownloadEnabled(track)) return 'download';
	return extractGateUrl(track) ? 'gate' : 'none';
}

/** SoundCloud returns 100px `-large` artwork; request the 500px variant. */
function largeArtworkUrl(url: string | null | undefined): string | null {
	return url ? url.replace('-large.', '-t500x500.') : null;
}

/** SoundCloud separates tags by spaces and quotes those that contain some. */
export function parseTagList(tagList: string | null | undefined): string[] {
	return Array.from(
		(tagList ?? '').matchAll(/"([^"]*)"|[^\s"]+/g),
		([tag, quoted]) => (quoted ?? tag).trim(),
	).filter(Boolean);
}

export function toSearchResult(track: SoundcloudTrack): SearchResult {
	return {
		id: track.id,
		url: track.permalink_url,
		title: track.title,
		artist: getDefaultMetadata(track).artist ?? track.user.username,
		uploader: track.user.username,
		artworkUrl: largeArtworkUrl(track.artwork_url || track.user.avatar_url),
		durationMs: track.full_duration || track.duration,
		genre: track.genre || null,
		tags: parseTagList(track.tag_list),
		description: track.description?.trim() || null,
		source: searchSource(track),
		playback: trackPlayback(track),
	};
}

/** Profile pages that share the `/artist/<page>` shape with tracks. */
const PROFILE_PAGES = new Set([
	'albums',
	'comments',
	'followers',
	'following',
	'likes',
	'popular-tracks',
	'reposts',
	'sets',
	'spotlight',
	'tracks',
]);

/** True for `/artist/track` and private `/artist/track/s-…` links, not profiles or playlists. */
export function isSoundcloudTrackUrl(url: string): boolean {
	const [artist, track, secret, ...rest] = new URL(url).pathname
		.split('/')
		.filter(Boolean);
	return (
		Boolean(artist && track) &&
		!PROFILE_PAGES.has(track ?? '') &&
		(secret === undefined || (secret.startsWith('s-') && rest.length === 0))
	);
}

/** True for `/artist/sets/name` playlist and album links, private ones too. */
export function isSoundcloudPlaylistUrl(url: string): boolean {
	const [artist, sets, name, secret, ...rest] = new URL(url).pathname
		.split('/')
		.filter(Boolean);
	return (
		Boolean(artist && name) &&
		sets === 'sets' &&
		(secret === undefined || (secret.startsWith('s-') && rest.length === 0))
	);
}

/**
 * A playlist's tracks, each once, and how many tracks it has in total. The
 * API leaves out private and removed ones.
 */
export function playlistTracks(
	playlist: Pick<SoundcloudPlaylist, 'tracks' | 'track_count'>,
): { tracks: SoundcloudTrack[]; trackCount: number } {
	const listed = playlist.tracks.filter((track) =>
		Boolean(track?.permalink_url && track.title && track.user),
	);
	const tracks = [
		...new Map(listed.map((track) => [track.id, track])).values(),
	];
	const repeats = listed.length - tracks.length;
	return {
		tracks,
		trackCount: (playlist.track_count ?? playlist.tracks.length) - repeats,
	};
}

export function toPlaylistResponse(
	playlist: SoundcloudPlaylist,
): PlaylistResponse {
	const { tracks, trackCount } = playlistTracks(playlist);
	return {
		title: playlist.title,
		url: playlist.permalink_url,
		uploader: playlist.user.username,
		trackCount,
		results: tracks.map(toSearchResult),
	};
}

/**
 * SoundCloud's search finds nothing for links, so a pasted track link
 * (including `on.soundcloud.com` share links) returns that track instead,
 * and a playlist or album link returns all its tracks on the first page.
 */
export async function searchSoundcloud(
	client: Pick<SoundcloudClient, 'getPlaylist' | 'getTrack' | 'searchTracks'>,
	query: SearchQuery,
	fetchImpl: typeof fetch = fetch,
): Promise<SearchResponse> {
	if (!isSoundcloudUrl(query.q)) {
		const search = await client.searchTracks(
			query.q,
			query.limit,
			query.offset,
		);
		return toSearchResponse(search, query);
	}
	if (query.offset > 0) return { results: [], nextOffset: null };
	const url = await resolveSoundcloudUrl(query.q, fetchImpl);
	if (isSoundcloudPlaylistUrl(url)) {
		const { results } = toPlaylistResponse(
			await client.getPlaylist(url, { failFast: true }),
		);
		return { results, nextOffset: null };
	}
	if (!isSoundcloudTrackUrl(url)) return { results: [], nextOffset: null };
	return {
		results: [toSearchResult(await client.getTrack(url, { failFast: true }))],
		nextOffset: null,
	};
}

export function toSearchResponse(
	search: Pick<SoundcloudTrackSearch, 'collection' | 'next_href'>,
	query: SearchQuery,
): SearchResponse {
	return {
		results: search.collection.map(toSearchResult),
		nextOffset: search.next_href ? query.offset + query.limit : null,
	};
}

/**
 * Accepts only SoundCloud's image CDN, so the artwork proxy cannot be used to
 * reach other hosts. Returns the normalized URL or null.
 */
export function parseArtworkUrl(value: string | null): string | null {
	if (!value) return null;
	try {
		const url = new URL(value);
		const allowed =
			url.protocol === 'https:' &&
			url.hostname.endsWith('.sndcdn.com') &&
			url.port === '' &&
			url.username === '' &&
			url.password === '';
		return allowed ? url.href : null;
	} catch {
		return null;
	}
}
