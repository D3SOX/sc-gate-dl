import { describe, expect, test } from 'bun:test';
import type { AccessibleNode } from './atspi';
import {
	findCaptcha,
	findPageFocusPoint,
	findPageRetryButton,
	findRepostButton,
	firefoxProxyPrefs,
} from './firefoxRepost';

const node = (
	role: string,
	name: string,
	[x, y, width, height]: [number, number, number, number],
	doc = 2,
): AccessibleNode => ({ role, name, x, y, width, height, doc });

// Read from SoundCloud's track page and DataDome's challenge in Firefox.
const trackButtons = [
	node('button', 'Share', [668, 515, 40, 40]),
	node('button', 'Copy link', [716, 515, 40, 40]),
	node('button', 'Repost', [764, 515, 40, 40]),
	node('button', 'Add to playlist', [812, 515, 40, 40]),
];
const challenge = [
	node('button', 'Switch to the visual verification', [577, 341, 45, 30], 3),
	node('button', 'Reload the verification', [814, 342, 45, 30], 3),
	node('section', '', [551, 382, 338, 121], 3),
	node('section', '', [580, 382, 280, 60], 3),
	node('status bar', '', [580, 402, 280, 40], 3),
	node('paragraph', '', [551, 403, 338, 40], 3),
	node('section', '', [580, 443, 63, 40], 3),
];

describe('findRepostButton', () => {
	test('finds the Repost button', () => {
		expect(findRepostButton(trackButtons)).toEqual({
			state: 'repost',
			at: { x: 784, y: 535 },
		});
	});

	test('sees a track that is already reposted', () => {
		expect(
			findRepostButton([
				node('section', 'Unpost / Edit repost', [764, 515, 40, 40]),
				node('button', 'Unpost / Edit repost', [764, 515, 40, 40]),
			]),
		).toEqual({ state: 'reposted' });
	});

	test('sees the caption dialog that hides the page after a repost', () => {
		expect(
			findRepostButton([
				node(
					'dialog',
					'You reposted Karol G, Judeline, Rusowsky - BbY WOW',
					[764, 571, 444, 222],
				),
				node('button', 'Delete repost', [938, 736, 118, 40]),
			]),
		).toEqual({ state: 'reposted' });
	});

	test('ignores hidden buttons and a page still loading', () => {
		expect(findRepostButton([node('button', 'Repost', [-1, -1, -1, -1])])).toBe(
			null,
		);
		expect(findRepostButton([])).toBe(null);
	});
});

describe('findCaptcha', () => {
	test('finds the slider handle and drags it onto the target box', () => {
		expect(findCaptcha([...trackButtons, ...challenge])).toEqual({
			doc: 3,
			slider: { from: { x: 611.5, y: 463 }, to: { x: 834.5, y: 463 } },
		});
	});

	test('finds the Retry button after a failed slide', () => {
		expect(
			findCaptcha([
				node('button', 'Reload the verification', [814, 342, 45, 30], 3),
				node('button', 'RETRY', [583, 415, 274, 40], 3),
			]),
		).toEqual({ doc: 3, retry: { x: 720, y: 435 } });
	});

	test('is null without a challenge', () => {
		expect(findCaptcha(trackButtons)).toBe(null);
	});
});

describe('findPageRetryButton', () => {
	test('finds SoundCloud Retry and Firefox Try Again buttons', () => {
		expect(
			findPageRetryButton([
				node('heading', 'Sorry, something went wrong.', [590, 295, 260, 24], 1),
				node('button', 'Retry', [675, 340, 56, 38], 1),
			]),
		).toEqual({ x: 703, y: 359 });
		expect(
			findPageRetryButton([
				node('button', 'Try Again', [200, 300, 100, 32], 1),
			]),
		).toEqual({ x: 250, y: 316 });
	});

	test('ignores captcha Retry, hidden buttons, and browser chrome', () => {
		expect(
			findPageRetryButton(
				[
					node('button', 'RETRY', [583, 415, 274, 40], 3),
					node('button', 'Retry', [-1, -1, 0, 0], 1),
					node('button', 'Retry', [10, 10, 40, 20], 0),
				],
				3,
			),
		).toBe(null);
		expect(findPageRetryButton(trackButtons)).toBe(null);
	});
});

describe('findPageFocusPoint', () => {
	test('returns a safe margin point inside the first visible web document', () => {
		expect(
			findPageFocusPoint([
				node('frame', 'SoundCloud — Mozilla Firefox', [0, 0, 1440, 900], 0),
				node('document web', 'Stream Rip it', [0, 85, 1440, 815], 1),
				node('document web', 'New Tab', [0, 85, 1440, 815], 2),
			]),
		).toEqual({ x: 16, y: 105 });
	});

	test('returns null without a visible web document', () => {
		expect(
			findPageFocusPoint([node('document web', 'Hidden', [0, 0, 0, 0], 1)]),
		).toBe(null);
	});
});

describe('firefoxProxyPrefs', () => {
	test('uses no proxy without one', () => {
		expect(firefoxProxyPrefs('')).toEqual([]);
	});

	test('takes over a SOCKS5 proxy, with DNS through it', () => {
		expect(firefoxProxyPrefs('socks5://10.0.0.2:1080')).toEqual([
			'user_pref("network.proxy.type", 1);',
			'user_pref("network.proxy.socks", "10.0.0.2");',
			'user_pref("network.proxy.socks_port", 1080);',
			'user_pref("network.proxy.socks_version", 5);',
			'user_pref("network.proxy.socks_remote_dns", true);',
		]);
	});

	test('takes over an HTTP proxy for HTTPS too', () => {
		expect(firefoxProxyPrefs('http://proxy.example:3128')).toContain(
			'user_pref("network.proxy.ssl", "proxy.example");',
		);
	});

	test('refuses proxies Firefox cannot use without a prompt', () => {
		expect(firefoxProxyPrefs('socks5://user:pass@10.0.0.2:1080')).toBe(null);
		expect(firefoxProxyPrefs('https://proxy.example:443')).toBe(null);
		expect(firefoxProxyPrefs('not a url')).toBe(null);
	});
});
