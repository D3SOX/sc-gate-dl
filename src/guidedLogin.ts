import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, Cookie, CookieData, Page, Target } from 'puppeteer-core';
import { launchAppBrowser } from './browserLaunch';
import { setEnvValues } from './envFile';
import {
	fetchSoundcloudClientId,
	findFirefox,
	firefoxDisabled,
	removeTemporaryProfile,
} from './firefoxLogin';
import { hasSoundcloudLogin, SoundcloudClient } from './soundcloud';
import {
	type CookieLike,
	FIREFOX_MISSING_WARNING,
	hasSoundcloudRefreshToken,
	isSoundcloudCookie,
	isSoundcloudHost,
	pickSoundcloudSignInCookies,
	signInToSoundcloud,
	signInToSoundcloudInFirefox,
	soundcloudBlockHint,
	waitFor,
} from './soundcloudLogin';
import { SPOTIFY_COOKIES_FILE } from './spotifyAuth';
import type {
	LoginProvider,
	SoundcloudLoginState,
	SpotifyLoginState,
} from './types';
import {
	errorMessage,
	safeDecodeURIComponent,
	writeBrowserCookies,
} from './utils';

const LABELS: Record<LoginProvider, string> = {
	soundcloud: 'SoundCloud',
	feed: 'Feed',
	spotify: 'Spotify',
};
const LOGIN_HINT = 'Run `bun start --login` to log in.';
const isSpotifyCookie = (cookie: Cookie) =>
	/(^|\.)spotify\.com$/i.test(cookie.domain.replace(/^\./, ''));

export async function checkSoundcloudLogin(): Promise<SoundcloudLoginState> {
	return hasSoundcloudLogin() ? new SoundcloudClient().checkLogin() : 'missing';
}

/**
 * Offline check of the saved Spotify login: the file must hold an `sp_dc`
 * cookie that has not passed its expiry. A login Spotify revoked on its side
 * still shows as present.
 */
export async function checkSpotifyCookies(
	path = SPOTIFY_COOKIES_FILE,
	now: () => number = Date.now,
): Promise<SpotifyLoginState> {
	let text: string;
	try {
		text = await readFile(path, 'utf8');
	} catch {
		return 'missing';
	}
	try {
		const cookies = JSON.parse(text) as unknown;
		if (!Array.isArray(cookies)) return 'invalid';
		const login = (
			cookies as { name?: unknown; value?: unknown; expirationDate?: unknown }[]
		).find(
			(cookie) =>
				cookie?.name === 'sp_dc' &&
				typeof cookie.value === 'string' &&
				cookie.value !== '',
		);
		if (!login) return 'invalid';
		return typeof login.expirationDate === 'number' &&
			login.expirationDate * 1000 <= now()
			? 'expired'
			: 'present';
	} catch {
		return 'invalid';
	}
}

/** What a SoundCloud web login yields for `.env`. */
export interface SoundcloudSession {
	clientId: string;
	refreshToken: string;
	accessToken: string | null;
}

/** The web client id only shows up in SoundCloud's request URLs. */
export function clientIdFromUrl(url: string): string | null {
	return isSoundcloudHost(url)
		? new URL(url).searchParams.get('client_id') || null
		: null;
}

function pickSoundcloudTokens(
	cookies: CookieLike[],
): Omit<SoundcloudSession, 'clientId'> | null {
	const own = cookies.filter(isSoundcloudCookie);
	const value = (name: string) =>
		own.find((cookie) => cookie.name === name && cookie.value)?.value;
	const refreshToken = value('oauth_refresh_token');
	const accessToken = value('oauth_token');
	return refreshToken
		? {
				refreshToken: safeDecodeURIComponent(refreshToken),
				accessToken: accessToken ? safeDecodeURIComponent(accessToken) : null,
			}
		: null;
}

export function pickSoundcloudSession(
	cookies: CookieLike[],
	clientId: string | null,
): SoundcloudSession | null {
	const tokens = pickSoundcloudTokens(cookies);
	return clientId && tokens ? { clientId, ...tokens } : null;
}

/** `sp_dc` is Spotify's long-lived login cookie; it only exists after a login. */
export function pickSpotifyCookies(cookies: Cookie[]): Cookie[] | null {
	const own = cookies.filter(isSpotifyCookie);
	return own.some((cookie) => cookie.name === 'sp_dc' && cookie.value !== '')
		? own
		: null;
}

