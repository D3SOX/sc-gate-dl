import type { Browser, Page } from 'puppeteer-core';
import * as Selectors from './selectors';
import { errorMessage, loadCookies, timeout } from './utils';

export const SPOTIFY_COOKIES_FILE = 'spotify-cookies.json';
const SIGN_IN_HINT = `Sign in to Spotify under Settings > Accounts in the Web UI or with \`bun start --login\`, or export your cookies to ${SPOTIFY_COOKIES_FILE}.`;

/** Loads spotify-cookies.json into the browser. False when the file is missing. */
export async function injectSpotifyCookies(browser: Browser): Promise<boolean> {
	if (!(await Bun.file(SPOTIFY_COOKIES_FILE).exists())) return false;
	let cookies: Awaited<ReturnType<typeof loadCookies>>;
	try {
		cookies = await loadCookies(SPOTIFY_COOKIES_FILE);
	} catch (error) {
		// Spotify is optional; a broken export must not stop SoundCloud-only gates.
		console.warn(`Ignoring ${SPOTIFY_COOKIES_FILE}: ${errorMessage(error)}`);
		return false;
	}
	await browser.defaultBrowserContext().setCookie(...cookies);
	return cookies.length > 0;
}

export function missingSpotifyCookiesError(platform: string): Error {
	return new Error(
		`${platform} requires Spotify for this gate. ${SIGN_IN_HINT}`,
	);
}

function isSpotifyAuthorizeUrl(url: string): boolean {
	try {
		const { hostname, pathname } = new URL(url);
		return (
			hostname === 'accounts.spotify.com' &&
			/\/authorize|\/login/.test(pathname)
		);
	} catch {
		return false;
	}
}

/** The open Spotify consent or login page, in a popup or the gate tab itself. */
export async function findSpotifyAuthorizePage(
	browser: Browser,
): Promise<Page | null> {
	for (const page of await browser.pages(true)) {
		if (!page.isClosed() && isSpotifyAuthorizeUrl(page.url())) return page;
	}
	return null;
}

/**
 * Finishes a Spotify OAuth flow that the gate just started. Clicks Agree when
 * Spotify asks for consent; an app that is already authorized redirects back
 * on its own. Resolves once the Spotify page closed or navigated away.
 */
export async function completeSpotifyAuthorization(
	browser: Browser,
	signal: AbortSignal,
): Promise<'approved' | 'redirected' | 'not_opened'> {
	const appearDeadline = Date.now() + 15_000;
	let authPage: Page | null = null;
	while (!authPage && Date.now() < appearDeadline) {
		signal.throwIfAborted();
		authPage = await findSpotifyAuthorizePage(browser);
		if (!authPage) await timeout(250);
	}
	if (!authPage) return 'not_opened';

	const finished = () =>
		authPage.isClosed() || !isSpotifyAuthorizeUrl(authPage.url());
	const finishDeadline = Date.now() + 60_000;
	let clicked = false;
	let lastClickAt = 0;
	while (!finished() && Date.now() < finishDeadline) {
		signal.throwIfAborted();
		if (/\/login/.test(new URL(authPage.url()).pathname)) {
			throw new Error(`Spotify asked to sign in. ${SIGN_IN_HINT}`);
		}
		// Agree shifts down as the consent page settles, so the first click can
		// miss it. Click again while the consent page stays open.
		const accept =
			Date.now() - lastClickAt >= 2_000
				? await authPage.$(Selectors.SP_AUTH_ACCEPT_BUTTON).catch(() => null)
				: null;
		if (accept) {
			await authPage.bringToFront().catch(() => {});
			const ok = await accept.click().then(
				() => true,
				() => false,
			);
			if (ok) lastClickAt = Date.now();
			clicked ||= ok;
		}
		await timeout(250);
	}
	if (!finished()) {
		throw new Error('Timed out waiting for Spotify authorization to finish.');
	}
	return clicked ? 'approved' : 'redirected';
}
