import { Database } from 'bun:sqlite';
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	fetchSoundcloudClientId,
	findFirefox,
	firefoxCommand,
	firefoxProfileRoot,
	installedFirefox,
	readFirefoxCookies,
	removeTemporaryProfile,
	signInWithFirefox,
	soundcloudClientIdFromPage,
} from './firefoxLogin';
import { fetchProxy } from './proxy';

const MOZ_COOKIES = `CREATE TABLE moz_cookies (
	id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL DEFAULT '',
	name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER,
	lastAccessed INTEGER, creationTime INTEGER, isSecure INTEGER,
	isHttpOnly INTEGER, inBrowserElement INTEGER DEFAULT 0,
	sameSite INTEGER DEFAULT 0, schemeMap INTEGER DEFAULT 0)`;

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'sc-gate-firefox-'));
});
afterEach(() => removeTemporaryProfile(dir));

describe('readFirefoxCookies', () => {
	test('reads cookies Firefox still holds in its write-ahead log', async () => {
		// Like a running Firefox: WAL mode, connection open, nothing checkpointed.
		const db = new Database(join(dir, 'cookies.sqlite'));
		try {
			db.run('PRAGMA journal_mode = WAL');
			db.run('PRAGMA wal_autocheckpoint = 0');
			db.run(MOZ_COOKIES);
			const insert = db.prepare(
				`INSERT INTO moz_cookies (originAttributes, name, value, host, path, expiry, isSecure, isHttpOnly, sameSite)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			insert.run(
				'',
				'oauth_token',
				'a',
				'soundcloud.com',
				'/',
				1_900_000_000,
				1,
				0,
				0,
			);
			insert.run(
				'',
				'_soundcloud_session',
				's',
				'api-auth.soundcloud.com',
				'/',
				1_900_000_000_000,
				1,
				1,
				1,
			);
			insert.run(
				'^userContextId=1',
				'container',
				'x',
				'.soundcloud.com',
				'/',
				1,
				0,
				0,
				0,
			);
			insert.finalize();

			expect(await readFirefoxCookies(dir)).toEqual([
				{
					name: 'oauth_token',
					value: 'a',
					domain: 'soundcloud.com',
					path: '/',
					expires: 1_900_000_000,
					secure: true,
					httpOnly: false,
					sameSite: 'None',
				},
				{
					name: '_soundcloud_session',
					value: 's',
					domain: 'api-auth.soundcloud.com',
					path: '/',
					expires: 1_900_000_000,
					secure: true,
					httpOnly: true,
					sameSite: 'Lax',
				},
			]);
		} finally {
			db.close();
		}
	});
});

describe('SoundCloud client id', () => {
	test('comes from the apiClient hydration data', () => {
		expect(
			soundcloudClientIdFromPage(
				'[{"hydratable":"trackingBrowserTabId","data":"2444c1"},{"hydratable":"apiClient","data":{"id":"abc123","isExpiring":false}}]',
			),
		).toBe('abc123');
		expect(soundcloudClientIdFromPage('<html></html>')).toBeNull();
	});

	test('a page without it fails naming the status', async () => {
		await expect(
			fetchSoundcloudClientId(
				async () => new Response('blocked', { status: 403 }),
			),
		).rejects.toThrow('HTTP 403');
	});
});

test('findFirefox uses SC_GATE_DL_FIREFOX, then firefox on the PATH', () => {
	const which = (name: string) =>
		name.startsWith('/') ? name : `/usr/bin/${name}`;
	expect(findFirefox('', which)).toBe('/usr/bin/firefox');
	expect(findFirefox('/opt/librewolf/librewolf', which)).toBe(
		'/opt/librewolf/librewolf',
	);
	expect(findFirefox('off', which)).toBeNull();
	expect(
		findFirefox(
			'',
			() => null,
			() => null,
		),
	).toBeNull();
});

test('installedFirefox finds Firefox in the macOS Applications folders', () => {
	const shared = '/Applications/Firefox.app/Contents/MacOS/firefox';
	const own = `${homedir()}${shared}`;
	expect(installedFirefox('darwin', () => true)).toBe(shared);
	expect(installedFirefox('darwin', (path) => path === own)).toBe(own);
	expect(installedFirefox('darwin', () => false)).toBeNull();
	expect(installedFirefox('linux', () => true)).toBeNull();
});

test('findFirefox falls back to the default install folder', () => {
	const installed = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
	expect(
		findFirefox(
			'',
			() => null,
			() => installed,
		),
	).toBe(installed);
	// A quoted path copied from Explorer still works.
	expect(findFirefox(`"${installed}"`, (name) => name)).toBe(installed);
	expect(
		findFirefox(
			'off',
			() => null,
			() => installed,
		),
	).toBeNull();
});

describe('signInWithFirefox', () => {
	/** A stand-in for Firefox that writes a sign-in cookie into its profile. */
	const FAKE_FIREFOX = `import { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
// The test leaves its settings next to this script or compiled executable.
const self = basename(process.execPath).startsWith('firefox')
	? process.execPath
	: process.argv[1] ?? '';
const { dir, behaviour } = JSON.parse(
	await Bun.file(join(dirname(self), 'fake-firefox.json')).text(),
);
const profile = process.argv[process.argv.indexOf('--profile') + 1];
writeFileSync(join(dir, 'pid'), String(process.pid));
writeFileSync(join(dir, 'profile'), profile);
if (behaviour === 'quit') process.exit(0);
if (behaviour === 'crash') process.kill(process.pid, 'SIGKILL');
await Bun.sleep(200);
const db = new Database(join(profile, 'cookies.sqlite'));
db.run(${JSON.stringify(MOZ_COOKIES)});
db.run("INSERT INTO moz_cookies (name, value, host, path, expiry, isSecure, isHttpOnly) VALUES ('oauth_refresh_token', 'r', 'soundcloud.com', '/', 1900000000, 1, 0)");
db.close();
setInterval(() => {}, 1000);
`;

	// Windows runs no #! scripts, so there the stand-in is compiled once.
	let compiledDir: string | undefined;
	beforeAll(async () => {
		if (process.platform !== 'win32') return;
		compiledDir = await mkdtemp(join(tmpdir(), 'sc-gate-fake-firefox-'));
		await writeFile(join(compiledDir, 'firefox.ts'), FAKE_FIREFOX);
		const build = Bun.spawnSync([
			process.execPath,
			'build',
			'--compile',
			join(compiledDir, 'firefox.ts'),
			'--outfile',
			join(compiledDir, 'firefox.exe'),
		]);
		if (build.exitCode !== 0) throw new Error(build.stderr.toString());
	}, 60_000);
	afterAll(async () => {
		if (compiledDir) await rm(compiledDir, { recursive: true, force: true });
	});

	async function fakeFirefox(
		behaviour: 'sign in' | 'quit' | 'crash',
	): Promise<string> {
		const home = compiledDir ?? dir;
		await writeFile(
			join(home, 'fake-firefox.json'),
			JSON.stringify({ dir, behaviour }),
		);
		if (compiledDir) return join(compiledDir, 'firefox.exe');
		const path = join(dir, 'firefox');
		await writeFile(path, `#!${process.execPath}\n${FAKE_FIREFOX}`);
		await chmod(path, 0o755);
		return path;
	}

	test('waits for the sign-in, then closes Firefox and deletes the profile', async () => {
		const { result, cookies } = await signInWithFirefox(
			await fakeFirefox('sign in'),
			{
				url: 'https://soundcloud.com/signin',
				what: 'the test sign-in',
				done: (cookies) =>
					cookies.find((cookie) => cookie.name === 'oauth_refresh_token')
						?.value ?? null,
				pollMs: 50,
				focusWindow: () => true,
			},
		);
		expect(result).toBe('r');
		expect(cookies.map((cookie) => cookie.name)).toEqual([
			'oauth_refresh_token',
		]);
		const pid = Number(await readFile(join(dir, 'pid'), 'utf8'));
		expect(() => process.kill(pid, 0)).toThrow();
	});

	test('focuses the Firefox window once it shows up', async () => {
		const focusCalls: number[] = [];
		await signInWithFirefox(await fakeFirefox('sign in'), {
			url: 'https://soundcloud.com/signin',
			what: 'the test sign-in',
			// Finishes only after the second look, however fast the sign-in is.
			done: (cookies) =>
				cookies.length > 0 && focusCalls.length >= 2 ? true : null,
			timeoutMs: 5_000,
			pollMs: 50,
			// The window shows up on the second look.
			focusWindow: (pid) => focusCalls.push(pid) === 2,
		});
		const pid = Number(await readFile(join(dir, 'pid'), 'utf8'));
		expect(focusCalls).toEqual([pid, pid]);
	});

	test("creates a missing profile folder, such as Snap's before its first launch", async () => {
		const profileRoot = join(dir, 'snap', 'firefox', 'common');
		await signInWithFirefox(await fakeFirefox('sign in'), {
			url: 'https://soundcloud.com/signin',
			what: 'the test sign-in',
			done: (cookies) => (cookies.length > 0 ? true : null),
			pollMs: 50,
			profileRoot,
			focusWindow: () => true,
		});
		const profile = await readFile(join(dir, 'profile'), 'utf8');
		expect(profile.startsWith(join(profileRoot, 'sc-gate-dl-firefox-'))).toBe(
			true,
		);
		// The temporary profile is gone again; the folder Snap uses stays.
		expect(existsSync(profile)).toBe(false);
		expect(existsSync(profileRoot)).toBe(true);
	});

	test.each([
		['before', null],
		['during', true],
	])(
		'a cancel %s the sign-in closes Firefox and deletes the profile',
		async (_, result) => {
			const cancel = new AbortController();
			const signIn = signInWithFirefox(await fakeFirefox('sign in'), {
				url: 'https://soundcloud.com/signin',
				what: 'the test sign-in',
				done: (cookies) => {
					if (cookies.length === 0) return null;
					cancel.abort(new Error('Download cancelled'));
					return result;
				},
				pollMs: 50,
				focusWindow: () => true,
				signal: cancel.signal,
			});
			await expect(signIn).rejects.toThrow('Download cancelled');
			const pid = Number(await readFile(join(dir, 'pid'), 'utf8'));
			expect(() => process.kill(pid, 0)).toThrow();
			expect(existsSync(await readFile(join(dir, 'profile'), 'utf8'))).toBe(
				false,
			);
		},
	);

	test('stops when Firefox is closed before the sign-in', async () => {
		await expect(
			signInWithFirefox(await fakeFirefox('quit'), {
				url: 'https://soundcloud.com/signin',
				what: 'the test sign-in',
				done: () => null,
				pollMs: 50,
				focusWindow: () => true,
			}),
		).rejects.toThrow('Firefox closed before the test sign-in finished.');
	});

	test('stops when Firefox crashes before the sign-in', async () => {
		await expect(
			signInWithFirefox(await fakeFirefox('crash'), {
				url: 'https://soundcloud.com/signin',
				what: 'the test sign-in',
				done: () => null,
				timeoutMs: 2_000,
				pollMs: 50,
				focusWindow: () => true,
			}),
		).rejects.toThrow('Firefox closed before the test sign-in finished.');
	});
});

test('the profile goes where Snap Firefox can read it, also before its first launch', () => {
	const snapFolder = join('/home/u', 'snap', 'firefox', 'common');
	// Installed but never run: only the snap launcher exists.
	expect(
		firefoxProfileRoot('/home/u', (path) => path === '/snap/bin/firefox'),
	).toBe(snapFolder);
	expect(firefoxProfileRoot('/home/u', (path) => path === snapFolder)).toBe(
		snapFolder,
	);
	expect(firefoxProfileRoot('/home/u', () => false)).toBe(tmpdir());
});

test('the client id lookup uses an HTTP proxy but not a SOCKS one', () => {
	expect(fetchProxy({ CLOAKBROWSER_PROXY: 'http://proxy:8080' })).toBe(
		'http://proxy:8080',
	);
	expect(
		fetchProxy({ SC_API_PROXY: 'https://a:1', PROXY_URL: 'http://b:2' }),
	).toBe('https://a:1');
	expect(fetchProxy({ CLOAKBROWSER_PROXY: 'socks5://127.0.0.1:1080' })).toBe(
		undefined,
	);
	expect(fetchProxy({})).toBe(undefined);
});

test('on Windows Firefox waits for the browser, not just its launcher', () => {
	expect(
		firefoxCommand('firefox.exe', 'C:\\p', ['https://x'], 'win32'),
	).toEqual([
		'firefox.exe',
		'--new-instance',
		'--no-remote',
		'--wait-for-browser',
		'--profile',
		'C:\\p',
		'https://x',
	]);
	expect(firefoxCommand('firefox', '/p', ['https://x'], 'linux')).toEqual([
		'firefox',
		'--new-instance',
		'--no-remote',
		'--profile',
		'/p',
		'https://x',
	]);
});
