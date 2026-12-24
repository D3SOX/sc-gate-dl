import { describe, expect, test } from 'bun:test';
import {
	cleanMetadataFields,
	cleanPromoTags,
	stripDuplicateArtistFromTitle,
} from './tagCleanup';

describe('cleanPromoTags', () => {
	test('removes a bracketed premiere prefix', () => {
		expect(cleanPromoTags('[PREMIERE] Artist - Track')).toBe('Artist - Track');
		expect(cleanPromoTags('[PREMIERE]: Artist - Track')).toBe('Artist - Track');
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
});