export interface CapturedSoundcloudLogin {
	/** A null client id is read from the gate browser's requests later. */
	session: Omit<SoundcloudSession, 'clientId'> & { clientId: string | null };
	/** See `pickSoundcloudSignInCookies`. */
	signInCookies: CookieData[];
}

export interface ApiLoginOptions {
	firefox?: () => string | null;
	withFirefox?: (firefox: string) => Promise<CapturedSoundcloudLogin>;
	withCloakBrowser?: () => Promise<CapturedSoundcloudLogin>;
	log?: (line: string) => void;
}

/**
 * The API login, in Firefox when it is installed and in CloakBrowser
 * otherwise. Either way the profile is thrown away afterwards, so no browser
 * keeps using the refresh token: SoundCloud rotates it on every renewal, and
 * two users of one token log each other out.
 */
export async function captureSoundcloudApiLogin({
	firefox = findFirefox,
	withFirefox = captureWithFirefox,
	withCloakBrowser = captureWithCloakBrowser,
	log = console.log,
}: ApiLoginOptions = {}): Promise<CapturedSoundcloudLogin> {
	const path = firefox();
	if (path) return withFirefox(path);
	if (!firefoxDisabled()) log(FIREFOX_MISSING_WARNING);
	return withCloakBrowser();
}

/** A sign-in in the user's own Firefox, which DataDome treats as a visitor. */
export async function captureWithFirefox(
	firefox: string,
	signIn: (
		firefox: string,
	) => Promise<CookieData[]> = signInToSoundcloudInFirefox,
	clientIdLookup: () => Promise<string> = fetchSoundcloudClientId,
	log: (line: string) => void = console.log,
): Promise<CapturedSoundcloudLogin> {
	// Looked up meanwhile; a failure must not cost the sign-in.
	const clientId = clientIdLookup().catch((error) => {
		log(`Could not read SoundCloud's client id: ${errorMessage(error)}`);
		return null;
	});
	const cookies = await signIn(firefox);
	const tokens = pickSoundcloudTokens(cookies);
	if (!tokens) throw new Error('The SoundCloud login was lost before saving.');
	const session = { ...tokens, clientId: await clientId };
	return { session, signInCookies: pickSoundcloudSignInCookies(cookies) };
}

/** The API login in a throwaway CloakBrowser profile, when Firefox is missing. */
async function captureWithCloakBrowser(): Promise<CapturedSoundcloudLogin> {
	const profile = await mkdtemp(join(tmpdir(), 'sc-gate-dl-login-'));
	try {
		const browser = await launchAppBrowser({
			headless: false,
			userDataDir: profile,
		});
		try {
			const page = await browser.newPage();
			let clientId: string | null = null;
			page.on('request', (request) => {
				clientId ??= clientIdFromUrl(request.url());
			});
			await page.goto('https://soundcloud.com/signin', {
				waitUntil: 'domcontentloaded',
			});
			console.log('Sign in to SoundCloud in the new browser window...');
			const context = browser.defaultBrowserContext();
			const hintIfBlocked = soundcloudBlockHint(page);
			await waitFor(
				page,
				'the SoundCloud sign-in',
				async () => {
					await hintIfBlocked();
					return hasSoundcloudRefreshToken(await context.cookies());
				},
				10 * 60_000,
			);
			// The web client id only shows up in the requests of a loaded page.
			if (!clientId) {
				await page
					.goto('https://soundcloud.com/you/library', {
						waitUntil: 'domcontentloaded',
					})
					.catch(() => {});
			}
			const session = await waitFor(
				page,
				'the SoundCloud client id',
				async () => pickSoundcloudSession(await context.cookies(), clientId),
				60_000,
			);
			return {
				session,
				signInCookies: pickSoundcloudSignInCookies(await context.cookies()),
			};
		} finally {
			await browser.close().catch(() => {});
		}
	} finally {
		await removeTemporaryProfile(profile);
	}
}

/**
 * The API login comes from a throwaway profile. The gate browser then takes
 * over the sign-in session and saves soundcloud-cookies.json, so it gets its
 * own tokens without asking again; each keeps its own refresh-token chain. The gate browser opens only after the
 * sign-in window closed, so only one window waits for the user at a time.
 */
