import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, Cookie } from 'puppeteer';
import {
	type CliLoginOptions,
	captureSoundcloudApiLogin,
	captureWithFirefox,
	checkSpotifyCookies,
	clientIdFromUrl,
	type LoginProvider,
	loginToSoundcloud,
	loginToSpotify,
	pickSoundcloudSession,
	pickSpotifyCookies,
	prepareCliLogins,
	runGuidedLogin,
	type SpotifyLoginState,
} from './guidedLogin';
import type { SoundcloudLoginState } from './soundcloud';
import {
	FIREFOX_MISSING_WARNING,
	pickSoundcloudSignInCookies,
} from './soundcloudLogin';

const NOW = 1_800_000_000_000;
const cookie = (name: string, value: string, domain: string) =>
	({ name, value, domain }) as Cookie;

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'sc-gate-login-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe('checkSpotifyCookies', () => {
	const check = async (content?: string) => {
		const file = join(dir, 'spotify-cookies.json');
		if (content !== undefined) await writeFile(file, content);
		return checkSpotifyCookies(file, () => NOW);
	};

	test('needs an sp_dc cookie that has not expired', async () => {
		expect(await check()).toBe('missing');
		expect(await check('not json')).toBe('invalid');
		expect(await check('[{"name":"sp_t","value":"1"}]')).toBe('invalid');
		expect(
			await check(
				JSON.stringify([
					{ name: 'sp_dc', value: '1', expirationDate: NOW / 1000 - 1 },
				]),
			),
		).toBe('expired');
		expect(
			await check(
				JSON.stringify([
					{ name: 'sp_dc', value: '1', expirationDate: NOW / 1000 + 60 },
				]),
			),
		).toBe('present');
		expect(await check('[{"name":"sp_dc","value":"1"}]')).toBe('present');
		expect(await check('[{"name":"sp_dc","value":""}]')).toBe('invalid');
		expect(await check('[{"name":"sp_dc"}]')).toBe('invalid');
	});
});

describe('login capture', () => {
	test('client id comes only from SoundCloud hosts', () => {
		expect(
			clientIdFromUrl('https://api-v2.soundcloud.com/me?client_id=abc'),
		).toBe('abc');
		expect(clientIdFromUrl('https://evil.test/?client_id=abc')).toBeNull();
		expect(clientIdFromUrl('not a url')).toBeNull();
	});

	test('session needs the client id and the refresh cookie', () => {
		const refresh = cookie('oauth_refresh_token', '1%3Aabc', '.soundcloud.com');
		expect(pickSoundcloudSession([refresh], 'cid')).toEqual({
			clientId: 'cid',
			refreshToken: '1:abc',
			accessToken: null,
		});
		expect(
			pickSoundcloudSession(
				[refresh, cookie('oauth_token', '2-access', 'soundcloud.com')],
				'cid',
			)?.accessToken,
		).toBe('2-access');
		expect(pickSoundcloudSession([refresh], null)).toBeNull();
		expect(
			pickSoundcloudSession(
				[cookie('oauth_refresh_token', 'x', 'evil.test')],
				'cid',
			),
		).toBeNull();
	});

	test('the sign-in session leaves the tokens and DataDome behind', () => {
		const names = pickSoundcloudSignInCookies([
			cookie('_soundcloud_session', 's', 'api-auth.soundcloud.com'),
			cookie('connect_session', 'c', '.soundcloud.com'),
			cookie('oauth_token', 'a', 'soundcloud.com'),
			cookie('oauth_refresh_token', 'r', 'soundcloud.com'),
			cookie('datadome', 'd', '.soundcloud.com'),
			cookie('other', 'o', '.example.com'),
		]).map((c) => c.name);
		expect(names).toEqual(['_soundcloud_session', 'connect_session']);
	});

	test('the gate browser opens after the API login and gets its sign-in session', async () => {
		const events: string[] = [];
		const session = { clientId: 'c', refreshToken: 'r', accessToken: null };
		const signInCookie = cookie(
			'_soundcloud_session',
			's',
			'api-auth.soundcloud.com',
		);
		const gate = {} as Browser;

		const result = await loginToSoundcloud(
			async () => {
				events.push('open gate browser');
				return gate;
			},
			async () => {
				events.push('API sign-in');
				return { session, signInCookies: [signInCookie] };
			},
			async (browser, { signInCookies }) => {
				expect(browser).toBe(gate);
				events.push(
					`gate sign-in with ${signInCookies.map((c) => c.name).join(',')}`,
				);
			},
		);

		expect(result).toEqual(session);
		expect(events).toEqual([
			'API sign-in',
			'open gate browser',
			'gate sign-in with _soundcloud_session',
		]);
	});

	test('Spotify needs sp_dc and keeps only Spotify cookies', () => {
		expect(pickSpotifyCookies([cookie('x', '1', '.spotify.com')])).toBeNull();
		expect(
			pickSpotifyCookies([
				cookie('sp_dc', '1', '.spotify.com'),
				cookie('other', '1', '.example.com'),
			]),
		).toHaveLength(1);
		expect(
			pickSpotifyCookies([cookie('sp_dc', '', '.spotify.com')]),
		).toBeNull();
	});

	test('stops waiting for Spotify when the login window closes', async () => {
		let closed = false;
		let calls = 0;
		const page = {
			goto: async () => null,
			isClosed: () => closed,
			browser: () => ({ connected: !closed }),
			close: async () => {},
		};
		const browser = {
			defaultBrowserContext: () => ({
				// The first read looks for an old login; the next ones poll.
				cookies: async () => {
					if (calls++ === 0) return [];
					closed = true;
					throw new Error('Connection closed.');
				},
				deleteCookie: async () => {},
			}),
			newPage: async () => page,
		} as unknown as Browser;
		const started = Date.now();
		await expect(loginToSpotify(browser)).rejects.toThrow(
			'window closed before the Spotify sign-in',
		);
		expect(Date.now() - started).toBeLessThan(5_000);
	});
});

