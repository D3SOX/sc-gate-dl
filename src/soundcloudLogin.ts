import type {
	Browser,
	BrowserContext,
	CookieData,
	ElementHandle,
	Page,
} from 'puppeteer-core';
import {
	findFirefox,
	firefoxDisabled,
	signInWithFirefox,
} from './firefoxLogin';
import * as Selectors from './selectors';
import type { ProgressCallback } from './types';
import { errorMessage, timeout, writeBrowserCookies } from './utils';

const SOUNDCLOUD_HOST_RE = /(^|\.)soundcloud\.com$/i;
// SoundCloud has used both orders.
const LOGIN_COPY_RE =
	/sign in or create an account|create an account or sign in/i;

export const FIREFOX_MISSING_WARNING =
	"⚠ Firefox was not found, so the SoundCloud sign-in happens in CloakBrowser instead. SoundCloud's bot protection (DataDome) blocks CloakBrowser more often; install Firefox (or point SC_GATE_DL_FIREFOX at it) for a more reliable sign-in.";

/** Enough of a cookie for these checks; Puppeteer and Firefox cookies fit. */
export type CookieLike = { name: string; value: string; domain?: string };
export const isSoundcloudCookie = (cookie: CookieLike) =>
	SOUNDCLOUD_HOST_RE.test((cookie.domain ?? '').replace(/^\./, ''));

/**
 * The gate browser's SoundCloud session for Firefox. DataDome's cookie belongs
 * to the browser it was issued to, so it stays behind.
 */
export async function soundcloudCookiesForFirefox(
	browser: Browser,
): Promise<CookieData[]> {
	return (await browser.defaultBrowserContext().cookies()).filter(
		(cookie) => isSoundcloudCookie(cookie) && cookie.name !== 'datadome',
	);
}

export function hasSoundcloudRefreshToken(cookies: CookieLike[]): boolean {
	return cookies.some(
		(cookie) =>
			cookie.name === 'oauth_refresh_token' &&
			cookie.value !== '' &&
			isSoundcloudCookie(cookie),
	);
}

/**
 * The sign-in session of a SoundCloud login, without its tokens. Another
 * browser holding it gets its own tokens without a second sign-in. DataDome's
 * cookie belongs to the browser it was issued to, so it stays behind too.
 */
export function pickSoundcloudSignInCookies<T extends CookieLike>(
	cookies: T[],
): T[] {
	const dropped = new Set(['oauth_token', 'oauth_refresh_token', 'datadome']);
	return cookies.filter(
		(cookie) => isSoundcloudCookie(cookie) && !dropped.has(cookie.name),
	);
}

/**
 * Signs in to SoundCloud in a fresh Firefox, which SoundCloud's bot
 * protection treats as an ordinary visitor, and returns its cookies.
 */
export async function signInToSoundcloudInFirefox(
	firefox: string,
	signIn: typeof signInWithFirefox = signInWithFirefox,
	log: (line: string) => void = console.log,
	signal?: AbortSignal,
): Promise<CookieData[]> {
	log(
		'Sign in to SoundCloud in the Firefox window that opens. If SoundCloud says "You have been blocked", reload the page.',
	);
	const { result, cookies } = await signIn(firefox, {
		url: 'https://soundcloud.com/signin',
		what: 'the SoundCloud sign-in',
		done: (cookies) => (hasSoundcloudRefreshToken(cookies) ? cookies : null),
		signal,
	});
	// The read after closing Firefox is the most complete one.
	return hasSoundcloudRefreshToken(cookies) ? cookies : result;
}

export interface FirefoxSignInOptions {
	/** Defaults to `findFirefox`. */
	firefox?: () => string | null;
	firefoxSignIn?: (firefox: string) => Promise<CookieData[]>;
	log?: (line: string) => void;
	/** Closes Firefox and rejects. */
	signal?: AbortSignal;
}

/**
 * The SoundCloud sign-in session from a Firefox sign-in. Null without Firefox
 * or when that sign-in fails; the caller's browser window remains as the way
 * to sign in. Run it before a gate browser opens, so only Firefox waits for
 * the user, and pass the result to `signInToSoundcloud`.
 */