export async function loginToSoundcloud(
	gateBrowser: () => Promise<Browser>,
	captureApiLogin: () => Promise<CapturedSoundcloudLogin> = captureSoundcloudApiLogin,
	signIn: (
		browser: Browser,
		options: { signInCookies: CookieData[] },
	) => Promise<void> = signInToSoundcloud,
): Promise<SoundcloudSession> {
	console.log('This first sign-in is the login for the API.');
	const { session, signInCookies } = await captureApiLogin();
	console.log('Now the gate browser takes over that SoundCloud session...');
	const browser = await gateBrowser();
	// The gate browser's SoundCloud requests carry the web client id too.
	let seenClientId: string | null = null;
	const watch = (page: Page | null) =>
		page?.on('request', (request) => {
			seenClientId ??= clientIdFromUrl(request.url());
		});
	const onTarget = (target: Target) => {
		target
			.page()
			.then(watch)
			.catch(() => {});
	};
	const needClientId = !session.clientId;
	if (needClientId) browser.on('targetcreated', onTarget);
	try {
		await signIn(browser, { signInCookies });
	} finally {
		if (needClientId) browser.off('targetcreated', onTarget);
	}
	const clientId = session.clientId ?? seenClientId;
	if (!clientId) {
		throw new Error('Could not read the SoundCloud client id. Sign in again.');
	}
	return { ...session, clientId };
}

/**
 * The user's own account signs in in a throwaway profile only, so no gate
 * browser ever holds its session.
 */
async function loginToManagedAccount(): Promise<SoundcloudSession> {
	const { session } = await captureSoundcloudApiLogin();
	// Every web login uses the same client id.
	const clientId = session.clientId ?? process.env.SC_CLIENT_ID;
	if (!clientId) {
		throw new Error('Could not read the SoundCloud client id. Sign in again.');
	}
	return { ...session, clientId };
}

/** Waits for a fresh Spotify login and saves its cookies. */
export async function loginToSpotify(browser: Browser): Promise<void> {
	const context = browser.defaultBrowserContext();
	// Ask for a new login instead of copying a session that may be dead.
	const old = (await context.cookies()).filter(
		(cookie) => cookie.name === 'sp_dc' && isSpotifyCookie(cookie),
	);
	if (old.length > 0) await context.deleteCookie(...old);

	const page = await browser.newPage();
	try {
		await page.goto('https://accounts.spotify.com/login', {
			waitUntil: 'domcontentloaded',
		});
		console.log('Sign in to Spotify in the browser window...');
		await waitFor(
			page,
			'the Spotify sign-in',
			async () => pickSpotifyCookies(await context.cookies()),
			10 * 60_000,
		);
		// Let the account page set its remaining cookies before saving them.
		await page
			.goto('https://accounts.spotify.com/account/overview', {
				waitUntil: 'networkidle2',
				timeout: 30_000,
			})
			.catch(() => {});
		const cookies = pickSpotifyCookies(await context.cookies());
		if (!cookies) throw new Error('The Spotify login was lost before saving.');
		await writeBrowserCookies(cookies, SPOTIFY_COOKIES_FILE);
	} finally {
		await page.close().catch(() => {});
	}
}

/**
 * The guided login is the only writer of these `.env` values. Rotated tokens
 * stay in the account's token file, because SC_REFRESH_TOKEN is the seed that
 * file is matched against. An access token from an older login is blanked.
 */
async function saveSession(
	prefix: '' | 'MANAGED_',
	session: SoundcloudSession,
	envPath: string,
	env: Partial<Record<string, string>>,
): Promise<void> {
	const values = {
		[`${prefix}SC_CLIENT_ID`]: session.clientId,
		[`${prefix}SC_REFRESH_TOKEN`]: session.refreshToken,
		[`${prefix}SC_OAUTH_TOKEN`]: session.accessToken ?? '',
	};
	await setEnvValues(envPath, values);
	Object.assign(env, values);
}

export interface GuidedLoginOptions {
	openBrowser?: () => Promise<Browser>;
	soundcloud?: (
		gateBrowser: () => Promise<Browser>,
	) => Promise<SoundcloudSession>;
	feed?: () => Promise<SoundcloudSession>;
	spotify?: (browser: Browser) => Promise<void>;
	envPath?: string;
	env?: Partial<Record<string, string>>;
	/** Why a login failed, without its label. */
	onFailure?: (message: string) => void;
	log?: (line: string) => void;
}

/**
 * Logs in to each provider. The gate browser, with the shared `./browser-data`
 * profile, opens only when a provider needs it. One provider failing does not
 * stop the other. Returns the providers that logged in. Never logs a token.
 */
