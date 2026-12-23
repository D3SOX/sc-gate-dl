import { describe, expect, test } from 'bun:test';
import type { SoundcloudTrack } from 'soundcloud.ts';
import { FeedSignInError, parseFeedQuery, readFeed, toFeedItems } from './feed';
import { SoundcloudTokenRefreshError } from './soundcloudAuth';

const track = (id: number) =>
	({
		id,
		title: `Track ${id}`,
		permalink_url: `https://soundcloud.com/artist/track-${id}`,
		duration: 1000,
		user: { username: 'artist', avatar_url: null },
	}) as unknown as SoundcloudTrack;

const login = { clientId: 'client', accessToken: async () => 'own' };

describe('toFeedItems', () => {
	test('keeps posts and reposts, without ads, playlists and repeats', () => {
		const items = toFeedItems([
			{ type: 'track-promoted', track: track(1), user: { username: 'ad' } },
			{
				type: 'track-repost',
				track: track(2),
				user: { username: 'friend' },
				created_at: '2026-12-23T10:00:00Z',
			},
			{ type: 'playlist' },
			{ type: 'track', track: track(3), user: { username: 'artist' } },
			{ type: 'track-repost', track: track(2), user: { username: 'other' } },
		]);
		expect(
			items.map(({ id, repostedBy, postedAt }) => [id, repostedBy, postedAt]),
		).toEqual([
			[2, 'friend', '2026-12-23T10:00:00Z'],
			[3, null, null],
		]);
	});
});

describe('readFeed', () => {
	test('follows the cursor past a page without tracks', async () => {
		const asked: (string | null)[] = [];
		const result = await readFeed(
			login,
			{ limit: 20, cursor: 'a' },
			async (input, init) => {
				expect(new Headers(init.headers).get('Authorization')).toBe(
					'OAuth own',
				);
				const offset = new URL(input).searchParams.get('offset');
				asked.push(offset);
				return Response.json(
					offset === 'a'
						? {
								collection: [{ type: 'playlist' }],
								next_href: 'https://api-v2.soundcloud.com/stream?offset=b',
							}
						: {
								collection: [{ type: 'track', track: track(1) }],
								next_href: 'https://api-v2.soundcloud.com/stream?offset=c',
							},
				);
			},
		);
		expect(asked).toEqual(['a', 'b']);
		expect(result.results.map(({ id }) => id)).toEqual([1]);
		expect(result.nextCursor).toBe('c');
	});

	test('asks for a new sign-in when SoundCloud rejects the token', async () => {
		const query = { limit: 20, cursor: null };
		await expect(
			readFeed(login, query, async () => new Response(null, { status: 401 })),
		).rejects.toBeInstanceOf(FeedSignInError);
		// A revoked refresh token fails before the feed is asked for.
		const revoked = {
			clientId: 'client',
			accessToken: async () => {
				throw new SoundcloudTokenRefreshError(400);
			},
		};
		await expect(readFeed(revoked, query)).rejects.toBeInstanceOf(
			FeedSignInError,
		);
		await expect(
			readFeed(login, query, async () => new Response(null, { status: 500 })),
		).rejects.toThrow('HTTP 500');
	});
});

test('parseFeedQuery rejects limits outside the allowed range', () => {
	expect(parseFeedQuery(new URLSearchParams())).toEqual({
		limit: 20,
		cursor: null,
	});
	expect(typeof parseFeedQuery(new URLSearchParams('limit=51'))).toBe('string');
});