export async function soundcloudSessionFromFirefox({
	firefox = findFirefox,
	firefoxSignIn,
	log = console.log,
	signal,
}: FirefoxSignInOptions = {}): Promise<CookieData[] | null> {
	const path = firefox();
	if (!path) {
		if (!firefoxDisabled()) log(FIREFOX_MISSING_WARNING);
		return null;
	}
	try {
		const cookies = await (
			firefoxSignIn ??
			((path: string) =>
				signInToSoundcloudInFirefox(path, signInWithFirefox, log, signal))
		)(path);
		return pickSoundcloudSignInCookies(cookies);
	} catch (error) {
		signal?.throwIfAborted();
		log(
			`The Firefox sign-in did not finish (${errorMessage(error)}). Sign in in the browser window instead.`,
		);
		return null;
	}
}

export function isSoundcloudHost(pageUrl: string): boolean {
	try {
		return SOUNDCLOUD_HOST_RE.test(new URL(pageUrl).hostname);
	} catch {
		return false;
	}
}

export function isSoundcloudLoginDocument(
	pageUrl: string,
	text: string,
	hasApproval: boolean,
): boolean {
	return isSoundcloudHost(pageUrl) && LOGIN_COPY_RE.test(text) && !hasApproval;
}

/** DataDome shows a hard block (`t=bv`) in its captcha frame, not in the page text. */
function isDatadomeBlockFrame(frameUrl: string): boolean {
	try {
		const url = new URL(frameUrl);
		return (
			url.hostname === 'geo.captcha-delivery.com' &&
			url.searchParams.get('t') === 'bv'
		);
	} catch {
		return false;
	}
}

function isSoundcloudBlocked(
	pageUrl: string,
	text: string,
	frameUrls: string[] = [],
): boolean {
	return (
		isSoundcloudHost(pageUrl) &&
		(/\byou have been blocked\b/i.test(text) ||
			frameUrls.some(isDatadomeBlockFrame))
	);
}

/** For a gate; someone who is signing in gets `soundcloudBlockHint` instead. */
export function throwIfSoundcloudBlocked(
	pageUrl: string,
	text: string,
	frameUrls: string[] = [],
): void {
	if (isSoundcloudBlocked(pageUrl, text, frameUrls)) {
		throw new Error(
			'SoundCloud blocked this browser or network. Resolve the block with SoundCloud (or use another network) before retrying.',
		);
	}
}

export async function isSoundcloudPageBlocked(page: Page): Promise<boolean> {
	const text = await page
		.evaluate(() => document.body?.innerText || '')
		.catch(() => '');
	return isSoundcloudBlocked(
		page.url(),
		text,
		page.frames().map((frame) => frame.url()),
	);
}

/**
 * For a sign-in someone is doing in the window: a block can clear when the
 * page is reloaded, so say that once per block and keep waiting. The returned
 * check is true while the page is blocked.
 */
export function soundcloudBlockHint(
	page: Page,
	log: (line: string) => void = console.log,
): () => Promise<boolean> {
	let shown = false;
	return async () => {
		const blocked = await isSoundcloudPageBlocked(page);
		if (blocked && !shown) {
			log(
				'SoundCloud blocked the sign-in. Reload the page in the browser window to try again.',
			);
		}
		shown = blocked;
		return blocked;
	};
}

export async function isSoundcloudLoginPage(page: Page): Promise<boolean> {
	if (page.isClosed()) return false;
	const documentState = await page
		.evaluate(() => ({
			text: document.body?.innerText || '',
			hasApproval:
				!!document.querySelector('button#submit_approval') ||
				!!document.querySelector('button[name="accept"]') ||
				Array.from(document.querySelectorAll('button')).some((button) =>
					/^(allow|accept|connect|authorize)$/i.test(
						(button.textContent || '').trim(),
					),
				),
		}))
		.catch(() => null);
	// The block frame shows even when the page itself cannot be read.
	throwIfSoundcloudBlocked(
		page.url(),
		documentState?.text ?? '',
		page.frames().map((frame) => frame.url()),
	);
	return documentState
		? isSoundcloudLoginDocument(
				page.url(),
				documentState.text,
				documentState.hasApproval,
			)
		: false;
}

const SOUNDCLOUD_SESSION_CHECK_URL =
	'https://api-auth.soundcloud.com/oauth/session';

type SoundcloudLoginWaitOptions = FirefoxSignInOptions & {
	interactive: boolean;
	onProgress: ProgressCallback | null;
	timeoutMs?: number;
};

export async function saveSoundcloudLogin(
	context: BrowserContext,
): Promise<void> {
	const cookies = (await context.cookies()).filter(isSoundcloudCookie);
	if (cookies.length > 0) await writeBrowserCookies(cookies);
}

