import { describe, expect, test } from 'bun:test';
import type { SoundcloudPlaylist, SoundcloudTrack } from 'soundcloud.ts';
import {
	isSoundcloudPlaylistUrl,
	isSoundcloudTrackUrl,
	MAX_SEARCH_LIMIT,
	parseArtworkUrl,
	parseSearchQuery,
	searchSoundcloud,
	toPlaylistResponse,
	toSearchResponse,
	toSearchResult,
} from './search';

function track(overrides: Partial<SoundcloudTrack> = {}): SoundcloudTrack {
	return {
		id: 42,
		permalink_url: 'https://soundcloud.com/artist/track',
		title: 'Track',
		artwork_url: 'https://i1.sndcdn.com/artworks-abc-large.jpg',
		duration: 30_000,
		full_duration: 245_000,
		genre: 'House',
		tag_list: 'garage "deep house" 2step',
		downloadable: false,
		has_downloads_left: false,
		purchase_url: null,
		description: '',
		publisher_metadata: null,
		user: {
			username: 'uploader',
			full_name: '',
			avatar_url: 'https://i1.sndcdn.com/avatars-xyz-large.jpg',
		},
		...overrides,
	} as unknown as SoundcloudTrack;
}

describe('parseSearchQuery', () => {
	test('applies defaults and trims the query', () => {
		expect(parseSearchQuery(new URLSearchParams('q=%20lambo%20'))).toEqual({
			q: 'lambo',
			limit: 20,
			offset: 0,
		});
	});

	test('rejects a blank query', () => {
		expect(parseSearchQuery(new URLSearchParams('q=%20'))).toBe(
			'q is required',
		);
	});

	test('rejects limits outside the allowed range', () => {
		for (const limit of ['0', String(MAX_SEARCH_LIMIT + 1), '2.5', 'ten']) {
			expect(
				typeof parseSearchQuery(new URLSearchParams({ q: 'a', limit })),
			).toBe('string');
		}
	});

	test('rejects negative offsets', () => {
		expect(
			parseSearchQuery(new URLSearchParams({ q: 'a', offset: '-1' })),
		).toBe('offset must be 0 or greater');
	});
});

describe('toSearchResult', () => {
	test('maps the listing and requests larger artwork', () => {
		expect(toSearchResult(track())).toEqual({
			id: 42,
			url: 'https://soundcloud.com/artist/track',
			title: 'Track',
			artist: 'uploader',
			uploader: 'uploader',
			artworkUrl: 'https://i1.sndcdn.com/artworks-abc-t500x500.jpg',
			durationMs: 245_000,
			genre: 'House',
			tags: ['garage', 'deep house', '2step'],
			description: null,
			source: 'none',
			playback: 'none',
		});
	});

	test('uses the same artist as the written tags', () => {
		const result = toSearchResult(
			track({
				publisher_metadata: { artist: 'Publisher Artist' },
			} as Partial<SoundcloudTrack>),
		);
		expect(result.artist).toBe('Publisher Artist');
	});

	test('falls back to the uploader avatar without artwork', () => {
		expect(toSearchResult(track({ artwork_url: '' })).artworkUrl).toBe(
			'https://i1.sndcdn.com/avatars-xyz-t500x500.jpg',
		);
	});

	test('prefers a creator-enabled download', () => {
		expect(
			toSearchResult(
				track({
					downloadable: true,
					has_downloads_left: true,
					purchase_url: 'https://hypeddit.com/artist/track',
				}),
			).source,
		).toBe('download');
	});

	test('detects gates in the purchase link and description', () => {
		expect(
			toSearchResult(track({ purchase_url: 'https://hypeddit.com/a/b' }))
				.source,
		).toBe('gate');
		expect(
			toSearchResult(
				track({ description: 'Free DL: https://hypeddit.com/a/b' }),
			).source,
		).toBe('gate');
	});
});

describe('toSearchResponse', () => {
	const query = { q: 'a', limit: 20, offset: 40 };

	test('returns the next offset while SoundCloud has more results', () => {
		expect(
			toSearchResponse(
				{ collection: [track()], next_href: 'https://api/next' },
				query,
			).nextOffset,
		).toBe(60);
	});

	test('ends pagination without a next page', () => {
		expect(
			toSearchResponse(
				{ collection: [], next_href: null as unknown as string },
				query,
			),
		).toEqual({ results: [], nextOffset: null });
	});
});

