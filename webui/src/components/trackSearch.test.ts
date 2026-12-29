/// <reference types="bun" />

import { describe, expect, test } from 'bun:test';
import type { SearchResult } from '../../../src/types';
import { API_BASE } from './apiBase';
import {
	appendSearchResults,
	isTrackUrlInput,
	searchThumbnailUrl,
	splitLinks,
} from './trackSearch';

function result(id: number): SearchResult {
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
	};
}

describe('isTrackUrlInput', () => {
	test('fetches links and searches everything else', () => {
		expect(isTrackUrlInput(' https://soundcloud.com/artist/track ')).toBe(true);
		expect(isTrackUrlInput('HTTP://soundcloud.com/artist/track')).toBe(true);
		expect(isTrackUrlInput('artist - track')).toBe(false);
		expect(isTrackUrlInput('soundcloud.com/artist/track')).toBe(false);
	});
});

describe('appendSearchResults', () => {
	test('skips tracks that an earlier page already returned', () => {
		expect(
			appendSearchResults([result(1), result(2)], [result(2), result(3)]).map(
				({ id }) => id,
			),
		).toEqual([1, 2, 3]);
	});
});

describe('splitLinks', () => {
	test('leaves the punctuation around a link out of it', () => {
		expect(splitLinks('DL (https://a.com/x?y=1). Or https://b.com/')).toEqual([
			'DL (',
			'https://a.com/x?y=1',
			'). Or ',
			'https://b.com/',
			'',
		]);
	});

	test('keeps brackets that belong to a link', () => {
		expect(splitLinks('(See https://a.com/House_(music)).')).toEqual([
			'(See ',
			'https://a.com/House_(music)',
			').',
		]);
	});
});

describe('searchThumbnailUrl', () => {
	test('requests the small artwork size through the API proxy', () => {
		const url = new URL(
			searchThumbnailUrl('https://i1.sndcdn.com/artworks-abc-t500x500.jpg'),
		);
		expect(url.origin + url.pathname).toBe(`${API_BASE}/api/artwork`);
		expect(url.searchParams.get('url')).toBe(
			'https://i1.sndcdn.com/artworks-abc-large.jpg',
		);
	});
});