/** Wait for a user to finish a SoundCloud login in a visible browser. */
export async function waitForSoundcloudLogin(
	page: Page,
	options: SoundcloudLoginWaitOptions,
): Promise<boolean> {
	if (!(await isSoundcloudLoginPage(page))) return false;
	// An authorize page can show the sign-in text before the session applies.
	await timeout(1_500);
	if (!(await isSoundcloudLoginPage(page))) return false;
	if (!options.interactive) {
		throw new Error(
			'SoundCloud is not logged in. Sign in under Settings > Accounts in the Web UI or with `bun start --login`, or use the headed browser mode.',
		);
	}

	const context = page.browserContext();
	options.onProgress?.(
		'handling_gates',
		'Log in to SoundCloud in the browser to continue...',
		50,
		{ currentGate: 'soundcloud', browserActive: true, requiresAttention: true },
	);
	// Sign in in Firefox and hand the session to this page; its own window
	// stays usable when that does not work out.
	const session = await soundcloudSessionFromFirefox(options);
	if (session && session.length > 0) {
		await context.setCookie(...session);
		await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
	}
	await page.bringToFront().catch(() => {});
	const deadline = Date.now() + (options.timeoutMs ?? 10 * 60_000);
	const hintIfBlocked = soundcloudBlockHint(page, options.log);
	while (Date.now() < deadline) {
		options.signal?.throwIfAborted();
		if (
			page.isClosed() ||
			!((await hintIfBlocked()) || (await isSoundcloudLoginPage(page)))
		) {
			await saveSoundcloudLogin(context);
			return true;
		}
		await timeout(500);
	}

	throw new Error('Timed out waiting for SoundCloud login in the browser.');
}

async function hasSoundcloudSession(context: BrowserContext): Promise<boolean> {
	return (await context.cookies()).some(
		(cookie) =>
			cookie.name === 'oauth_token' &&
			cookie.value !== '' &&
			isSoundcloudCookie(cookie),
	);
}

/**
 * Polls until `poll` answers something. A closed login window never finishes
 * its login, so that ends the wait too.
 */
export async function waitFor<T>(
	page: Page,
	what: string,
	poll: () => Promise<T | null | false>,
	timeoutMs: number,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (page.isClosed() || !page.browser().connected) {
			throw new Error(`The browser window closed before ${what} finished.`);
		}
		const value = await poll().catch(() => null);
		if (value) return value;
		await timeout(1_000);
	}
	throw new Error(`Timed out waiting for ${what}.`);
}

/**
 * Signs the gate browser in to SoundCloud and saves the cookies.
 *
 * Gates authorize through secure.soundcloud.com, which keeps its own session.
 * An old `oauth_token` cookie still makes soundcloud.com look logged in when
 * that session is gone, so drop it and start from SoundCloud's sign-in page.
 * The sign-in happens in Firefox when it is available, and the browser takes
 * over its session, which continues on its own; otherwise the user signs in
 * in the browser window.
 */