describe('API login browser', () => {
	const captured = {
		session: { clientId: 'c', refreshToken: 'r', accessToken: null },
		signInCookies: [],
	};

	test('uses Firefox when it is installed', async () => {
		const logs: string[] = [];
		let used = '';
		await captureSoundcloudApiLogin({
			firefox: () => '/usr/bin/firefox',
			withFirefox: async (path) => {
				used = path;
				return captured;
			},
			withCloakBrowser: async () => {
				throw new Error('CloakBrowser should not open');
			},
			log: (line) => logs.push(line),
		});
		expect(used).toBe('/usr/bin/firefox');
		expect(logs).toEqual([]);
	});

	test('warns and falls back to CloakBrowser without Firefox', async () => {
		// The test preload turns Firefox off, which also silences the warning.
		const setting = process.env.SC_GATE_DL_FIREFOX;
		process.env.SC_GATE_DL_FIREFOX = '';
		try {
			const logs: string[] = [];
			const result = await captureSoundcloudApiLogin({
				firefox: () => null,
				withFirefox: async () => {
					throw new Error('Firefox should not open');
				},
				withCloakBrowser: async () => captured,
				log: (line) => logs.push(line),
			});
			expect(result).toBe(captured);
			expect(logs).toEqual([FIREFOX_MISSING_WARNING]);
		} finally {
			process.env.SC_GATE_DL_FIREFOX = setting;
		}
	});

	test('the Firefox login keeps the tokens for .env and hands on only the session', async () => {
		const cookies = [
			{ name: 'oauth_refresh_token', value: '1%3Ar', domain: 'soundcloud.com' },
			{ name: 'oauth_token', value: 'a', domain: 'soundcloud.com' },
			{
				name: '_soundcloud_session',
				value: 's',
				domain: 'api-auth.soundcloud.com',
			},
			{ name: 'datadome', value: 'd', domain: '.soundcloud.com' },
		];
		const result = await captureWithFirefox(
			'/usr/bin/firefox',
			async () => cookies,
			async () => 'web-client',
		);
		expect(result.session).toEqual({
			clientId: 'web-client',
			refreshToken: '1:r',
			accessToken: 'a',
		});
		expect(result.signInCookies.map((cookie) => cookie.name)).toEqual([
			'_soundcloud_session',
		]);
	});
});

