import { describe, expect, test } from 'bun:test';
import { LIVE_CASES } from '../live/cases';
import { GATE_LABELS } from '../src/gateProviders';

const source = await Bun.file(
	new URL('./sc-gate-dl.user.js', import.meta.url),
).text();

/** What `isMuiTrackMoreButton` reads of a button. */
class FakeButton {
	id = '';
	classList: { contains(name: string): boolean };

	constructor(
		classes: string[],
		private attributes: Record<string, string> = {},
		private ancestors: string[] = [],
	) {
		this.classList = { contains: (name) => classes.includes(name) };
		this.id = attributes.id ?? '';
	}

	getAttribute(name: string) {
		return this.attributes[name] ?? null;
	}

	closest(selector: string) {
		return this.ancestors.includes(selector) ? this : null;
	}
}

function slice(start: string, end: string): string {
	const from = source.indexOf(start);
	const to = source.indexOf(end, from);
	if (from < 0 || to < 0) throw new Error(`${start.trim()} not found`);
	return source.slice(from, to + end.length);
}

/** Functions of the script by name, which is one closure without exports. */
function load<T>(...names: string[]): T {
	return Function(
		`"use strict";
		${slice('\tconst DEFAULT_WEBUI_BASE =', ';\n')}
		${slice('\tconst STORE_SERVICES =', '\n\t};\n')}
		${names.map((name) => slice(`\tfunction ${name}(`, '\n\t}\n')).join('\n')}
		return { ${names.join(', ')} };`,
	)() as T;
}

const {
	shouldRunInDocument,
	updateFeedPlaybackOrigin,
	storeServiceForUrl,
	normalizeWebuiBase,
	parseWebuiBases,
	apiOriginFromWebui,
	isMuiTrackMoreButton,
} = load<{
	shouldRunInDocument(isTopLevel: boolean, pathname: string): boolean;
	updateFeedPlaybackOrigin(
		currentOrigin: string | null,
		feedCardUrl: string | null,
		outsidePlaybackSelection: boolean,
	): string | null;
	storeServiceForUrl(href: string): string | null;
	normalizeWebuiBase(value: string): string;
	parseWebuiBases(raw: string, options?: { strict?: boolean }): string[];
	apiOriginFromWebui(webuiBase: string): string;
	isMuiTrackMoreButton(el: FakeButton): boolean;
}>(
	'shouldRunInDocument',
	'updateFeedPlaybackOrigin',
	'storeServiceForUrl',
	'normalizeWebuiBase',
	'parseWebuiBases',
	'apiOriginFromWebui',
	'isMuiTrackMoreButton',
);

describe('userscript scope', () => {
	test('runs controls inside MUI track watch frames', () => {
		expect(source).not.toMatch(/^\/\/ @noframes\s*$/m);
		expect(shouldRunInDocument(false, '/n/reesemusicofficial/kisses')).toBe(
			true,
		);
		expect(shouldRunInDocument(false, '/n/artist/track/s-secret')).toBe(true);
	});

	test('keeps unrelated frames disabled', () => {
		expect(shouldRunInDocument(true, '/feed')).toBe(true);
		expect(shouldRunInDocument(false, '/feed')).toBe(false);
		expect(shouldRunInDocument(false, '/n/artist/sets/playlist')).toBe(false);
	});
});

describe('feed playback origin', () => {
	test('clears feed provenance when another track is selected outside the feed', () => {
		expect(
			updateFeedPlaybackOrigin('https://soundcloud.com/feed/track', null, true),
		).toBeNull();
	});

	test('preserves feed provenance through unrelated page clicks', () => {
		const origin = 'https://soundcloud.com/feed/track';
		expect(updateFeedPlaybackOrigin(origin, null, false)).toBe(origin);
	});
});

describe('store links', () => {
	/** Every gate and Bandcamp, so the script's list cannot miss one of the app's. */
	const services = [...Object.keys(GATE_LABELS), 'bandcamp'];
	const liveLinks = Object.values(LIVE_CASES)
		.flat()
		.filter((live) => !live.resolveOnly && services.includes(live.provider));

	test('the live cases cover every service', () => {
		expect(new Set<string>(liveLinks.map((live) => live.provider))).toEqual(
			new Set(services),
		);
	});

	test.each([
		...liveLinks.map((live) => [live.url, live.provider]),
		[
			'https://mypresskit.info/gate/dj-felge-rihanna-umbrella-dj-felge-x-kluge-edit/',
			'mypresskit',
		],
		[
			'https://fangate.eu/tracks/user-2628-we-found-love-trance-edit',
			'fangate',
		],
		[
			'https://www.fangate.eu/tracks/user-2628-we-found-love-trance-edit',
			'fangate',
		],
		['https://www.artistfy.io/gate/divasi-no-comment-frtas/', 'artistfy'],
		['https://gaterush.me/5QGh1L?utm_source=soundcloud#top', 'gaterush'],
		['https://artist.bandcamp.com/', 'bandcamp'],
	])('recognizes %s', (url, service) => {
		expect(storeServiceForUrl(url)).toBe(service);
	});

	test.each([
		'https://www.mypresskit.info/',
		'https://www.mypresskit.info/marketplace',
		'https://example.com/gate/foo',
		'https://www.fangate.eu/',
		'https://notfangate.eu/tracks/some-track',
		'https://fangate.eu.example.com/tracks/some-track',
		'https://gate.backyardmix.club/',
		'https://backyardmix.club/g/we-rock-the-body',
		'https://gate.backyardmix.club.example.com/g/we-rock-the-body',
		'https://artistfy.io/gate/',
		'https://artistfy.io/divasi',
		'https://artistfy.io.example.com/gate/divasi-x',
		'https://hypeddit.com.example.com/track/4xzegg',
		'https://notbandcamp.com/track/foo',
	])('rejects %s', (url) => {
		expect(storeServiceForUrl(url)).toBeNull();
	});
});

describe('Web UI preferences', () => {
	test('normalizes HTTP(S) server addresses', () => {
		expect(normalizeWebuiBase(' http://192.168.178.57:4321/ ')).toBe(
			'http://192.168.178.57:4321',
		);
		expect(normalizeWebuiBase('https://downloads.example.com/?old=1#top')).toBe(
			'https://downloads.example.com',
		);
		expect(() => normalizeWebuiBase('ftp://downloads.example.com')).toThrow();
	});

	test('parses multiple server addresses in order', () => {
		expect(
			parseWebuiBases('http://192.168.178.57:4321\nhttp://100.64.0.1:8123/'),
		).toEqual(['http://192.168.178.57:4321', 'http://100.64.0.1:8123']);
		expect(
			parseWebuiBases(
				'http://192.168.178.57:4321, http://192.168.178.57:4321, http://100.64.0.1:8123',
			),
		).toEqual(['http://192.168.178.57:4321', 'http://100.64.0.1:8123']);
		expect(parseWebuiBases('')).toEqual(['http://localhost:4321']);
		expect(
			parseWebuiBases('http://ok:4321\nftp://bad\nhttp://also:8123', {
				strict: false,
			}),
		).toEqual(['http://ok:4321', 'http://also:8123']);
		expect(() => parseWebuiBases('http://ok:4321\nftp://bad')).toThrow();
	});

	test('maps Web UI addresses to API origins', () => {
		expect(apiOriginFromWebui('http://192.168.178.57:4321')).toBe(
			'http://192.168.178.57:3000',
		);
		expect(apiOriginFromWebui('http://100.64.0.1:8123')).toBe(
			'http://100.64.0.1:8123',
		);
	});
});

test('finds the menu button of the track, not of a comment or related track', () => {
	const trackMenu = {
		id: 'desktop-menu-button-1',
		'aria-label': 'Mehr Aktionen',
	};
	const button = 'MuiIconButton-root';
	const isTrackMenu = (
		classes: string[],
		attributes: Record<string, string>,
		ancestors?: string[],
	) => isMuiTrackMoreButton(new FakeButton(classes, attributes, ancestors));

	expect(isTrackMenu([button], trackMenu)).toBe(true);
	expect(isTrackMenu([button], { ...trackMenu, variant: 'ghost' })).toBe(false);
	expect(isTrackMenu([button, 'MuiIconButton-colorPrimary'], trackMenu)).toBe(
		false,
	);
	expect(isTrackMenu([button, 'MuiIconButton-sizeSmall'], trackMenu)).toBe(
		false,
	);
	expect(isTrackMenu([button], trackMenu, ['ul[aria-label], aside'])).toBe(
		false,
	);
});
