/// <reference types="bun" />

import { describe, expect, test } from 'bun:test';
import type { FeedItem } from '../../../src/types';
import {
	extendPositions,
	type FeedPosition,
	feedPositionOf,
	findInFeed,
	NO_POSITIONS,
	trackPath,
} from './feedPosition';

/** Posted [minute] minutes into the hour, so a higher one is newer. */
function item(id: number, minute: number): FeedItem {
	return {
		id,
		url: `https://soundcloud.com/artist/track-${id}`,
		title: `Track ${id}`,
		artist: 'Artist',
		uploader: 'artist',
		artworkUrl: null,
		durationMs: 1000,
		genre: null,
		tags: [],
		description: null,
		source: 'none',
		playback: 'full',
		postedAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
		repostedBy: null,
	};
}
const position = (id: number, minute: number) =>
	feedPositionOf(item(id, minute)) as FeedPosition;

describe('extendPositions', () => {
	test('only moves the ends the played track lies beyond', () => {
		const start = position(1, 30);
		const first = extendPositions(NO_POSITIONS, start);
		expect(first).toEqual({ newest: start, oldest: start });
		const older = extendPositions(first, position(2, 10));
		expect(older).toEqual({ newest: start, oldest: position(2, 10) });
		expect(extendPositions(older, position(3, 20))).toEqual(older);
	});
});

describe('findInFeed', () => {
	const feed = [50, 40, 30, 20, 19, 18, 17, 16].map((minute) =>
		item(minute, minute),
	);

	test('finds a played track at its place', () => {
		expect(findInFeed(feed, position(30, 30), true)).toBe(2);
		expect(findInFeed(feed, position(5, 5), true)).toBeNull();
	});

	test('stops at the place of a track that is gone or was posted again', () => {
		expect(findInFeed(feed, position(99, 25), true)).toBe(3);
		expect(findInFeed(feed, position(50, 25), true)).toBe(3);
		expect(findInFeed(feed, position(5, 5), false)).toBe(feed.length - 1);
	});

	test('does not take one track with an old date for the end', () => {
		const odd = [item(50, 50), item(1, 1), item(40, 40)];
		expect(findInFeed(odd, position(30, 30), true)).toBeNull();
	});

	test('keeps looking while the feed may still be at the position', () => {
		const same = [60, 61, 62, 63, 64, 65].map((id) => item(id, 30));
		expect(findInFeed(same, position(99, 30), true)).toBeNull();
	});

	test('looks for a link in the whole feed', () => {
		const path = trackPath('https://soundcloud.com/artist/track-20?in=x');
		expect(findInFeed(feed, { path: path ?? '' }, true)).toBe(3);
		expect(findInFeed(feed, { path: 'artist/other' }, true)).toBeNull();
		expect(findInFeed(feed, { path: 'artist/other' }, false)).toBe(-1);
	});
});

describe('trackPath', () => {
	test('reads track links of every SoundCloud page', () => {
		expect(trackPath('https://m.soundcloud.com/n/Artist/Track')).toBe(
			'artist/track',
		);
		expect(trackPath('https://soundcloud.com/artist/sets/name')).toBeNull();
		expect(trackPath('https://example.com/artist/track')).toBeNull();
		expect(trackPath('artist track')).toBeNull();
	});
});
