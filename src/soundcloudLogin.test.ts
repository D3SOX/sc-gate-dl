import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { Browser, Cookie, CookieData, Page } from 'puppeteer-core';
import {
	isSoundcloudLoginDocument,
	isSoundcloudLoginPage,
	signInToSoundcloud,
	soundcloudBlockHint,
	throwIfSoundcloudBlocked,
	waitForSoundcloudLogin,
} from './soundcloudLogin';
import * as utils from './utils';

let save: ReturnType<typeof spyOn<typeof utils, 'writeBrowserCookies'>>;
let wait: ReturnType<typeof spyOn<typeof utils, 'timeout'>>;
beforeEach(() => {
	save = spyOn(utils, 'writeBrowserCookies').mockResolvedValue(undefined);
	wait = spyOn(utils, 'timeout').mockResolvedValue(undefined);
});
afterEach(() => {
	save.mockRestore();
	wait.mockRestore();
});

describe('SoundCloud interactive login detection', () => {
	test('detects a SoundCloud sign-in page without an approval action', () => {
		expect(
			isSoundcloudLoginDocument(
				'https://secure.soundcloud.com/authorize',
				'Sign in or create an account',
				false,
			),
		).toBe(true);
		expect(
			isSoundcloudLoginDocument(
				'https://secure.soundcloud.com/authorize',
				'Create an account or sign in',
				false,
			),
		).toBe(true);
	});

	test('does not interrupt an OAuth approval page or another host', () => {
		expect(
			isSoundcloudLoginDocument(
				'https://secure.soundcloud.com/authorize',
				'Sign in or create an account',
				true,
			),
		).toBe(false);
		expect(
			isSoundcloudLoginDocument(
				'https://example.com/',
				'Sign in or create an account',
				false,
			),
		).toBe(false);
	});

	test('reports SoundCloud block page only on SoundCloud', () => {
		const blocked =
			'You have been blocked. We detected unusual activity from your device or network.';
		expect(() =>
			throwIfSoundcloudBlocked('https://secure.soundcloud.com/', blocked),
		).toThrow('SoundCloud blocked');
		expect(() =>
			throwIfSoundcloudBlocked('https://example.com/', blocked),
		).not.toThrow();
		expect(() =>
			throwIfSoundcloudBlocked(
				'https://soundcloud.com/signin',
				'Sign in or create an account',
			),
		).not.toThrow();
	});

	test('reports a DataDome hard block shown in its captcha frame', () => {
		const frame = (type: string) =>
			`https://geo.captcha-delivery.com/captcha/?initialCid=a&cid=b&t=${type}&referer=https%3A%2F%2Fapi-auth.soundcloud.com%2F`;
		expect(() =>
			throwIfSoundcloudBlocked('https://soundcloud.com/signin', '', [
				'https://soundcloud.com/signin',
				frame('bv'),
			]),
		).toThrow('SoundCloud blocked');
		// A solvable captcha (`t=fe`) is left to the user.
		expect(() =>
			throwIfSoundcloudBlocked('https://soundcloud.com/signin', '', [
				frame('fe'),
			]),
		).not.toThrow();
	});

	test('a block frame counts even when the page cannot be read', async () => {
		const page = {
			isClosed: () => false,
			url: () => 'https://soundcloud.com/signin',
			evaluate: async () => {
				throw new Error('Execution context was destroyed.');
			},
			frames: () => [
				{
					url: () =>
						'https://geo.captcha-delivery.com/captcha/?initialCid=a&cid=b&t=bv',
				},
			],
		} as unknown as Page;
		await expect(isSoundcloudLoginPage(page)).rejects.toThrow(
			'SoundCloud blocked',
		);
	});
});

describe('soundcloudBlockHint', () => {
	test('hints to reload once per block while someone signs in', async () => {
		const states = [false, true, true, false, true];
		let current = false;
		const page = {
			url: () => 'https://soundcloud.com/signin',
			frames: () => [],
			evaluate: async () =>
				current ? 'You have been blocked.' : 'Sign in or create an account',
		} as unknown as Page;
		const lines: string[] = [];
		const hint = soundcloudBlockHint(page, (line) => lines.push(line));
		for (const blocked of states) {
			current = blocked;
			await hint();
		}
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain('Reload the page');
	});
});