describe('client id after a Firefox sign-in', () => {
	const firefoxCookies = [
		{ name: 'oauth_refresh_token', value: 'r', domain: 'soundcloud.com' },
		{
			name: '_soundcloud_session',
			value: 's',
			domain: 'api-auth.soundcloud.com',
		},
	];

	test('a failed lookup keeps the sign-in', async () => {
		const logs: string[] = [];
		const result = await captureWithFirefox(
			'/usr/bin/firefox',
			async () => firefoxCookies,
			async () => {
				throw new Error('HTTP 403');
			},
			(line) => logs.push(line),
		);
		expect(result.session).toEqual({
			clientId: null,
			refreshToken: 'r',
			accessToken: null,
		});
		expect(logs.join('\n')).toContain("from the gate browser's sign-in");
	});

	/** A gate browser whose sign-in page requests the SoundCloud API. */
	function gateBrowser(requestUrl: string) {
		const handlers = new Map<string, (target: unknown) => void>();
		const browser = {
			on: (event: string, handler: (target: unknown) => void) => {
				handlers.set(event, handler);
			},
			off: (event: string) => {
				handlers.delete(event);
			},
		} as unknown as Browser;
		const signIn = async () => {
			let onRequest: ((request: { url: () => string }) => void) | undefined;
			const page = {
				on: (_event: string, handler: typeof onRequest) => {
					onRequest = handler;
				},
			};
			handlers.get('targetcreated')?.({ page: async () => page });
			await Bun.sleep(0);
			onRequest?.({ url: () => requestUrl });
		};
		return { browser, signIn, handlers };
	}

	test("the gate browser's requests supply a missing client id", async () => {
		const gate = gateBrowser(
			'https://api-v2.soundcloud.com/me?client_id=gate-client',
		);
		const session = await loginToSoundcloud(
			async () => gate.browser,
			async () => ({
				session: { clientId: null, refreshToken: 'r', accessToken: null },
				signInCookies: [],
			}),
			gate.signIn,
		);
		expect(session.clientId).toBe('gate-client');
		expect(gate.handlers.size).toBe(0);
	});

	test('without any client id the login fails clearly', async () => {
		const gate = gateBrowser('https://soundcloud.com/signin');
		await expect(
			loginToSoundcloud(
				async () => gate.browser,
				async () => ({
					session: { clientId: null, refreshToken: 'r', accessToken: null },
					signInCookies: [],
				}),
				gate.signIn,
			),
		).rejects.toThrow('Could not read the SoundCloud client id');
	});
});

describe('runGuidedLogin', () => {
	const browser = { close: async () => {} } as unknown as Browser;

	test('writes the new seed to .env and blanks an old access token', async () => {
		const envPath = join(dir, '.env');
		await writeFile(
			envPath,
			'# keep\nSC_COMMENT=hi\nSC_CLIENT_ID=old\nSC_REFRESH_TOKEN=old\nSC_OAUTH_TOKEN=old-account\n',
		);
		const env: Record<string, string> = { SC_OAUTH_TOKEN: 'old-account' };
		const logs: string[] = [];

		const done = await runGuidedLogin(['soundcloud'], {
			openBrowser: async () => browser,
			soundcloud: async () => ({
				clientId: 'new-client',
				refreshToken: 'secret-refresh',
				accessToken: null,
			}),
			envPath,
			env,
			log: (line) => logs.push(line),
		});

		expect(done).toEqual(['soundcloud']);
		expect(await readFile(envPath, 'utf8')).toBe(
			'# keep\nSC_COMMENT=hi\nSC_CLIENT_ID=new-client\nSC_REFRESH_TOKEN=secret-refresh\nSC_OAUTH_TOKEN=\n',
		);
		expect(env).toEqual({
			SC_CLIENT_ID: 'new-client',
			SC_REFRESH_TOKEN: 'secret-refresh',
			SC_OAUTH_TOKEN: '',
		});
		expect(logs.join('\n')).toContain('Restart a running sc-gate-dl server');
		expect(logs.join('\n')).not.toContain('secret');
	});

	test('one provider failing does not stop the other', async () => {
		const envPath = join(dir, '.env');
		const logs: string[] = [];
		let spotifyRan = false;
		let closed = false;

		const done = await runGuidedLogin(['soundcloud', 'spotify'], {
			openBrowser: async () =>
				({
					close: async () => {
						closed = true;
					},
				}) as unknown as Browser,
			soundcloud: async () => {
				throw new Error('SoundCloud blocked this browser or network.');
			},
			spotify: async () => {
				spotifyRan = true;
			},
			envPath,
			env: {},
			log: (line) => logs.push(line),
		});

		expect(done).toEqual(['spotify']);
		expect(spotifyRan).toBe(true);
		expect(closed).toBe(true);
		expect(logs[0]).toContain('SoundCloud login failed: SoundCloud blocked');
		expect(await Bun.file(envPath).exists()).toBe(false);
	});

	test('opens the gate browser only when a login asks for it', async () => {
		const events: string[] = [];
		const done = await runGuidedLogin(['soundcloud'], {
			openBrowser: async () => {
				events.push('open gate browser');
				return {
					close: async () => {
						events.push('close gate browser');
					},
				} as unknown as Browser;
			},
			soundcloud: async (gateBrowser) => {
				events.push('API sign-in');
				await gateBrowser();
				await gateBrowser();
				return { clientId: 'c', refreshToken: 'r', accessToken: null };
			},
			envPath: join(dir, '.env'),
			env: {},
			log: () => {},
		});
		expect(done).toEqual(['soundcloud']);
		expect(events).toEqual([
			'API sign-in',
			'open gate browser',
			'close gate browser',
		]);

		let opened = false;
		await runGuidedLogin(['soundcloud'], {
			openBrowser: async () => {
				opened = true;
				return browser;
			},
			soundcloud: async () => {
				throw new Error('SoundCloud blocked this browser or network.');
			},
			envPath: join(dir, '.env'),
			env: {},
			log: () => {},
		});
		expect(opened).toBe(false);
	});
});

