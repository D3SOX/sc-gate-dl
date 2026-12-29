import { expect, test } from 'bun:test';
import { titleMatchScore } from './titleMatch';

const LATINA = ['LATINA (perreo)', 'LATINA (guaracha)'];

/** The titles that share the best score, if it counts as a match. */
function matches(titles: string[], wanted: string): string[] {
	const scores = titles.map((title) => titleMatchScore(title, wanted));
	const best = Math.max(1, ...scores);
	return titles.filter((_, index) => scores[index] === best);
}

test.each<[wanted: string, titles: string[], expected: string[]]>([
	// Versions
	[
		'Linapary, Don Amor - LATINA (Guaracha) - FREE DONWLOAD',
		LATINA,
		['LATINA (guaracha)'],
	],
	['LATINA', LATINA, []],
	['LATINA (dembow)', ['LATINA', ...LATINA], []],
	['Artist - Love (Remix)', ['Love', 'Love (Remix)'], ['Love (Remix)']],
	['Artist - Love', ['Love', 'Love (Remix)'], ['Love']],
	['Artist - Love [VIP Mix]', ['Love', 'Hate'], []],
	['Artist - Love feat. Ana Remix', ['Love', 'Hate'], []],
	// Whole words and whole titles
	['Artist - Train (Remix)', ['Rain', 'Sun'], []],
	[
		'Artist - Sunrise [Free DL]',
		['Intro', 'Rise', 'Sunrise (Original Mix)'],
		['Sunrise (Original Mix)'],
	],
	[
		'Artist - Night Drive (Free Download)',
		['Night Drive (Original Mix)', 'Art', 'Night', 'Drive'],
		['Night Drive (Original Mix)'],
	],
	['Arfa - On You', ['Arfa', 'On You'], ['On You']],
	// Separators
	['Artist- Track Name', ['Track Name', 'Other'], ['Track Name']],
	['Artist • Track Name (FREE)', ['Track Name', 'Other'], ['Track Name']],
	// The same words in another order, where "Live" is the artist
	['Live - Lightning Crashes', ['Lightning Crashes (Live)', 'Other'], []],
	// What only one of both titles has
	['Arfa - On You (Free Download on Bandcamp)', ['On You', 'Con'], ['On You']],
	['Sunrise', ['Sunrise', 'Sunrise (Original Mix)'], ['Sunrise']],
	[
		'Artist - Sunrise (feat. Ana) [LABEL001]',
		['Sunrise', 'Sunset'],
		['Sunrise'],
	],
	['Sunrise', ['Artist - Sunrise', 'Artist - Sunset'], ['Artist - Sunrise']],
	['PREMIERE: Artist – Don’t Stop', ["Don't Stop", 'Stop'], ["Don't Stop"]],
	['Räuber - Café', ['Cafe', 'Rauber'], ['Cafe']],
	// Other scripts
	[
		'YOASOBI - 夜に駆ける (Remix)',
		['夜に駆ける', '夜に駆ける (Remix)'],
		['夜に駆ける (Remix)'],
	],
	['Артист - Дождь', ['Дождь', 'Поезд'], ['Дождь']],
	['אמן - גשם', ['גשם', 'שמש'], ['גשם']],
	['ศิลปิน - ฝน', ['ฝน', 'ฝัน'], ['ฝน']],
	// Nothing to go by
	['Intro', ['A - Intro', 'B - Intro'], ['A - Intro', 'B - Intro']],
	['', ['Intro'], []],
	['???', ['!!!'], []],
])('“%s” in %j is %j', (wanted, titles, expected) => {
	expect(matches(titles, wanted)).toEqual(expected);
});

test('ranks titles that do not match by their common words', () => {
	const score = (title: string) => titleMatchScore(title, 'Artist - LATINA');
	expect(score('LATINA guaracha v2')).toBeGreaterThan(score('Other'));
	expect(score('LATINA guaracha v2')).toBeLessThan(1);
	expect(score('Other')).toBe(0);
});