export async function signInToSoundcloud(
	browser: Browser,
	options: FirefoxSignInOptions & {
		timeoutMs?: number;
		/** A session from an earlier sign-in; skips the Firefox sign-in. */
		signInCookies?: CookieData[];
	} = {},
): Promise<void> {
	const log = options.log ?? console.log;
	const session =
		options.signInCookies ??
		(await soundcloudSessionFromFirefox(options)) ??
		[];
	const context = browser.defaultBrowserContext();
	const staleSession = (await context.cookies()).filter(
		(cookie) => cookie.name === 'oauth_token' && isSoundcloudCookie(cookie),
	);
	if (staleSession.length > 0) await context.deleteCookie(...staleSession);
	if (session.length > 0) await context.setCookie(...session);

	const page = await browser.newPage();
	// SoundCloud's first answer on whether the handed-over session is signed
	// in. When it is not, the person signs in in the window instead.
	let sessionAccepted: Promise<boolean> | null = null;
	page.on('response', (response) => {
		if (
			sessionAccepted ||
			!response.url().startsWith(SOUNDCLOUD_SESSION_CHECK_URL) ||
			response.request().method() !== 'GET'
		) {
			return;
		}
		sessionAccepted = response
			.json()
			.then((body: { session?: unknown }) => body?.session === true)
			.catch(() => false);
	});
	try {
		await page.setViewport({ width: 1920, height: 1080 });
		await page.goto('https://soundcloud.com/signin', {
			waitUntil: 'domcontentloaded',
		});

		// The page header links the library even when logged out, so wait for
		// the session cookie that sign-in sets instead.
		log(
			session.length > 0
				? 'Waiting for SoundCloud to sign in the browser with that session (sign in there only if it asks)...'
				: 'Sign in to SoundCloud in the browser window...',
		);
		const hintIfBlocked = soundcloudBlockHint(page, log);
		await waitFor(
			page,
			'the SoundCloud sign-in',
			async () => {
				await hintIfBlocked();
				return hasSoundcloudSession(context);
			},
			options.timeoutMs ?? 10 * 60_000,
		);
		// The sign-in is done; a slow page must not cost it.
		await page
			.goto('https://soundcloud.com/you/library', {
				waitUntil: 'domcontentloaded',
			})
			.catch(() => {});
		// Signing this browser in to soundcloud.com replaces the authorize
		// session with one SoundCloud sometimes no longer accepts on
		// secure.soundcloud.com, where gates connect; the next gate then asks
		// to sign in again. The session from the sign-in stays valid there, so
		// put it back, after closing the page so its requests cannot replace it.
		// Not after a sign-in in the window, which may even be another account.
		const authorizeSession = session.filter(
			(cookie) =>
				(cookie.domain ?? '').replace(/^\./, '') === 'api-auth.soundcloud.com',
		);
		if (authorizeSession.length > 0 && (await sessionAccepted)) {
			await page.close();
			await context.setCookie(...authorizeSession);
		}
		await saveSoundcloudLogin(context);
	} finally {
		await page.close().catch(() => {});
	}
}

const isAuthorizeUrl = (pageUrl: string): boolean =>
	/secure\.soundcloud\.com\/authorize/i.test(pageUrl);

/** SoundCloud's "Allow" button in any of the page's frames. */
async function findAllowButton(
	page: Page,
): Promise<ElementHandle<HTMLButtonElement> | null> {
	if (page.isClosed() || !isSoundcloudHost(page.url())) return null;
	// Other SoundCloud pages can have an "Accept" button too, such as for cookies.
	const matchLabel = isAuthorizeUrl(page.url());
	for (const frame of page.frames()) {
		try {
			const handle = await frame.evaluateHandle(
				(selector, matchLabel) =>
					document.querySelector<HTMLButtonElement>(selector) ??
					// Newer authorize pages only label it. "Continue" belongs to the
					// sign-in form and must never match.
					Array.from(document.querySelectorAll('button')).find(
						(button) =>
							matchLabel &&
							!button.disabled &&
							/^(allow|accept|connect|authorize)$/i.test(
								(button.textContent ?? '').trim(),
							),
					) ??
					null,
				Selectors.SC_SUBMIT_APPROVAL_BUTTON,
				matchLabel,
			);
			const button =
				handle.asElement() as ElementHandle<HTMLButtonElement> | null;
			if (button) return button;
			await handle.dispose();
		} catch {
			// Frame detached while the page navigated.
		}
	}
	return null;
}

/**
 * The tab where SoundCloud asks to grant a gate access: the newest one with
 * an "Allow" button, else an authorize page that still loads or wants a login.
 */
export async function findSoundcloudAuthorizePage(
	browser: Browser,
): Promise<Page | null> {
	const pages = (await browser.pages(true))
		.filter((page) => !page.isClosed())
		.reverse();
	for (const page of pages) {
		const button = await findAllowButton(page);
		if (!button) continue;
		await button.dispose().catch(() => {});
		return page;
	}
	return pages.find((page) => isAuthorizeUrl(page.url())) ?? null;
}

/** Grants the gate access when `page` shows SoundCloud's authorize form. */
export async function clickSoundcloudAllow(page: Page): Promise<boolean> {
	const button = await findAllowButton(page);
	if (!button) return false;
	try {
		await page.bringToFront().catch(() => {});
		// A real pointer click, because CloakBrowser can ignore a DOM click().
		await Promise.race([button.click({ delay: 40 }), timeout(4_000)]);
		return true;
	} catch {
		// Covered or moving. Fails too when the page is already navigating.
		return await button
			.evaluate((element) => {
				if (element.form) element.form.requestSubmit(element);
				else element.click();
				return true;
			})
			.catch(() => false);
	} finally {
		await button.dispose().catch(() => {});
	}
}