describe('prepareCliLogins', () => {
	function run(
		options: Partial<CliLoginOptions> & {
			soundcloud?: SoundcloudLoginState;
			spotify?: SpotifyLoginState;
			answers?: boolean[];
		},
	) {
		const logs: string[] = [];
		const questions: string[] = [];
		const logins: LoginProvider[][] = [];
		const answers = [...(options.answers ?? [])];
		return prepareCliLogins({
			force: false,
			interactive: true,
			checkSoundcloud: async () => options.soundcloud ?? 'valid',
			checkSpotify: async () => options.spotify ?? 'present',
			login: async (providers) => {
				logins.push(providers);
			},
			confirm: async (message, defaultValue) => {
				questions.push(message);
				return answers.shift() ?? defaultValue;
			},
			log: (line) => logs.push(line),
			...options,
		}).then((soundcloud) => ({ logs, questions, logins, soundcloud }));
	}

	test('prints one status line and asks nothing when all is fine', async () => {
		const result = await run({});
		expect(result.logs).toEqual([
			'SoundCloud login: valid | Spotify login: present',
		]);
		expect(result.questions).toEqual([]);
		expect(result.logins).toEqual([]);
	});

	test('showStatus replaces the status line', async () => {
		const states: unknown[] = [];
		const result = await run({
			spotify: 'missing',
			showStatus: (state) => states.push(state),
		});
		expect(states).toEqual([{ soundcloud: 'valid', spotify: 'missing' }]);
		expect(result.logs).toEqual([
			'Spotify gates need a Spotify login. Run `bun start --login` to log in.',
		]);
	});

	test('a missing Spotify login only warns', async () => {
		const result = await run({ spotify: 'missing' });
		expect(result.logs).toEqual([
			'SoundCloud login: valid | Spotify login: missing',
			'Spotify gates need a Spotify login. Run `bun start --login` to log in.',
		]);
		expect(result.questions).toEqual([]);
		expect(result.logins).toEqual([]);
	});

	test('offers a SoundCloud login, yes by default, and checks again', async () => {
		const result = await run({ soundcloud: 'invalid' });
		expect(result.questions).toEqual([
			'Log in to SoundCloud now in a browser window?',
		]);
		expect(result.logins).toEqual([['soundcloud']]);
		expect(result.logs).toHaveLength(2);
	});

	test('a declined offer continues without a login', async () => {
		const result = await run({ soundcloud: 'missing', answers: [false] });
		expect(result.logins).toEqual([]);
	});

	test('an unverifiable SoundCloud login is not treated as broken', async () => {
		const result = await run({ soundcloud: 'unverifiable' });
		expect(result.questions).toEqual([]);
		expect(result.logins).toEqual([]);
	});

	test('without a terminal it prints the hint and continues', async () => {
		const result = await run({ soundcloud: 'missing', interactive: false });
		expect(result.logs).toContain(
			'SoundCloud login is missing. Run `bun start --login` to log in.',
		);
		expect(result.logins).toEqual([]);
	});

	test('--login asks before replacing a working login', async () => {
		const kept = await run({ force: true });
		expect(kept.questions).toEqual([
			'SoundCloud login: valid. Log in again anyway?',
			'Spotify login: present. Log in again anyway?',
		]);
		expect(kept.logins).toEqual([]);

		const redone = await run({ force: true, answers: [false, true] });
		expect(redone.logins).toEqual([['spotify']]);
	});

	test('--login logs in to broken providers without asking', async () => {
		const result = await run({
			force: true,
			soundcloud: 'missing',
			spotify: 'expired',
		});
		expect(result.questions).toEqual([]);
		expect(result.logins).toEqual([['soundcloud', 'spotify']]);
	});

	test('--login without a terminal opens no sign-in and says why', async () => {
		const result = await run({
			force: true,
			interactive: false,
			soundcloud: 'valid',
			spotify: 'missing',
		});
		expect(result.logins).toEqual([]);
		expect(result.questions).toEqual([]);
		expect(result.logs).toContain(
			'Spotify login is missing, and signing in needs someone at the screen. Run bun start --login in a terminal.',
		);
	});

	test('returns the SoundCloud login state after the login', async () => {
		const states: SoundcloudLoginState[] = ['missing', 'valid'];
		const saved = await run({
			force: true,
			checkSoundcloud: async () => states.shift() ?? 'valid',
		});
		expect(saved.soundcloud).toBe('valid');

		const failed = await run({ force: true, soundcloud: 'missing' });
		expect(failed.logins).toEqual([['soundcloud']]);
		expect(failed.soundcloud).toBe('missing');
	});
});
