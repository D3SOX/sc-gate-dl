import type { Metadata } from './types';

/** Promo fluff often glued onto SoundCloud / gate titles. */
const PROMO = String.raw`free\s*d(?:own)?l(?:oad)?s?|free[\s._-]*dl`;
/** Also common words, so they only count in brackets or next to a separator. */
const PROMO_OR_WORD = String.raw`${PROMO}|out\s*now|premiere|exclusive`;

const PROMO_PATTERNS = (
	[
		[
			String.raw`\s*[\[\(\{]\s*(?:${PROMO_OR_WORD})\s*[\]\)\}]\s*(?:[-–—|/:·•]+\s*)?`,
			' ',
		],
		[String.raw`\s*[-–—|/·•*]+\s*(?:${PROMO_OR_WORD})(?:\s*\*+)?\s*$`, ''],
		// The tag must start a word, or `About Now` would lose `out Now`.
		[String.raw`\b(?:${PROMO}|out\s*now)(?:\s*\*+)?\s*$`, ''],
		[String.raw`^\s*(?:${PROMO_OR_WORD})\s*[-–—|/:·•]+\s*`, ''],
		[String.raw`^\s*(?:${PROMO})\s+`, ''],
		[String.raw`\s{2,}`, ' '],
		[String.raw`^[\s\-–—|/·•]+|[\s\-–—|/·•]+$`, ''],
	] as const
).map(
	([pattern, replacement]) => [new RegExp(pattern, 'gi'), replacement] as const,
);

/** The value without promo texts, or unchanged when it is nothing else. */
export function cleanPromoTags(value: string): string {
	let result = value.trim();
	// Again after each change, since `Track - Exclusive - FREE DL` has two.
	for (let previous = ''; result !== previous; ) {
		previous = result;
		for (const [pattern, replacement] of PROMO_PATTERNS) {
			result = result.replace(pattern, replacement);
		}
		result ||= previous;
	}
	return result;
}

function normalizedArtistCredits(value: string): string[] {
	return value
		.normalize('NFKD')
		.replace(/\p{M}/gu, '')
		.toLocaleLowerCase()
		.replace(/\b(?:featuring|feat|ft|with|versus|vs)\.?\b/gu, '&')
		.split(/\s*(?:,|&|\+|×)\s*|\s+and\s+/u)
		.map((credit) => credit.replace(/[^\p{L}\p{N}]+/gu, ''))
		.filter(Boolean)
		.sort();
}

function artistCreditsMatch(left: string, right: string): boolean {
	const leftCredits = normalizedArtistCredits(left);
	const rightCredits = normalizedArtistCredits(right);
	return (
		leftCredits.length > 0 &&
		leftCredits.length === rightCredits.length &&
		leftCredits.every((credit, index) => credit === rightCredits[index])
	);
}

/** Strip a leading/trailing artist credit even when its separators differ. */
export function stripDuplicateArtistFromTitle(
	title: string,
	artist: string,
): string {
	const trimmedArtist = artist.trim();
	const trimmedTitle = title.trim();
	if (!trimmedArtist || !trimmedTitle) return trimmedTitle;

	for (const separator of trimmedTitle.matchAll(/\s+[-–—|:]\s+/gu)) {
		const index = separator.index;
		const left = trimmedTitle.slice(0, index).trim();
		const right = trimmedTitle.slice(index + separator[0].length).trim();
		if (artistCreditsMatch(left, trimmedArtist)) return right;
		if (artistCreditsMatch(right, trimmedArtist)) return left;
	}

	return trimmedTitle;
}

/** Fields with nothing left are missing, so the file keeps its own tag. */
export function cleanMetadataFields(meta: Metadata): Metadata {
	const artist = cleanPromoTags(meta.artist || '');
	const title = stripDuplicateArtistFromTitle(
		cleanPromoTags(meta.title || ''),
		artist,
	);
	return {
		title: title || undefined,
		artist: artist || undefined,
		album: cleanPromoTags(meta.album || '') || undefined,
		genre: cleanPromoTags(meta.genre || '') || undefined,
	};
}

/** Like cleanMetadataFields, but a field the user filled or emptied ends up empty, which removes the tag. */
export function cleanEditedMetadata(meta: Metadata): Metadata {
	const cleaned = cleanMetadataFields(meta);
	for (const field of ['title', 'artist', 'album', 'genre'] as const) {
		if (meta[field] !== undefined) cleaned[field] ??= '';
	}
	return cleaned;
}

export function metadataEquals(a: Metadata, b: Metadata): boolean {
	return (
		(a.title || '') === (b.title || '') &&
		(a.artist || '') === (b.artist || '') &&
		(a.album || '') === (b.album || '') &&
		(a.genre || '') === (b.genre || '')
	);
}

export function metadataNeedsCleanup(meta: Metadata): boolean {
	return !metadataEquals(meta, cleanMetadataFields(meta));
}