describe('SoundCloud login persistence', () => {
	const cookie = (value: string, domain = '.soundcloud.com'): Cookie => ({
		name: 'oauth_token',
		value,
		domain,
		path: '/',
		expires: -1,
		size: value.length,
		secure: true,
		session: true,
	});

	/** Waits at a sign-in page that shows each of `texts` in turn. */
	function finishLogin(cookies: Cookie[], texts: string[], interactive = true) {
		let checks = 0;
		const page = {
			isClosed: () => false,
			url: () => 'https://secure.soundcloud.com/authorize',
			bringToFront: async () => {},
			frames: () => [],
			// The block check reads the text alone, the sign-in check the state.
			evaluate: async (read: () => unknown) => {
				const text = texts[Math.min(checks, texts.length - 1)] ?? '';
				if (!String(read).includes('hasApproval')) return text;
				checks++;
				return { text, hasApproval: text === 'Allow' };
			},
			browserContext: () => ({ cookies: async () => cookies }),
		} as unknown as Page;
		return waitForSoundcloudLogin(page, {
			interactive,
			onProgress: null,
			log: () => {},
		});
	}
	const SIGN_IN = 'Sign in or create an account';

	test('saves a refreshed login without exporting other sites cookies', async () => {
		const refreshed = cookie('refreshed');
		expect(
			await finishLogin(
				[refreshed, cookie('private', 'other.example')],
				[SIGN_IN, SIGN_IN, 'Allow'],
			),
		).toBe(true);
		expect(save).toHaveBeenCalledTimes(1);
		expect(save).toHaveBeenCalledWith([refreshed]);
	});

	test('sign-in text that only flashes up is not a missing login', async () => {
		expect(await finishLogin([], [SIGN_IN, 'Allow'], false)).toBe(false);
		await expect(finishLogin([], [SIGN_IN], false)).rejects.toThrow(
			'not logged in',
		);
	});

	test('does not overwrite saved credentials with an empty session', async () => {
		await finishLogin([], [SIGN_IN, SIGN_IN, 'Allow']);
		expect(save).not.toHaveBeenCalled();
	});

	test('keeps waiting while SoundCloud shows its block page', async () => {
		let blocked = 3;
		const page = {
			isClosed: () => false,
			url: () => 'https://secure.soundcloud.com/authorize',
			bringToFront: async () => {},
			frames: () => [],
			evaluate: async (read: () => unknown) => {
				if (String(read).includes('hasApproval')) {
					return blocked === 3
						? { text: SIGN_IN, hasApproval: false }
						: { text: 'Allow', hasApproval: true };
				}
				return blocked-- > 0 ? 'You have been blocked.' : 'Allow';
			},
			browserContext: () => ({ cookies: async () => [cookie('new')] }),
		} as unknown as Page;
		const logs: string[] = [];
		expect(
			await waitForSoundcloudLogin(page, {
				interactive: true,
				onProgress: null,
				log: (line) => logs.push(line),
			}),
		).toBe(true);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain('Reload the page');
		expect(save).toHaveBeenCalledTimes(1);
	});
});

