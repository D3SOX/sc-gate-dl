import { describe, expect, test } from 'bun:test';
import type { AccessibleNode } from './atspi';
import { firefoxProxyPrefs } from './firefoxLogin';
import {
	findCaptcha,
	findPageRetryButton,
	findRepostButton,
	findRepostDialogClose,
	findTrackControl,
	scrollToward,
} from './firefoxRepost';
import { roleName } from './windowsDesktop';
import { keystrokes } from './x11Input';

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
			state: 'todo',
			at: { x: 784, y: 535 },
		});
	});

	test('sees a track that is already reposted', () => {
		expect(
			findRepostButton([
				node('section', 'Unpost / Edit repost', [764, 515, 40, 40]),
				node('button', 'Unpost / Edit repost', [764, 515, 40, 40]),
			]),
		).toEqual({ state: 'done' });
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
		).toEqual({ state: 'done' });
	});

	test('ignores hidden buttons and a page still loading', () => {
		expect(findRepostButton([node('button', 'Repost', [-1, -1, -1, -1])])).toBe(
			null,
		);
		expect(findRepostButton([])).toBe(null);
	});
});

test('findRepostDialogClose picks the caption dialog, not other Close buttons', () => {
	const page = node('button', 'Close', [1287, 195, 22, 22], 1);
	expect(
		findRepostDialogClose([
			page,
			node('dialog', 'You reposted Divasi - No Comment', [764, 614, 444, 222]),
			node('button', 'close', [1151, 633, 40, 40]),
			node('button', 'Delete repost', [938, 779, 118, 40]),
		]),
	).toEqual({ x: 1171, y: 653 });
	expect(findRepostDialogClose([page, ...trackButtons])).toBe(null);
});

describe('findCaptcha', () => {
	test('finds the slider handle and drags it onto the target box', () => {
		expect(findCaptcha([...trackButtons, ...challenge])).toEqual({
			slider: { from: { x: 611.5, y: 463 }, to: { x: 834.5, y: 463 } },
		});
	});

	test('finds the Retry button after a failed slide', () => {
		expect(
			findCaptcha([
				node('button', 'Reload the verification', [814, 342, 45, 30], 3),
				node('button', 'RETRY', [583, 415, 274, 40], 3),
			]),
		).toEqual({ retry: { x: 720, y: 435 } });
	});

	test('is null without a challenge', () => {
		expect(findCaptcha(trackButtons)).toBe(null);
	});
});

