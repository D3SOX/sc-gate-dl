const PROMO_RE =
	/\bfree\s*(?:dl|download|donwload)\b(?:\s+on\s+bandcamp\b)?|\(\s*free\s*\)/g;
const VERSION =
	'\\b(?:re)?(?:mix|edit|version|dub|vip|bootleg|work|flip|live|instrumental|acapella|acoustic|master|mastered)\\b';
/** Parts that one title can have and the other lack for the same recording. */
const NEUTRAL_RE = new RegExp(
	`\\boriginal mix\\b|\\b(?:clip|preview|out now)\\b|\\b(?:feat|ft|featuring)\\b.*?(?=[()[\\]]|\\s-\\s|${VERSION}|$)`,
	'g',
);
/** SoundCloud titles name the label or genre in square brackets. */
const LABEL_RE = new RegExp(`\\[(?![^\\]]*${VERSION})[^\\]]*\\]`, 'g');

function normalize(title: string): string {
	return title
		.normalize('NFKD')
		.replace(/[\u0300-\u036f'’`]/g, '')
		.normalize('NFKC')
		.toLowerCase()
		.replaceAll('_', ' ')
		.replace(PROMO_RE, ' ');
}

const words = (text: string): string[] =>
	text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/** `Artist - Title (Mix)` is called `artist title mix` and `title mix`. */
function names(title: string): string[] {
	const parts = title
		.split(/\s[-~]+|[-~]+\s|[–—•|"“”]|:\s/)
		.map((part) => words(part).join(' '))
		.filter(Boolean);
	return parts.map((_, index) => parts.slice(index).join(' '));
}

/** How many words the shorter title has when the longer one ends with it. */
function commonNameLength(a: string, b: string): number {
	const [namesA, namesB] = [names(a), names(b)];
	const common = [namesA[0], namesB[0]].filter(
		(name) => name && namesA.includes(name) && namesB.includes(name),
	);
	return common[0]?.split(' ').length ?? 0;
}

/**
 * At least 1 when `candidate` names the same recording as `wanted`, and more
 * the longer the name they have in common. Another version of the track stays
 * below 1, where the score is only the share of common words.
 */
export function titleMatchScore(candidate: string, wanted: string): number {
	const a = normalize(candidate);
	const b = normalize(wanted);
	const exact = commonNameLength(a, b);
	if (exact) return exact + 0.5;
	const loose = commonNameLength(
		a.replace(NEUTRAL_RE, ' '),
		b.replace(LABEL_RE, ' ').replace(NEUTRAL_RE, ' '),
	);
	if (loose) return loose;
	const wordsA = new Set(words(a));
	const wordsB = new Set(words(b));
	// The same words in another order can be another version, so never 1.
	return wordsA.intersection(wordsB).size / (wordsA.union(wordsB).size + 1);
}