export async function runGuidedLogin(
	providers: LoginProvider[],
	{
		openBrowser = () =>
			launchAppBrowser({ headless: false, userDataDir: './browser-data' }),
		soundcloud = loginToSoundcloud,
		feed = loginToManagedAccount,
		spotify = loginToSpotify,
		envPath = '.env',
		env = process.env,
		onFailure,
		log = console.log,
	}: GuidedLoginOptions = {},
): Promise<LoginProvider[]> {
	const done: LoginProvider[] = [];
	// Assigned in gateBrowser, so keep TypeScript from narrowing it to null.
	let browser = null as Promise<Browser> | null;
	const gateBrowser = () => {
		browser ??= openBrowser();
		return browser;
	};
	try {
		for (const provider of providers) {
			try {
				if (provider === 'soundcloud') {
					await saveSession('', await soundcloud(gateBrowser), envPath, env);
					log(`✓ SoundCloud: saved the login to ${envPath}.`);
				} else if (provider === 'feed') {
					await saveSession('MANAGED_', await feed(), envPath, env);
					log(`✓ Your own SoundCloud account: saved the login to ${envPath}.`);
				} else {
					await spotify(await gateBrowser());
					log(`✓ Spotify: saved the login to ${SPOTIFY_COOKIES_FILE}.`);
				}
				done.push(provider);
			} catch (error) {
				const message = errorMessage(error);
				log(`${LABELS[provider]} login failed: ${message}`);
				onFailure?.(message);
			}
		}
	} finally {
		await browser?.then((opened) => opened.close()).catch(() => {});
	}
	return done;
}

export interface CliLoginOptions {
	/** `--login`: log in to what is broken and offer to redo the rest. */
	force: boolean;
	interactive: boolean;
	checkSoundcloud?: () => Promise<SoundcloudLoginState>;
	checkSpotify?: () => Promise<SpotifyLoginState>;
	login?: (providers: LoginProvider[]) => Promise<unknown>;
	confirm: (message: string, defaultValue: boolean) => Promise<boolean>;
	log?: (line: string) => void;
	showStatus: (state: {
		soundcloud: SoundcloudLoginState;
		spotify: SpotifyLoginState;
	}) => void;
}

/**
 * CLI start check. A broken SoundCloud login offers the guided login; Spotify
 * is only needed by some gates, so a missing Spotify login is just a warning.
 * Returns the SoundCloud login state after any login.
 */
export async function prepareCliLogins({
	force,
	interactive,
	checkSoundcloud = checkSoundcloudLogin,
	checkSpotify = () => checkSpotifyCookies(),
	login = async (providers) => {
		const done = await runGuidedLogin(providers);
		if (done.includes('soundcloud')) {
			console.log('Restart a running sc-gate-dl server to use the new login.');
		}
	},
	confirm,
	log = console.log,
	showStatus,
}: CliLoginOptions): Promise<SoundcloudLoginState> {
	const check = async () => {
		const [soundcloud, spotify] = await Promise.all([
			checkSoundcloud(),
			checkSpotify(),
		]);
		showStatus({ soundcloud, spotify });
		return { soundcloud, spotify };
	};
	const before = await check();
	let after = before;
	const broken = {
		soundcloud:
			before.soundcloud === 'missing' || before.soundcloud === 'invalid',
		spotify: before.spotify !== 'present',
	};
	const providers: LoginProvider[] = [];
	if (force && !interactive) {
		// A sign-in opens a browser window and waits for someone to use it.
		for (const provider of ['soundcloud', 'spotify'] as const) {
			if (broken[provider]) {
				log(
					`${LABELS[provider]} login is ${before[provider]}, and signing in needs someone at the screen. Run bun start --login in a terminal.`,
				);
			}
		}
	} else if (force) {
		for (const provider of ['soundcloud', 'spotify'] as const) {
			if (
				broken[provider] ||
				(await confirm(
					`${LABELS[provider]} login: ${before[provider]}. Log in again anyway?`,
					false,
				))
			) {
				providers.push(provider);
			}
		}
	} else if (broken.soundcloud) {
		if (!interactive) {
			log(`SoundCloud login is ${before.soundcloud}. ${LOGIN_HINT}`);
		} else if (
			await confirm('Log in to SoundCloud now in a browser window?', true)
		) {
			providers.push('soundcloud');
		}
	}

	if (providers.length > 0) {
		await login(providers);
		after = await check();
	}
	if (after.spotify !== 'present') {
		log(`Spotify gates need a Spotify login. ${LOGIN_HINT}`);
	}
	return after.soundcloud;
}