describe('searchSoundcloud', () => {
	const query = (q: string, offset = 0) => ({ q, limit: 20, offset });
	const client = () => {
		const calls: string[] = [];
		return {
			calls,
			getTrack: async (url: string) => {
				calls.push(`track ${url}`);
				return track();
			},
			getPlaylist: async (url: string) => {
				calls.push(`playlist ${url}`);
				return {
					title: 'Album',
					permalink_url: url,
					user: { username: 'uploader' },
					tracks: [track(), { id: 7 }],
				};
			},
			searchTracks: async (q: string) => {
				calls.push(`search ${q}`);
				return { collection: [track()], next_href: '' };
			},
		} as unknown as Parameters<typeof searchSoundcloud>[0] & {
			calls: string[];
		};
	};

	test('searches text', async () => {
		const c = client();
		await searchSoundcloud(c, query('lambo'));
		expect(c.calls).toEqual(['search lambo']);
	});

	test('returns the track a pasted link points to', async () => {
		const c = client();
		expect(
			await searchSoundcloud(
				c,
				query('https://m.soundcloud.com/artist/track?si=abc'),
			),
		).toEqual({ results: [toSearchResult(track())], nextOffset: null });
		expect(c.calls).toEqual(['track https://soundcloud.com/artist/track']);
	});

	test('expands share links', async () => {
		const c = client();
		const fetchImpl = (async () =>
			new Response(null, {
				status: 302,
				headers: { location: 'https://soundcloud.com/artist/track?si=abc' },
			})) as unknown as typeof fetch;
		await searchSoundcloud(
			c,
			query('https://on.soundcloud.com/AbC123'),
			fetchImpl,
		);
		expect(c.calls).toEqual(['track https://soundcloud.com/artist/track']);
	});

	test('returns the tracks of a pasted playlist link', async () => {
		const c = client();
		expect(
			await searchSoundcloud(
				c,
				query('https://soundcloud.com/artist/sets/album?si=abc'),
			),
		).toEqual({ results: [toSearchResult(track())], nextOffset: null });
		expect(c.calls).toEqual([
			'playlist https://soundcloud.com/artist/sets/album',
		]);
	});

	test('finds nothing for profiles and later pages', async () => {
		const c = client();
		const fetchImpl = (() => {
			throw new Error('unexpected fetch');
		}) as unknown as typeof fetch;
		for (const q of [
			query('https://soundcloud.com/artist'),
			query('https://soundcloud.com/artist/sets/album', 20),
			query('https://on.soundcloud.com/AbC123', 20),
		]) {
			expect(await searchSoundcloud(c, q, fetchImpl)).toEqual({
				results: [],
				nextOffset: null,
			});
		}
		expect(c.calls).toEqual([]);
	});
});

describe('isSoundcloudTrackUrl', () => {
	test('accepts public and private track links', () => {
		expect(isSoundcloudTrackUrl('https://soundcloud.com/a/track')).toBe(true);
		expect(isSoundcloudTrackUrl('https://soundcloud.com/a/track/s-AbC')).toBe(
			true,
		);
	});

	test('rejects profile pages and playlists', () => {
		for (const path of ['a', 'a/likes', 'a/sets/x', 'a/track/comments']) {
			expect(isSoundcloudTrackUrl(`https://soundcloud.com/${path}`)).toBe(
				false,
			);
		}
	});
});

describe('isSoundcloudPlaylistUrl', () => {
	test('accepts public and private playlist links', () => {
		expect(isSoundcloudPlaylistUrl('https://soundcloud.com/a/sets/x')).toBe(
			true,
		);
		expect(
			isSoundcloudPlaylistUrl('https://soundcloud.com/a/sets/x/s-AbC'),
		).toBe(true);
	});

	test('rejects tracks and profile pages', () => {
		for (const path of ['a', 'a/sets', 'a/track', 'a/sets/x/likes']) {
			expect(isSoundcloudPlaylistUrl(`https://soundcloud.com/${path}`)).toBe(
				false,
			);
		}
	});
});

describe('toPlaylistResponse', () => {
	test('lists the tracks SoundCloud returned in full', () => {
		const playlist = {
			title: 'Free DLs',
			permalink_url: 'https://soundcloud.com/a/sets/free',
			user: { username: 'curator' },
			track_count: 4,
			// A private or removed track comes back without its details, and a
			// playlist can hold a track twice.
			tracks: [track(), { id: 43 }, track({ id: 44, title: 'Other' }), track()],
		} as unknown as SoundcloudPlaylist;
		const response = toPlaylistResponse(playlist);
		expect(response).toMatchObject({
			title: 'Free DLs',
			uploader: 'curator',
			trackCount: 3,
		});
		expect(response.results.map((result) => result.id)).toEqual([42, 44]);
	});
});

describe('parseArtworkUrl', () => {
	test('accepts SoundCloud image CDN URLs', () => {
		const url = 'https://i1.sndcdn.com/artworks-abc-t300x300.jpg';
		expect(parseArtworkUrl(url)).toBe(url);
	});

	test('rejects other hosts, schemes, ports and credentials', () => {
		for (const url of [
			null,
			'not a url',
			'http://i1.sndcdn.com/a.jpg',
			'https://sndcdn.com.example.org/a.jpg',
			'https://evilsndcdn.com/a.jpg',
			'https://i1.sndcdn.com:8443/a.jpg',
			'https://user:pass@i1.sndcdn.com/a.jpg',
			'https://127.0.0.1/a.jpg',
		]) {
			expect(parseArtworkUrl(url)).toBeNull();
		}
	});
});