describe('Firefox sign-in', () => {
	const firefoxCookies: CookieData[] = [
		{ name: 'oauth_refresh_token', value: 'r', domain: 'soundcloud.com' },
		{ name: 'oauth_token', value: 'a', domain: 'soundcloud.com' },
		{
			name: '_soundcloud_session',
			value: 's',
			domain: 'api-auth.soundcloud.com',
		},
		{ name: 'datadome', value: 'd', domain: '.soundcloud.com' },
	];

	/**
	 * A gate browser that signs itself in once it holds a sign-in session,
	 * which replaces that session like SoundCloud does. `sessionChecks`:
	 * SoundCloud's answers on whether the handed-over session is signed in,
	 * given while the sign-in page loads.
	 */
	function gateBrowser(sessionChecks: boolean[] = [true]) {
		let closed = false;
		const set: string[] = [];
		const events: string[] = [];
		const jar = new Map<string, Cookie>();
		const put = (cookie: CookieData) =>
			jar.set(cookie.name, { ...cookie } as Cookie);
		const context = {
			cookies: async () => [...jar.values()],
			deleteCookie: async () => {},
			setCookie: async (...added: CookieData[]) => {
				set.push(...added.map((cookie) => cookie.name));
				events.push(`set ${added.map((cookie) => cookie.name).join(',')}`);
				for (const cookie of added) put(cookie);
			},
		};
		const onResponse: ((response: unknown) => void)[] = [];
		const page = {
			on: (_event: string, handler: (response: unknown) => void) => {
				onResponse.push(handler);
			},
			setViewport: async () => {},
			goto: async (url: string) => {
				// A slow library page must not cost a finished sign-in.
				if (!url.endsWith('/signin')) throw new Error('Navigation timeout');
				const handed = jar.get('_soundcloud_session');
				if (handed) {
					put({ name: 'oauth_token', value: 'gate', domain: 'soundcloud.com' });
					put({ ...handed, value: 'rotated' });
				}
				for (const session of sessionChecks) {
					for (const handler of onResponse) {
						handler({
							url: () =>
								'https://api-auth.soundcloud.com/oauth/session?client_id=c',
							request: () => ({ method: () => 'GET' }),
							json: async () => ({ session }),
						});
					}
				}
				return null;
			},
			waitForSelector: async () => {
				throw new Error('no captcha');
			},
			evaluate: async () => '',
			url: () => 'https://soundcloud.com/you/library',
			frames: () => [],
			isClosed: () => closed,
			browser: () => ({ connected: true }),
			close: async () => {
				closed = true;
				events.push('close page');
			},
		};
		const browser = {
			defaultBrowserContext: () => context,
			newPage: async () => page,
		} as unknown as Browser;
		return { browser, set, events, page };
	}

	test('the sign-in happens in Firefox and hands over only the session', async () => {
		const { browser, set } = gateBrowser();
		const logs: string[] = [];
		await signInToSoundcloud(browser, {
			firefox: () => '/usr/bin/firefox',
			firefoxSignIn: async () => firefoxCookies,
			log: (line) => logs.push(line),
		});
		// Handed over, then put back after the browser's own sign-in replaced it.
		expect(set).toEqual(['_soundcloud_session', '_soundcloud_session']);
		expect(logs.join('\n')).toContain('with that session');
		expect(save).toHaveBeenCalled();
	});

	test('saves the authorize session from the sign-in', async () => {
		const { browser, events } = gateBrowser();
		save.mockImplementation(async () => {
			events.push('save');
		});
		await signInToSoundcloud(browser, {
			signInCookies: [
				{
					name: '_soundcloud_session',
					value: 's',
					domain: '.api-auth.soundcloud.com',
				},
				{ name: 'connect_session', value: 'c', domain: '.soundcloud.com' },
			],
			log: () => {},
		});
		expect(events.slice(0, 4)).toEqual([
			'set _soundcloud_session,connect_session',
			'close page',
			'set _soundcloud_session',
			'save',
		]);
		const saved = save.mock.calls[0]?.[0] ?? [];
		expect(saved.find((c) => c.name === '_soundcloud_session')?.value).toBe(
			's',
		);
		expect(saved.find((c) => c.name === 'oauth_token')?.value).toBe('gate');
	});

	test('a sign-in in the window keeps its own authorize session', async () => {
		// SoundCloud turned the handed-over session down; whatever it says after
		// the person signed in in the window is about that sign-in.
		const { browser, events } = gateBrowser([false, true]);
		save.mockImplementation(async () => {
			events.push('save');
		});
		await signInToSoundcloud(browser, {
			signInCookies: [firefoxCookies[2] as CookieData],
			log: () => {},
		});
		expect(events.slice(0, 2)).toEqual(['set _soundcloud_session', 'save']);
		const saved = save.mock.calls[0]?.[0] ?? [];
		expect(saved.find((c) => c.name === '_soundcloud_session')?.value).toBe(
			'rotated',
		);
	});

	test('a failed Firefox sign-in leaves the browser window to sign in', async () => {
		const { browser, set } = gateBrowser();
		const logs: string[] = [];
		await expect(
			signInToSoundcloud(browser, {
				firefox: () => '/usr/bin/firefox',
				firefoxSignIn: async () => {
					throw new Error(
						'Firefox closed before the SoundCloud sign-in finished.',
					);
				},
				log: (line) => logs.push(line),
				timeoutMs: 0,
			}),
		).rejects.toThrow('Timed out waiting for the SoundCloud sign-in.');
		expect(set).toEqual([]);
		expect(logs.join('\n')).toContain('Sign in in the browser window instead');
	});

	test('stops when the sign-in tab is closed', async () => {
		const { browser, page } = gateBrowser();
		const signIn = signInToSoundcloud(browser, {
			firefox: () => null,
			log: () => {},
		});
		await page.close();
		await expect(signIn).rejects.toThrow('browser window closed');
	});

	test('a gate that meets the sign-in page continues with the Firefox session', async () => {
		const set: string[] = [];
		let signedIn = false;
		let reloaded = false;
		const page = {
			isClosed: () => false,
			url: () => 'https://secure.soundcloud.com/authorize',
			frames: () => [],
			bringToFront: async () => {},
			reload: async () => {
				reloaded = true;
				return null;
			},
			evaluate: async () => ({
				text: signedIn ? 'Allow' : 'Sign in or create an account',
				hasApproval: signedIn,
			}),
			browserContext: () => ({
				cookies: async () => [],
				setCookie: async (...added: CookieData[]) => {
					set.push(...added.map((cookie) => cookie.name));
					signedIn = true;
				},
			}),
		} as unknown as Page;
		expect(
			await waitForSoundcloudLogin(page, {
				interactive: true,
				onProgress: null,
				firefox: () => '/usr/bin/firefox',
				firefoxSignIn: async () => firefoxCookies,
				log: () => {},
			}),
		).toBe(true);
		expect(set).toEqual(['_soundcloud_session']);
		expect(reloaded).toBe(true);
	});
});