describe('findPageRetryButton', () => {
	test('finds Retry on SoundCloud error screen in the same document', () => {
		expect(
			findPageRetryButton([
				node('heading', 'Sorry, something went wrong.', [590, 295, 260, 24], 1),
				node('button', 'Retry', [675, 340, 56, 38], 1),
			]),
		).toEqual({ x: 703, y: 359 });
	});

	test('ignores Retry without the SoundCloud error message, in other docs, or hidden', () => {
		expect(
			findPageRetryButton([
				node('button', 'Retry', [583, 415, 274, 40], 1),
				node('heading', 'Sorry, something went wrong.', [590, 295, 260, 24], 2),
				node('button', 'Retry', [-1, -1, 0, 0], 2),
				node('button', 'Retry', [10, 10, 40, 20], 0),
			]),
		).toBe(null);
		expect(findPageRetryButton(trackButtons)).toBe(null);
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

// SoundCloud's logged-in track page in Firefox: the player bar (doc 1) and
// the track frame (doc 2), as the accessibility bus listed them.
const trackPage = [
	node('button', 'Like', [1204, 862, 40, 28], 1),
	node('button', 'Follow', [1252, 862, 40, 28], 1),
	node('button', 'Like', [124, 558, 78, 40]),
	node('entry', 'Add a comment to this track', [242, 558, 378, 40]),
	node('button', 'Post comment', [620, 566, 24, 24]),
	node('button', 'Repost', [764, 558, 40, 40]),
	node('button', 'Like', [924, 881, 24, 24]),
	node('button', 'Follow', [996, 767, 148, 32]),
];

describe('findTrackControl', () => {
	test("finds the track's own controls, not the player bar's or a comment's", () => {
		expect(findTrackControl(trackPage, 'like')).toEqual({
			state: 'todo',
			at: { x: 163, y: 578 },
		});
		expect(findTrackControl(trackPage, 'follow')).toEqual({
			state: 'todo',
			at: { x: 1070, y: 783 },
		});
		expect(findTrackControl(trackPage, 'comment')).toEqual({
			state: 'todo',
			at: { x: 431, y: 578 },
		});
		expect(findTrackControl(trackPage, 'repost')).toEqual({
			state: 'todo',
			at: { x: 784, y: 578 },
		});
	});

	test('reports done once the buttons flip, and nothing before the track loads', () => {
		const done = trackPage.map((entry) =>
			entry.doc !== 2
				? entry
				: entry.name === 'Like' && entry.y === 558
					? { ...entry, name: 'Liked' }
					: entry.name === 'Follow'
						? { ...entry, name: 'Following' }
						: entry.name === 'Repost'
							? { ...entry, name: 'Unpost / Edit repost' }
							: entry,
		);
		expect(findTrackControl(done, 'like')).toEqual({ state: 'done' });
		expect(findTrackControl(done, 'follow')).toEqual({ state: 'done' });
		expect(findTrackControl(done, 'repost')).toEqual({ state: 'done' });
		const playerOnly = trackPage.filter((entry) => entry.doc === 1);
		expect(findTrackControl(playerOnly, 'like')).toBe(null);
		expect(findTrackControl(playerOnly, 'follow')).toBe(null);
	});
});

describe('scrollToward', () => {
	const page = (height: number, frameHeight = height) => [
		node('document web', 'Track', [0, 85, 1280, height], 1),
		node('document web', 'Track', [0, 85, 1280, frameHeight], 2),
	];

	test('leaves a control in view alone', () => {
		expect(scrollToward(page(815), { x: 1070, y: 783 }, 2)).toBe(null);
	});

	test('scrolls down to a control below a small screen or behind the player', () => {
		expect(scrollToward(page(667), { x: 1070, y: 783 }, 2)?.notches).toBe(2);
		expect(scrollToward(page(667), { x: 1070, y: 720 }, 2)?.notches).toBe(2);
	});

	test('scrolls up to a control above the view', () => {
		expect(scrollToward(page(667), { x: 163, y: -40 }, 2)?.notches).toBe(-2);
	});

	test('scrolls when the frame ends before the page does', () => {
		expect(scrollToward(page(815, 400), { x: 60, y: 600 }, 2)).toEqual({
			at: { x: 640, y: 315 },
			notches: 2,
		});
	});
});

// Control types and ARIA roles as Firefox reports them on Windows.
describe('roleName', () => {
	test('names Windows roles like the accessibility bus does', () => {
		expect(roleName(50000, 'button')).toBe('button');
		expect(roleName(50004, 'textbox')).toBe('entry');
		expect(roleName(50030, 'document')).toBe('document web');
		expect(roleName(50026, 'generic')).toBe('section');
		expect(roleName(50026, 'status')).toBe('status bar');
		expect(roleName(50033, 'dialog')).toBe('dialog');
	});
});

describe('keystrokes', () => {
	test('types ASCII on a US layout, with Shift where it needs one', () => {
		expect(keystrokes('Hi!')).toEqual([
			{ keysym: 0x68, shift: true },
			{ keysym: 0x69, shift: false },
			{ keysym: 0x31, shift: true },
		]);
		expect(keystrokes('a "b"')?.map((key) => key.shift)).toEqual([
			false,
			false,
			true,
			false,
			true,
		]);
	});

	test('refuses characters a US keyboard lacks', () => {
		expect(keystrokes('schön 🔥')).toBe(null);
	});
});
