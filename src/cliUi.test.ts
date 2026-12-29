import { describe, expect, test } from 'bun:test';
import {
	box,
	colorEnabled,
	createPalette,
	keyValueLines,
	loginStatusLine,
	looksLikeUrl,
	normalizeUrlInput,
	searchResultLabel,
	splitUrls,
	truncate,
	visibleWidth,
} from './cliUi';
import { formatBytes, formatDuration } from './format';
import type { SearchResult } from './types';

const plain = createPalette(false);
const colored = createPalette(true);

describe('colorEnabled', () => {
	test('follows the terminal by default', () => {
		expect(colorEnabled({}, true)).toBeTrue();
		expect(colorEnabled({}, false)).toBeFalse();
		expect(colorEnabled({ TERM: 'dumb' }, true)).toBeFalse();
	});

	test('NO_COLOR wins, FORCE_COLOR forces', () => {
		expect(colorEnabled({ NO_COLOR: '1', FORCE_COLOR: '1' }, true)).toBeFalse();
		expect(colorEnabled({ FORCE_COLOR: '1' }, false)).toBeTrue();
		expect(colorEnabled({ FORCE_COLOR: '0' }, true)).toBeFalse();
		// An empty NO_COLOR does not count.
		expect(colorEnabled({ NO_COLOR: '' }, true)).toBeTrue();
	});
});

describe('palette', () => {
	test('wraps text in ANSI codes only when enabled', () => {
		expect(plain.red('x')).toBe('x');
		expect(colored.red('x')).toBe('\x1b[31mx\x1b[39m');
		expect(Bun.stripANSI(colored.bold(colored.green('ok')))).toBe('ok');
		expect(visibleWidth(colored.cyan('héllo'))).toBe(5);
	});
});

describe('box', () => {
	test('pads every line to the widest one', () => {
		const lines = box(['a', colored.red('three')], { title: 'T' }).split('\n');
		expect(lines.map(Bun.stripANSI)).toEqual([
			'╭─ T ───╮',
			'│ a     │',
			'│ three │',
			'╰───────╯',
		]);
	});

	test('lines up characters that take two columns', () => {
		const lines = box(['東京 track', 'abc']).split('\n');
		expect(new Set(lines.map(visibleWidth)).size).toBe(1);
	});

	test('leaves out the frame when a line does not fit', () => {
		expect(box(['a', 'long line'], { title: 'T', columns: 12 })).toBe(
			'T\na\nlong line',
		);
	});

	test('grows to fit a long title', () => {
		const [top, line] = box(['a'], { title: 'Downloaded' }).split('\n');
		expect(visibleWidth(top ?? '')).toBe(visibleWidth(line ?? ''));
	});
});

test('keyValueLines lines up the values', () => {
	expect(
		keyValueLines(
			[
				['File', 'a.mp3'],
				['Format', 'mp3'],
			],
			plain,
		),
	).toEqual(['File    a.mp3', 'Format  mp3']);
});

test('truncate ends a cut string with an ellipsis', () => {
	expect(truncate('abcdef', 4)).toBe('abc…');
	expect(truncate('abc', 4)).toBe('abc');
});

test.each([
	[0, '0:00'],
	[59_400, '0:59'],
	[187_000, '3:07'],
	[3_723_000, '1:02:03'],
	[Number.NaN, '0:00'],
])('formatDuration(%p) is %p', (ms, text) => {
	expect(formatDuration(ms)).toBe(text);
});

test.each([
	[512, '512 B'],
	[2048, '2.0 KB'],
	[9_800_000, '9.3 MB'],
	[300 * 1024 * 1024, '300 MB'],
])('formatBytes(%p) is %p', (bytes, text) => {
	expect(formatBytes(bytes)).toBe(text);
});

describe('searchResultLabel', () => {
	const result: SearchResult = {
		id: 1,
		url: 'https://soundcloud.com/a/b',
		title: 'Song',
		artist: 'Artist',
		uploader: 'artist',
		artworkUrl: null,
		durationMs: 187_000,
		genre: null,
		tags: [],
		description: null,
		source: 'gate',
		playback: 'full',
	};

	test('shows the badge, title, artist and duration', () => {
		expect(searchResultLabel(result, plain)).toBe(
			'[GATE] Song — Artist · 3:07',
		);
		expect(
			searchResultLabel({ ...result, source: 'download' }, plain),
		).toStartWith('[FREE DL]');
	});

	test('keeps long titles within the width', () => {
		const label = searchResultLabel(
			{ ...result, title: 'x'.repeat(200), artist: 'y'.repeat(80) },
			colored,
			60,
		);
		expect(visibleWidth(label)).toBeLessThanOrEqual(60);
	});
});

test('loginStatusLine shows both states', () => {
	expect(
		loginStatusLine({ soundcloud: 'valid', spotify: 'missing' }, plain),
	).toBe('SoundCloud ● valid   Spotify ● missing');
});

describe('URL input', () => {
	test('splitUrls splits on spaces, newlines and commas between links', () => {
		expect(
			splitUrls(
				' https://soundcloud.com/a/b https://soundcloud.com/c/d,soundcloud.com/e/f,\nhttps://soundcloud.com/g/h ',
			),
		).toEqual([
			'https://soundcloud.com/a/b',
			'https://soundcloud.com/c/d',
			'soundcloud.com/e/f',
			'https://soundcloud.com/g/h',
		]);
		expect(splitUrls('  ')).toEqual([]);
	});

	test('splitUrls keeps a comma inside a link', () => {
		expect(
			splitUrls(
				'https://soundcloud.com/a/b?si=x,,y, https://soundcloud.com/c/d',
			),
		).toEqual([
			'https://soundcloud.com/a/b?si=x,,y',
			'https://soundcloud.com/c/d',
		]);
	});

	test('looksLikeUrl tells links from search words', () => {
		expect(looksLikeUrl('https://soundcloud.com/a/b')).toBeTrue();
		expect(looksLikeUrl('soundcloud.com/a/b')).toBeTrue();
		expect(looksLikeUrl('on.soundcloud.com/abc')).toBeTrue();
		expect(looksLikeUrl('daft punk')).toBeFalse();
		expect(looksLikeUrl('AC/DC')).toBeFalse();
	});

	test('normalizeUrlInput adds https:// when missing', () => {
		expect(normalizeUrlInput(' soundcloud.com/a/b ')).toBe(
			'https://soundcloud.com/a/b',
		);
		expect(normalizeUrlInput('http://x.com/a')).toBe('http://x.com/a');
	});
});
