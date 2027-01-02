import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CookieData } from 'puppeteer-core';
import { processTree } from './atspi';
import { browserProxy, fetchProxy } from './proxy';
import { errorMessage, timeout } from './utils';
import { X11Input } from './x11Input';

/**
 * A sign-in in the user's own Firefox, with no automation attached, looks to
 * SoundCloud's bot protection like any other visitor. The cookies are read
 * from the profile on disk; Firefox stores them unencrypted.
 */

/** `SC_GATE_DL_FIREFOX=off` keeps every sign-in in CloakBrowser. */
export function firefoxDisabled(
	setting: string | undefined = process.env.SC_GATE_DL_FIREFOX,
): boolean {
	return setting?.trim().toLowerCase() === 'off';
}

/** Where Firefox is on Windows and macOS, which do not add it to the PATH. */
export function installedFirefox(
	platform: NodeJS.Platform = process.platform,
	exists: (path: string) => boolean = existsSync,
): string | null {
	let paths: string[] = [];
	if (platform === 'win32') {
		const {
			ProgramFiles,
			'ProgramFiles(x86)': x86,
			LOCALAPPDATA,
		} = process.env;
		paths = [ProgramFiles, x86, LOCALAPPDATA]
			.filter((dir) => dir?.trim())
			.map((dir) => join(dir as string, 'Mozilla Firefox', 'firefox.exe'));
	} else if (platform === 'darwin') {
		paths = ['', homedir()].map(
			(dir) => `${dir}/Applications/Firefox.app/Contents/MacOS/firefox`,
		);
	}
	return paths.find(exists) ?? null;
}

/**
 * The Firefox to sign in with: `SC_GATE_DL_FIREFOX` (a path or command, such
 * as a Firefox fork), `firefox` on the PATH, or on Windows and macOS the
 * default install folder.
 */
export function findFirefox(
	setting: string | undefined = process.env.SC_GATE_DL_FIREFOX,
	which: (name: string) => string | null = Bun.which,
	installed: () => string | null = installedFirefox,
): string | null {
	if (firefoxDisabled(setting)) return null;
	const configured = setting?.trim().replace(/^"(.*)"$/, '$1');
	if (configured) return which(configured);
	return which('firefox') ?? installed();
}

/**
 * Deletes a temporary browser profile. On Windows, the browser's child processes can hold
 * its files for a moment after it closes; a leftover folder in the temp
 * directory must not fail a sign-in that already finished.
 */
export async function removeTemporaryProfile(profile: string): Promise<void> {
	// Bun does not retry for `maxRetries`, so wait for the files here.
	for (let attempt = 1; ; attempt++) {
		try {
			await rm(profile, { recursive: true, force: true });
			return;
		} catch (error) {
			if (attempt < 20) {
				await timeout(500);
				continue;
			}
			console.warn(
				`Could not delete the temporary browser profile ${profile}: ${errorMessage(error)}`,
			);
			return;
		}
	}
}

// Skip the first-run pages and notification bars of the fresh profile;
// nothing here changes what a site can see.
const PROFILE_PREFS = [
	'user_pref("browser.shell.checkDefaultBrowser", false);',
	'user_pref("browser.aboutwelcome.enabled", false);',
	'user_pref("datareporting.policy.firstRunURL", "");',
	'user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);',
	'user_pref("media.webspeech.synth.dont_notify_on_error", true);',
	'user_pref("browser.startup.homepage_override.mstone", "ignore");',
	'user_pref("browser.tabs.warnOnClose", false);',
	// No first-run requests to Windows to pin Firefox to the taskbar.
	'user_pref("browser.bypassAutoTriggerActions", true);',
].join('\n');

const pref = (name: string, value: string | number | boolean) =>
	`user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});`;

/**
 * Firefox settings for the gate browser's proxy (`CLOAKBROWSER_PROXY` or
 * `PROXY_URL`): none without one, null when Firefox cannot use it. Its
 * settings have no place for a proxy login.
 */
