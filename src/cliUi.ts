/**
 * Small terminal styling helpers for the CLI: colors that turn themselves off
 * where they would show up as garbage, boxes, badges and number formats.
 */
import type { SoundcloudLoginState } from './soundcloud';
import type { SearchResult, SearchSource } from './types';

const CODES = {
	bold: [1, 22],
	dim: [2, 22],
	red: [31, 39],
	green: [32, 39],
	yellow: [33, 39],
	blue: [34, 39],
	magenta: [35, 39],
	cyan: [36, 39],
	gray: [90, 39],
} as const;

export type Style = keyof typeof CODES;
export type Palette = Record<Style, (text: string) => string>;

/**
 * Colors follow the usual conventions: NO_COLOR turns them off, FORCE_COLOR
 * turns them on, otherwise only an interactive terminal that is not "dumb".
 */
export function colorEnabled(
	env: Record<string, string | undefined> = process.env,
	isTTY: boolean | undefined = process.stdout.isTTY,
): boolean {
	if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
	if (env.FORCE_COLOR !== undefined) return env.FORCE_COLOR !== '0';
	return Boolean(isTTY) && env.TERM !== 'dumb';
}

export function createPalette(enabled: boolean): Palette {
	const palette = {} as Palette;
	for (const [name, [open, close]] of Object.entries(CODES)) {
		palette[name as Style] = enabled
			? (text) => `\x1b[${open}m${text}\x1b[${close}m`
			: (text) => text;
	}
	return palette;
}

/** The palette the CLI prints with. */
export const c = createPalette(colorEnabled());

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escapes
const ANSI_RE = /\x1b\[[0-9;]*m/g;

export const stripAnsi = (text: string) => text.replace(ANSI_RE, '');

/** Columns a string takes on screen, ignoring color codes. */
export const visibleWidth = (text: string) => [...stripAnsi(text)].length;

/** Cuts text to `width` columns, ending it with an ellipsis when cut. */
export function truncate(text: string, width: number): string {
	const chars = [...text];
	if (chars.length <= width) return text;
	return `${chars.slice(0, Math.max(0, width - 1)).join('')}…`;
}

/** Frames lines in a rounded box, with an optional title in the top edge. */
export function box(
	lines: string[],
	{ title, color = (text: string) => text }: BoxOptions = {},
): string {
	const inner = Math.max(
		...lines.map(visibleWidth),
		title ? visibleWidth(title) + 2 : 0,
	);
	const titlePart = title ? ` ${title} ` : '';
	const top = color(
		`╭─${titlePart}${'─'.repeat(inner - visibleWidth(titlePart) + 1)}╮`,
	);
	const body = lines.map(
		(line) =>
			`${color('│')} ${line}${' '.repeat(inner - visibleWidth(line))} ${color('│')}`,
	);
	const bottom = color(`╰${'─'.repeat(inner + 2)}╯`);
	return [top, ...body, bottom].join('\n');
}

export interface BoxOptions {
	title?: string;
	color?: (text: string) => string;
}

/** Label: value rows with the values lined up. */
export function keyValueLines(
	rows: [label: string, value: string][],
	palette: Palette = c,
): string[] {
	const width = Math.max(...rows.map(([label]) => label.length));
	return rows.map(
		([label, value]) => `${palette.dim(label.padEnd(width))}  ${value}`,
	);
}

export function banner(palette: Palette = c): string {
	return box(
		[
			`${palette.bold(palette.magenta('♪ sc-gate-dl'))}  ${palette.dim('SoundCloud gate downloader')}`,
		],
		{ color: palette.magenta },
	);
}

/** `3:07`, or `1:02:03` past an hour. */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return '0:00';
	const total = Math.round(ms / 1000);
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = String(total % 60).padStart(2, '0');
	return hours > 0
		? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
		: `${minutes}:${seconds}`;
}

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, bytes)} B`;
	const units = ['KB', 'MB', 'GB'];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

const SOURCE_BADGES: Record<SearchSource, [string, Style]> = {
	download: ['FREE DL', 'green'],
	gate: ['GATE', 'cyan'],
	none: ['NO LINK', 'gray'],
};

export function sourceBadge(source: SearchSource, palette: Palette = c) {
	const [label, style] = SOURCE_BADGES[source];
	return palette[style](`[${label}]`);
}

/** One line of the search result list. */
export function searchResultLabel(
	result: SearchResult,
	palette: Palette = c,
	width = 72,
): string {
	const badge = sourceBadge(result.source, palette);
	const duration = formatDuration(result.durationMs);
	const room = Math.max(20, width - visibleWidth(badge) - duration.length - 4);
	const artist = truncate(result.artist, Math.floor(room / 3));
	const title = truncate(result.title, room - visibleWidth(artist) - 3);
	return `${badge} ${palette.bold(title)} ${palette.dim(`— ${artist} · ${duration}`)}`;
}

const LOGIN_STYLES: Record<string, Style> = {
	valid: 'green',
	present: 'green',
	unverifiable: 'yellow',
	expired: 'yellow',
	missing: 'red',
	invalid: 'red',
};

/** `SoundCloud ● valid   Spotify ● missing`, colored by state. */
export function loginStatusLine(
	state: { soundcloud: SoundcloudLoginState; spotify: string },
	palette: Palette = c,
): string {
	const badge = (label: string, value: string) => {
		const style = palette[LOGIN_STYLES[value] ?? 'yellow'];
		return `${palette.dim(label)} ${style(`● ${value}`)}`;
	};
	return `${badge('SoundCloud', state.soundcloud)}   ${badge('Spotify', state.spotify)}`;
}

/** Splits pasted text into URLs: whitespace, commas and newlines separate them. */
export function splitUrls(text: string): string[] {
	const urls: string[] = [];
	for (const word of text.split(/\s+/)) {
		// A comma separates links only when a new link follows it; one inside a
		// link, such as ?si=x,y, stays part of that link.
		let current = '';
		for (const part of word.split(',')) {
			if (current && !looksLikeUrl(part)) {
				current = `${current},${part}`;
				continue;
			}
			if (current) urls.push(current.replace(/,+$/, ''));
			current = part;
		}
		if (current) urls.push(current.replace(/,+$/, ''));
	}
	return urls;
}

/** True when the text is meant as a link rather than search words. */
export function looksLikeUrl(text: string): boolean {
	const value = text.trim();
	return (
		/^https?:\/\//i.test(value) || /^[\w-]+(?:\.[\w-]+)+\/\S*$/.test(value)
	);
}

/** Adds `https://` to a link typed without it, such as `soundcloud.com/a/b`. */
export function normalizeUrlInput(text: string): string {
	const value = text.trim();
	return /^https?:\/\//i.test(value) ? value : `https://${value}`;
}

export const symbols = {
	ok: '✓',
	fail: '✗',
	warn: '!',
	arrow: '›',
	note: '♪',
};
