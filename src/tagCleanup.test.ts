import { describe, expect, test } from 'bun:test';
import {
	cleanEditedMetadata,
	cleanMetadataFields,
	cleanPromoTags,
	stripDuplicateArtistFromTitle,
} from './tagCleanup';

describe('cleanPromoTags', () => {
	test('removes a bracketed premiere prefix', () => {
		expect(cleanPromoTags('[PREMIERE] Artist - Track')).toBe('Artist - Track');
		expect(cleanPromoTags('[PREMIERE]: Artist - Track')).toBe('Artist - Track');
	});

	test.each([
		['Premiere: Artist - Track', 'Artist - Track'],
		['Track - Exclusive', 'Track'],
		['Track (Free Download)', 'Track'],
		['Track FREE DL', 'Track'],
		['Free Download Track', 'Track'],
		['Track - FREE DL **', 'Track'],
		['Track - Exclusive - FREE DL', 'Track'],
		// Real words, and a title that is nothing else, stay.
		['Exclusive Love', 'Exclusive Love'],
		['Mutually Exclusive', 'Mutually Exclusive'],
		['Out Now Forever', 'Out Now Forever'],
		['Premiere Pro', 'Premiere Pro'],
		['Exclusive', 'Exclusive'],
		['Free DL', 'Free DL'],
		['', ''],
		['   ', ''],
	])('cleans %p to %p', (title, cleaned) => {
		expect(cleanPromoTags(title)).toBe(cleaned);
	});

	test('keeps words that only end like a promo tag', () => {
		expect(cleanPromoTags('About Now')).toBe('About Now');
		expect(cleanPromoTags('Track OUT NOW')).toBe('Track');
		expect(cleanPromoTags('Track [OUT NOW]')).toBe('Track');
	});
});

describe('metadata cleanup', () => {
	test('removes duplicated artist lists written with different separators', () => {
		expect(
			stripDuplicateArtistFromTitle(
				'Nite Sky (edit) - OSKAMAXX & ADEMES',
				'OSKAMAXX, ADEMES',
			),
		).toBe('Nite Sky (edit)');
	});

	test('matches reordered, differently cased artist credits', () => {
		expect(
			stripDuplicateArtistFromTitle(
				'ademes + oskamaxx — Nite Sky',
				'OSKAMAXX, ADEMES',
			),
		).toBe('Nite Sky');
	});

	test('keeps non-duplicate title credits intact', () => {
		expect(
			cleanMetadataFields({
				title: 'Nite Sky - Guest Remix',
				artist: 'OSKAMAXX, ADEMES',
			}),
		).toMatchObject({
			title: 'Nite Sky - Guest Remix',
			artist: 'OSKAMAXX, ADEMES',
		});
	});

	test('keeps a tag the user emptied as removed, and an absent one as absent', () => {
		expect(
			cleanEditedMetadata({ title: 'Song [FREE DL]', artist: 'A', album: '' }),
		).toEqual({ title: 'Song', artist: 'A', album: '', genre: undefined });
	});
});