export function firefoxProxyPrefs(
	proxy: string | undefined = browserProxy(),
): string[] | null {
	if (!proxy) return [];
	let url: URL;
	try {
		url = new URL(proxy);
	} catch {
		return null;
	}
	if (url.username || url.password || !url.hostname || !url.port) return null;
	const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
	const port = Number(url.port);
	const socks = /^socks(4|5)h?:$/.exec(url.protocol);
	if (socks) {
		return [
			pref('network.proxy.type', 1),
			pref('network.proxy.socks', host),
			pref('network.proxy.socks_port', port),
			pref('network.proxy.socks_version', Number(socks[1])),
			pref('network.proxy.socks_remote_dns', true),
		];
	}
	if (url.protocol === 'http:') {
		return [
			pref('network.proxy.type', 1),
			pref('network.proxy.http', host),
			pref('network.proxy.http_port', port),
			pref('network.proxy.ssl', host),
			pref('network.proxy.ssl_port', port),
		];
	}
	return null;
}

/** A fresh, empty Firefox profile; the caller deletes it. */
export async function createFirefoxProfile(
	profileRoot: string = firefoxProfileRoot(),
	extraPrefs: string[] = [],
): Promise<string> {
	await mkdir(profileRoot, { recursive: true });
	const profile = await mkdtemp(join(profileRoot, 'sc-gate-dl-firefox-'));
	await writeFile(
		join(profile, 'user.js'),
		`${[PROFILE_PREFS, ...extraPrefs].join('\n')}\n`,
	);
	return profile;
}

function hasCookieTable(profileDir: string): boolean {
	const path = join(profileDir, 'cookies.sqlite');
	if (!existsSync(path)) return false;
	const db = new Database(path);
	try {
		return !!db
			.query("SELECT 1 FROM sqlite_master WHERE name = 'moz_cookies'")
			.get();
	} finally {
		db.close();
	}
}

/**
 * Puts cookies into a profile Firefox is not running on. A short headless
 * start first creates the cookie database, so its layout is the one this
 * Firefox version expects.
 */
export async function writeFirefoxCookies(
	firefox: string,
	profileDir: string,
	cookies: CookieData[],
): Promise<void> {
	for (let attempt = 0; !hasCookieTable(profileDir); attempt++) {
		if (attempt === 3) {
			throw new Error('Firefox did not create its cookie database.');
		}
		const warmup = Bun.spawn(
			firefoxCommand(firefox, profileDir, ['--headless', 'about:blank']),
			{ stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
		);
		const deadline = Date.now() + 30_000;
		while (
			!existsSync(join(profileDir, 'cookies.sqlite')) &&
			!hasExited(warmup) &&
			Date.now() < deadline
		) {
			await timeout(250);
		}
		// Give Firefox a moment to create the tables in the new file.
		await timeout(2_000);
		await stopFirefox(warmup);
	}
	const db = new Database(join(profileDir, 'cookies.sqlite'));
	try {
		const now = Date.now() * 1_000;
		const insert = db.prepare(
			`INSERT OR REPLACE INTO moz_cookies
			 (originAttributes, name, value, host, path, expiry, lastAccessed, creationTime, isSecure, isHttpOnly, sameSite, schemeMap)
			 VALUES ('', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		try {
			db.transaction(() => {
				for (const cookie of cookies) {
					// Session cookies get a day, enough for one run.
					const expires =
						cookie.expires && cookie.expires > 0
							? cookie.expires * 1_000
							: Date.now() + 24 * 60 * 60_000;
					insert.run(
						cookie.name,
						cookie.value,
						cookie.domain ?? '',
						cookie.path ?? '/',
						Math.round(expires),
						now,
						now,
						cookie.secure ? 1 : 0,
						cookie.httpOnly ? 1 : 0,
						cookie.sameSite === 'Strict'
							? 2
							: cookie.sameSite === 'Lax'
								? 1
								: 0,
						// Set over HTTPS.
						2,
					);
				}
			})();
		} finally {
			// A statement left open keeps the file locked on Windows.
			insert.finalize();
		}
	} finally {
		db.close();
	}
}

interface MozCookieRow {
	host: string;
	name: string;
	value: string;
	path: string;
	expiry: number;
	isSecure: number;
	isHttpOnly: number;
	sameSite: number;
}

/** Reads a profile's cookies, also while Firefox has the database open. */
export async function readFirefoxCookies(
	profileDir: string,
): Promise<CookieData[]> {
	// Firefox locks cookies.sqlite while it runs; a copy with its write-ahead
	// log holds the current cookies.
	const copy = await mkdtemp(join(tmpdir(), 'sc-gate-dl-cookies-'));
	try {
		await copyFile(
			join(profileDir, 'cookies.sqlite'),
			join(copy, 'cookies.sqlite'),
		);
		await copyFile(
			join(profileDir, 'cookies.sqlite-wal'),
			join(copy, 'cookies.sqlite-wal'),
		).catch(() => {});
		const db = new Database(join(copy, 'cookies.sqlite'));
		try {
			const rows = db
				.query<MozCookieRow, []>(
					`SELECT host, name, value, path, expiry, isSecure, isHttpOnly, sameSite
					 FROM moz_cookies WHERE originAttributes = ''`,
				)
				.all();
			return rows.map(toCookieData);
		} finally {
			db.close();
		}
	} finally {
		await rm(copy, { recursive: true, force: true });
	}
}

function toCookieData(row: MozCookieRow): CookieData {
	const secure = row.isSecure === 1;
	// Older Firefox stores the expiry in seconds, newer in milliseconds.
	const expires = row.expiry > 1e11 ? row.expiry / 1000 : row.expiry;
	const sameSite =
		row.sameSite === 1
			? 'Lax'
			: row.sameSite === 2
				? 'Strict'
				: row.sameSite === 0 && secure
					? 'None'
					: undefined;
	return {
		name: row.name,
		value: row.value,
		domain: row.host,
		path: row.path,
		expires,
		secure,
		httpOnly: row.isHttpOnly === 1,
		...(sameSite ? { sameSite } : {}),
	};
}

/** The web app's client id, from the hydration data soundcloud.com ships. */
export function soundcloudClientIdFromPage(html: string): string | null {
	return (
		html.match(/"hydratable":"apiClient","data":\{"id":"(\w+)"/)?.[1] ?? null
	);
}

export async function fetchSoundcloudClientId(
	fetchPage: (url: string) => Promise<Response> = (url) =>
		fetch(url, {
			signal: AbortSignal.timeout(30_000),
			proxy: fetchProxy(),
		}),
): Promise<string> {
	const response = await fetchPage('https://soundcloud.com/');
	const clientId = response.ok
		? soundcloudClientIdFromPage(await response.text())
		: null;
	if (!clientId) {
		throw new Error(
			`soundcloud.com did not name one (HTTP ${response.status}).`,
		);
	}
	return clientId;
}

/**
 * Ubuntu's Snap Firefox cannot read the host's /tmp; its own folder in the
 * home directory works for it and for any other Firefox.
 */
export function firefoxProfileRoot(
	home: string = homedir(),
	exists: (path: string) => boolean = existsSync,
): string {
	const snapFolder = join(home, 'snap', 'firefox', 'common');
	// Snap creates its folder on the first launch, so check for the snap too.
	return exists('/snap/bin/firefox') || exists(snapFolder)
		? snapFolder
		: tmpdir();
}

export interface FirefoxSignInOptions<T> {
	url: string;
	/** What the wait is for, used in errors. */
	what: string;
	/** Returns a value once the cookies show the sign-in finished. */
	done: (cookies: CookieData[]) => T | null;
	timeoutMs?: number;
	pollMs?: number;
	/** Where the temporary profile goes; see `firefoxProfileRoot`. */
	profileRoot?: string;
	/** Defaults to `focusFirefoxWindow`. */
	focusWindow?: (pid: number) => boolean;
	signal?: AbortSignal;
}

/** How long a new Firefox gets to show its window before focusing stops. */
const FOCUS_WINDOW_MS = 30_000;

/**
 * Gives the window of Firefox `pid` the keyboard; false while it has none.
 * The remote browser's X display has no window manager, so clicking a window
 * does not focus it, and typing would reach the gate browser behind Firefox.
 */
function focusFirefoxWindow(pid: number): boolean {
	const input = X11Input.open();
	// No X display, so nothing to focus.
	if (!input) return true;
	try {
		return input.focusWindow(processTree(pid));
	} finally {
		input.close();
	}
}

/**
 * Opens `url` in a new Firefox with a throwaway profile, waits until `done`
 * accepts its cookies, closes Firefox and deletes the profile. Returns the
 * accepted value and every cookie the profile had at the end.
 */
export async function signInWithFirefox<T>(
	firefox: string,
	{
		url,
		what,
		done,
		timeoutMs = 10 * 60_000,
		pollMs = 1_000,
		profileRoot = firefoxProfileRoot(),
		focusWindow = focusFirefoxWindow,
		signal,
	}: FirefoxSignInOptions<T>,
): Promise<{ result: T; cookies: CookieData[] }> {
	const proxyPrefs = firefoxProxyPrefs();
	if (!proxyPrefs) {
		console.warn(
			'Firefox cannot use the configured proxy, so it connects without it.',
		);
	}
	const profile = await createFirefoxProfile(profileRoot, proxyPrefs ?? []);
	let firefoxProcess: ReturnType<typeof Bun.spawn> | null = null;
	try {
		firefoxProcess = Bun.spawn(firefoxCommand(firefox, profile, [url]), {
			stdin: 'ignore',
			stdout: 'ignore',
			stderr: 'ignore',
		});
		const deadline = Date.now() + timeoutMs;
		const focusUntil = Date.now() + FOCUS_WINDOW_MS;
		let focused = false;
		let readError: unknown;
		for (;;) {
			signal?.throwIfAborted();
			const exited = hasExited(firefoxProcess);
			if (!focused && !exited && Date.now() < focusUntil) {
				try {
					focused = focusWindow(firefoxProcess.pid);
				} catch {
					focused = true;
				}
			}
			readError = undefined;
			const cookies = await readFirefoxCookies(profile).catch((error) => {
				// Normal at first, until Firefox has created its database.
				readError = error;
				return [];
			});
			const result = done(cookies);
			if (result !== null) {
				await stopFirefox(firefoxProcess);
				const finalCookies = await readFirefoxCookies(profile).catch(
					() => cookies,
				);
				signal?.throwIfAborted();
				return { result, cookies: finalCookies };
			}
			if (exited) {
				throw new Error(`Firefox closed before ${what} finished.`);
			}
			if (Date.now() > deadline) {
				throw new Error(
					`Timed out waiting for ${what}.${readError ? ` Firefox's cookies could not be read: ${readError}` : ''}`,
				);
			}
			await timeout(pollMs);
		}
	} finally {
		if (firefoxProcess) await stopFirefox(firefoxProcess);
		await removeTemporaryProfile(profile);
	}
}

/**
 * Starts Firefox on its own profile. On Windows firefox.exe is a launcher
 * that starts the browser and exits at once; `--wait-for-browser` keeps it
 * running until the browser closes, so its exit still means Firefox closed.
 */
export function firefoxCommand(
	firefox: string,
	profile: string,
	args: string[],
	platform: NodeJS.Platform = process.platform,
): string[] {
	return [
		firefox,
		'--new-instance',
		'--no-remote',
		...(platform === 'win32' ? ['--wait-for-browser'] : []),
		'--profile',
		profile,
		...args,
	];
}

/** A process killed by a signal, such as a crash, has no exit code. */
export function hasExited(process: ReturnType<typeof Bun.spawn>): boolean {
	return process.exitCode !== null || process.signalCode !== null;
}

export async function stopFirefox(
	firefoxProcess: ReturnType<typeof Bun.spawn>,
	platform: NodeJS.Platform = process.platform,
): Promise<void> {
	if (hasExited(firefoxProcess)) return;
	if (platform === 'win32') {
		// Killing only the launcher would leave the browser it started running.
		Bun.spawnSync(
			['taskkill', '/PID', String(firefoxProcess.pid), '/T', '/F'],
			{ stdout: 'ignore', stderr: 'ignore' },
		);
	} else {
		firefoxProcess.kill('SIGTERM');
	}
	const stopped = await Promise.race([
		firefoxProcess.exited.then(() => true),
		timeout(10_000).then(() => false),
	]);
	if (!stopped) {
		firefoxProcess.kill('SIGKILL');
		await firefoxProcess.exited;
	}
}
