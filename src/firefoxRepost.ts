import type { CookieData } from 'puppeteer-core';
import type { AccessibleNode } from './atspi';
import {
	accessibilityAvailable,
	accessibleNodes,
	desktopAvailable,
	openDesktop,
	processTree,
} from './desktop';
import type { Point } from './desktopInput';
import {
	createFirefoxProfile,
	findFirefox,
	firefoxCommand,
	firefoxProxyPrefs,
	hasExited,
	removeTemporaryProfile,
	stopFirefox,
	writeFirefoxCookies,
} from './firefoxLogin';
import { errorMessage, timeout } from './utils';

/**
 * Reposts a SoundCloud track in a plain Firefox: no automation protocol and
 * no developer tools, which SoundCloud's bot protection (DataDome) detects.
 * The page is read through the accessibility interface and clicked with system
 * input, like a person with a screen reader and a mouse; that includes
 * DataDome's slider when it asks for one. Needs Windows, or Linux with Xvfb
 * or an X11 session.
 */

const center = (node: AccessibleNode): Point => ({
	x: node.x + node.width / 2,
	y: node.y + node.height / 2,
});

const visible = (node: AccessibleNode) => node.width > 0 && node.height > 0;

const isButton = (node: AccessibleNode, label: RegExp) =>
	node.role === 'button' && visible(node) && label.test(node.name.trim());

/** What sc-gate-dl can do on a SoundCloud track page in Firefox. */
export type FirefoxEngagement = 'follow' | 'like' | 'repost' | 'comment';

/** One of the track's engagement controls; null until the page shows it. */
export type TrackControl =
	{ state: 'todo'; at: Point } | { state: 'done' } | null;

/** SoundCloud's Repost button; it reads "Unpost / Edit repost" once reposted. */
export function findRepostButton(nodes: AccessibleNode[]): TrackControl {
	if (
		nodes.some(
			(node) =>
				isButton(node, /^(unpost|unrepost)\b|edit repost/i) ||
				// The caption dialog after a repost hides the rest of the page.
				(node.role === 'dialog' && /^you reposted\b/i.test(node.name)),
		)
	)
		return { state: 'done' };
	const repost = nodes.find((node) => isButton(node, /^repost$/i));
	return repost ? { state: 'todo', at: center(repost) } : null;
}

/** Where to close the caption dialog SoundCloud opens after a repost. */
export function findRepostDialogClose(nodes: AccessibleNode[]): Point | null {
	const dialog = nodes.find(
		(node) =>
			node.role === 'dialog' &&
			visible(node) &&
			/^you reposted\b/i.test(node.name),
	);
	if (!dialog) return null;
	// The page around the dialog has Close buttons of its own.
	const close = nodes.find(
		(node) => node.doc === dialog.doc && isButton(node, /^close$/i),
	);
	return close ? center(close) : null;
}

export interface Captcha {
	/** The slider's handle and where it has to go. */
	slider?: { from: Point; to: Point };
	retry?: Point;
}

/**
 * DataDome's challenge frame, found by its reload button. Its slider is a
 * handle below the "Slide right" status line, which spans the whole track.
 */
export function findCaptcha(nodes: AccessibleNode[]): Captcha | null {
	const reload = nodes.find(
		(node) =>
			node.role === 'button' && /reload the verification/i.test(node.name),
	);
	if (!reload) return null;
	const own = nodes.filter((node) => node.doc === reload.doc && visible(node));
	const captcha: Captcha = {};
	const retry = own.find((node) => isButton(node, /^retry$/i));
	if (retry) captcha.retry = center(retry);
	const track = own.find((node) => node.role === 'status bar');
	const handle =
		track &&
		own.find(
			(node) =>
				node.role === 'section' &&
				Math.abs(node.x - track.x) <= 2 &&
				node.y >= track.y + track.height - 2 &&
				node.width < track.width / 2,
		);
	if (track && handle) {
		const from = center(handle);
		// The handle has to cover the target box at the end of the track,
		// which reaches a few pixels past the status line.
		captcha.slider = {
			from,
			to: { x: track.x + track.width - handle.width / 2 + 6, y: from.y },
		};
	}
	return captcha;
}

/**
 * SoundCloud's "Sorry, something went wrong." screen shows a Retry button in
 * the same document, outside any DataDome challenge frame.
 */
export function findPageRetryButton(nodes: AccessibleNode[]): Point | null {
	const errorDocs = new Set(
		nodes
			.filter(
				(node) =>
					node.doc > 0 &&
					visible(node) &&
					/sorry,\s*something went wrong/i.test(node.name),
			)
			.map((node) => node.doc),
	);
	if (errorDocs.size === 0) return null;
	const retry = nodes.find(
		(node) => errorDocs.has(node.doc) && isButton(node, /^retry$/i),
	);
	return retry ? center(retry) : null;
}

/**
 * Where to decline SoundCloud's cookies; the banner can cover the track's
 * buttons. Its preferences dialog has the same button and comes later.
 */
function findCookieReject(nodes: AccessibleNode[]): Point | null {
	const reject = nodes.findLast((node) => isButton(node, /^reject all$/i));
	return reject ? center(reject) : null;
}

/** Space the site's fixed header and player bar can cover, with a margin. */
const HEADER_HEIGHT = 60;
const PLAYER_HEIGHT = 70;

/**
 * How to scroll a point of frame `doc` into view on a small screen: where to
 * turn the wheel and in which direction. Null when it already is in view.
 */
export function scrollToward(
	nodes: AccessibleNode[],
	target: Point,
	doc: number,
): { at: Point; notches: number } | null {
	const viewport = (index: number) =>
		nodes.find(
			(node) =>
				node.role === 'document web' && node.doc === index && visible(node),
		);
	const page = viewport(1);
	const frame = viewport(doc);
	if (!page || !frame) return null;
	const top = Math.max(page.y + HEADER_HEIGHT, frame.y);
	const bottom = Math.min(
		page.y + page.height - PLAYER_HEIGHT,
		frame.y + frame.height,
	);
	if (target.y >= top && target.y <= bottom) return null;
	return {
		at: { x: frame.x + frame.width / 2, y: (top + bottom) / 2 },
		notches: target.y > bottom ? 2 : -2,
	};
}

/**
 * The track's own Repost button, in either state. Like and comment sit in
 * the same row of the same frame, which tells them from the player bar's and
 * the comment list's.
 */
function engagementRow(nodes: AccessibleNode[]): AccessibleNode | undefined {
	return nodes.find((node) =>
		isButton(node, /^repost$|^(unpost|unrepost)\b|edit repost/i),
	);
}

export function findTrackControl(
	nodes: AccessibleNode[],
	action: FirefoxEngagement,
): TrackControl {
	if (action === 'repost') return findRepostButton(nodes);
	const row = engagementRow(nodes);
	if (!row) return null;
	const own = nodes.filter((node) => node.doc === row.doc && visible(node));
	if (action === 'comment') {
		const entry = own.find(
			(node) => node.role === 'entry' && /comment/i.test(node.name),
		);
		return entry ? { state: 'todo', at: center(entry) } : null;
	}
	const rowY = center(row).y;
	const button =
		action === 'like'
			? own
					.filter(
						(node) =>
							isButton(node, /^(like|liked|unlike)$/i) &&
							Math.abs(center(node).y - rowY) <= 20,
					)
					.sort((a, b) => Math.abs(a.x - row.x) - Math.abs(b.x - row.x))[0]
			: // The uploader's card beside the track; the player bar has its own.
				own.find((node) => isButton(node, /^(follow|following|unfollow)$/i));
	if (!button) return null;
	return isButton(button, /^(like|follow)$/i)
		? { state: 'todo', at: center(button) }
		: { state: 'done' };
}

const PAGE_RETRY_COOLDOWN_MS = 10_000;
const MAX_PAGE_RETRIES = 2;
const STUCK_RELOAD_MS = 45_000;
const MAX_RELOADS = 3;

/** SoundCloud turned the browser or network away instead of asking for a slide. */
export class SoundcloudBlockedError extends Error {}

/**
 * The Firefox to repost (and engage) with, or null when this machine cannot:
 * it needs a Windows desktop, or AT-SPI and an X11 session or Xvfb, and a proxy
 * setting Firefox can take over.
 */
export function firefoxRepostAvailable(): string | null {
	const firefox = findFirefox();
	return firefox &&
		accessibilityAvailable() &&
		firefoxProxyPrefs() &&
		desktopAvailable()
		? firefox
		: null;
}

/** What to tell the user when `firefoxRepostAvailable` returned null. */
export const FIREFOX_UNAVAILABLE =
	'SoundCloud usually accepts this from a regular Firefox, but none can be used here. That needs Firefox (and SC_GATE_DL_FIREFOX not set to off) on Windows, or on Linux with AT-SPI and an X11 session or Xvfb, and no browser proxy with a login.';

export interface FirefoxEngageOptions {
	/** SoundCloud's own answer for an action, when the API is set up. */
	isDone?: (action: FirefoxEngagement) => Promise<boolean>;
	/** The text to post for `comment`. */
	comment?: string;
	log?: (line: string) => void;
	timeoutMs?: number;
	/** Stops before the next action and closes Firefox. */
	signal?: AbortSignal;
}

/** A changed button counts once no challenge followed it for this long. */
const SETTLE_MS = 6_000;
const MAX_ATTEMPTS = 3;
const MAX_SCROLLS = 12;
const MAX_COOKIE_TRIES = 3;
/** Another window can cover the banner for a while; wait about 20 s for it. */
const MAX_COOKIE_REFUSALS = 10;
const ATTEMPT_GAP_MS = 10_000;
const API_CHECK_MS = 5_000;
const CONTROL_MISSING_MS = 20_000;

/**
 * Opens `trackUrl` in a fresh Firefox signed in with `cookies` (SoundCloud's
 * session, without DataDome's cookie of another browser), does `actions` on
 * the track in order and closes Firefox again.
 */
export async function engageInFirefox(
	firefox: string,
	trackUrl: string,
	cookies: CookieData[],
	actions: FirefoxEngagement[],
	{
		isDone: apiIsDone,
		comment = '',
		log = console.log,
		timeoutMs = 2 * 60_000 + actions.length * 60_000,
		signal,
	}: FirefoxEngageOptions = {},
): Promise<void> {
	const isDone = (action: FirefoxEngagement) =>
		apiIsDone ? apiIsDone(action).catch(() => false) : Promise.resolve(false);
	/** Before typing a comment: a check that fails must not read as "none yet". */
	const hasComment = async () => {
		if (!apiIsDone) return false;
		try {
			return await apiIsDone('comment');
		} catch (error) {
			throw new Error(
				`Could not check SoundCloud for an earlier comment: ${errorMessage(error)}`,
			);
		}
	};
	const proxyPrefs = firefoxProxyPrefs();
	if (!proxyPrefs) throw new Error('Firefox cannot use the configured proxy.');
	const desktop = await openDesktop();
	if (!desktop) throw new Error('No desktop to click in Firefox.');
	const { input } = desktop;
	if (
		actions.includes('comment') &&
		(!comment.trim() || !input.canType(comment.trim()))
	) {
		desktop.close();
		throw new Error(
			process.platform === 'win32'
				? 'Set SC_COMMENT to a text to comment with.'
				: 'Firefox can only type a comment of plain ASCII characters; change SC_COMMENT.',
		);
	}
	let profile: string | null = null;
	let firefoxProcess: ReturnType<typeof Bun.spawn> | null = null;
	try {
		profile = await createFirefoxProfile(undefined, proxyPrefs);
		await writeFirefoxCookies(firefox, profile, cookies);
		firefoxProcess = Bun.spawn(
			firefoxCommand(firefox, profile, [
				// On Windows, Firefox would open the sizes as addresses.
				...(process.platform === 'win32'
					? []
					: ['--width', '1440', '--height', '900']),
				trackUrl,
			]),
			{
				// Firefox only joins the accessibility bus when asked to.
				env: { ...desktop.env, GNOME_ACCESSIBILITY: '1' },
				stdin: 'ignore',
				stdout: 'ignore',
				stderr: 'ignore',
			},
		);
		const pid = firefoxProcess.pid;
		const running = () => firefoxProcess !== null && !hasExited(firefoxProcess);
		// On the user's own desktop another window may cover Firefox and take the
		// click. On Windows, Firefox also reports no positions while it is covered.
		const inFront = () => input.raiseWindow(processTree(pid));
		const deadline = Date.now() + timeoutMs;

		let shown = false;

		const pending = [...actions];
		// Per action, reset when it is done.
		let checked = false;
		let attempts = 0;
		let lastAttempt = 0;
		let lastApiCheck = 0;
		let changedSince = 0;
		let missingSince = 0;
		let scrolls = 0;
		// A challenge since the last attempt means SoundCloud turned it down.
		let challenged = false;
		const finish = (line: string) => {
			log(line);
			pending.shift();
			checked = false;
			attempts = 0;
			lastAttempt = 0;
			changedSince = 0;
			missingSince = 0;
			scrolls = 0;
			challenged = false;
		};

		// DataDome can also challenge the page load, before the buttons show.
		let ready = false;
		let captchaSince = 0;
		let cookieTries = 0;
		let cookieRefusals = 0;
		let cookieRejectY = Number.NaN;
		let pageRetries = 0;
		let lastPageRetry = 0;
		let reloads = 0;
		let stuckSince = 0;
		const throwIfCancelled = () => {
			if (signal?.aborted) throw new Error('Download cancelled');
		};
		for (let action = pending[0]; action; action = pending[0]) {
			throwIfCancelled();
			if (!running()) {
				throw new Error(
					'Firefox closed before the SoundCloud actions finished.',
				);
			}
			if (Date.now() >= deadline) {
				throw new Error(
					ready
						? `Timed out doing the SoundCloud ${pending.join(', ')} in Firefox.`
						: 'The SoundCloud track never showed its buttons in Firefox.',
				);
			}
			if (!shown) shown = inFront();
			const nodes = accessibleNodes(pid);
			const captcha = findCaptcha(nodes);
			if (captcha) {
				changedSince = 0;
				challenged = attempts > 0;
				stuckSince = 0;
				// A covered or minimized Firefox shows no controls to judge it by.
				if (!inFront()) {
					captchaSince = 0;
					await timeout(1_000);
					continue;
				}
				captchaSince ||= Date.now();
				if (captcha.retry) {
					log('Firefox: DataDome wants another try.');
					await input.click(captcha.retry);
					captchaSince = 0;
					await timeout(3_000);
				} else if (captcha.slider) {
					log("Firefox: sliding DataDome's slider...");
					await input.drag(captcha.slider.from, captcha.slider.to);
					captchaSince = 0;
					await timeout(4_000);
				} else if (Date.now() - captchaSince > 30_000) {
					throw new SoundcloudBlockedError(
						`SoundCloud blocked this browser or network ("You have been blocked"), so the ${action} was not saved. Wait a while or use another network, then retry.`,
					);
				}
				await timeout(1_000);
				continue;
			}
			captchaSince = 0;
			const cookieReject = findCookieReject(nodes);
			if (
				cookieReject &&
				cookieTries < MAX_COOKIE_TRIES &&
				cookieRefusals < MAX_COOKIE_REFUSALS
			) {
				// The banner slides in; click once it has stopped.
				const settled = cookieReject.y === cookieRejectY;
				cookieRejectY = cookieReject.y;
				if (settled && inFront()) {
					if (await input.click(cookieReject, signal)) cookieTries++;
					else cookieRefusals++;
					await timeout(1_000);
				}
				await timeout(500);
				continue;
			}

			// The dialog hides the track's other controls until it is closed.
			const dialogClose =
				action === 'repost' ? null : findRepostDialogClose(nodes);
			if (dialogClose) {
				if (inFront()) await input.click(dialogClose, signal);
				await timeout(1_000);
				continue;
			}

			const row = engagementRow(nodes);
			// The caption dialog after a repost hides the Repost row.
			const loaded = row !== undefined || findRepostButton(nodes) !== null;
			if (loaded) {
				stuckSince = 0;
				pageRetries = 0;
			} else if (
				nodes.some((node) => node.role === 'document web' && visible(node))
			) {
				stuckSince ||= Date.now();
				const retryButton = findPageRetryButton(nodes);
				if (
					retryButton &&
					pageRetries < MAX_PAGE_RETRIES &&
					Date.now() - lastPageRetry > PAGE_RETRY_COOLDOWN_MS &&
					inFront()
				) {
					log('Firefox: SoundCloud showed a Retry button; clicking it.');
					await input.click(retryButton);
					pageRetries++;
					lastPageRetry = Date.now();
					stuckSince = Date.now();
					await timeout(2_000);
					continue;
				}
				const retryExhausted =
					retryButton !== null &&
					pageRetries >= MAX_PAGE_RETRIES &&
					Date.now() - lastPageRetry > PAGE_RETRY_COOLDOWN_MS;
				if (
					reloads < MAX_RELOADS &&
					(retryExhausted || Date.now() - stuckSince >= STUCK_RELOAD_MS)
				) {
					if (attempts > 0 && (await isDone(action))) {
						finish(`Firefox: SoundCloud ${action} saved.`);
						continue;
					}
					if (input.focusWindow(processTree(pid))) {
						reloads++;
						pageRetries = 0;
						stuckSince = 0;
						ready = false;
						await timeout(150);
						if (reloads === 1 && !trackUrl.includes('#')) {
							log('Firefox: SoundCloud track page stuck; re-navigating URL.');
							await input.pressKeys(['Control', 'l']);
							await timeout(200);
							await input.pressKeys(['Enter']);
						} else {
							log('Firefox: SoundCloud track page stuck; hard-reloading page.');
							await input.pressKeys(['Control', 'Shift', 'r']);
						}
						await timeout(3_000);
						continue;
					}
				}
			} else {
				stuckSince = 0;
				// Someone may have minimized Firefox; it then reports no positions.
				shown = false;
			}

			if (!ready) {
				if (loaded) {
					// Acting the moment the page loads looks automated; stay on the
					// track a few seconds first, like a listener.
					await timeout(4_000 + Math.random() * 4_000);
					ready = true;
				} else {
					await timeout(1_000);
				}
				continue;
			}
			if (!checked) {
				checked = true;
				if (await (action === 'comment' ? hasComment() : isDone(action))) {
					finish(`Firefox: the track already has the ${action}.`);
					continue;
				}
			}

			const control = loaded ? findTrackControl(nodes, action) : null;
			if (control) {
				missingSince = 0;
			} else if (row) {
				missingSince ||= Date.now();
				if (attempts === 0 && Date.now() - missingSince > CONTROL_MISSING_MS) {
					throw new Error(
						`The SoundCloud track page shows no ${action} control in Firefox.`,
					);
				}
			}
			if (control?.state === 'done') {
				// The button flips before SoundCloud answers; a rejected action
				// brings up the challenge within a few seconds.
				changedSince ||= Date.now();
				if (Date.now() - changedSince >= SETTLE_MS) {
					finish(`Firefox: SoundCloud ${action} saved.`);
					continue;
				}
			} else if (
				control?.state === 'todo' &&
				!(action === 'comment' && changedSince)
			) {
				changedSince = 0;
				// A second comment would post twice unless the first was turned down.
				const mayTry = attempts === 0 || action !== 'comment' || challenged;
				if (
					mayTry &&
					attempts < MAX_ATTEMPTS &&
					Date.now() - lastAttempt > ATTEMPT_GAP_MS
				) {
					// A challenge may still have let the first comment through.
					if (action === 'comment' && attempts > 0 && (await hasComment())) {
						finish(`Firefox: SoundCloud ${action} posted.`);
						continue;
					}
					// The API check above may have outlasted a cancel.
					throwIfCancelled();
					if (!inFront()) {
						await timeout(1_000);
						continue;
					}
					const scroll = row && scrollToward(nodes, control.at, row.doc);
					if (scroll && scrolls < MAX_SCROLLS) {
						scrolls++;
						await input.scroll(scroll.at, scroll.notches);
						// Let smooth scrolling settle before reading positions again.
						await timeout(700);
						continue;
					}
					if (!(await input.click(control.at, signal))) {
						throwIfCancelled();
						await timeout(1_000);
						continue;
					}
					if (action === 'comment') {
						await timeout(600);
						throwIfCancelled();
						// Without a window manager, a click does not focus Firefox.
						if (!input.focusWindow(processTree(pid))) {
							await timeout(1_000);
							continue;
						}
						// A turned-down comment can stay in the field.
						if (
							!(await input.pressKeys(['Control', 'a'])) ||
							!(await input.typeText(comment.trim(), signal))
						) {
							throwIfCancelled();
							throw new Error('Firefox could not type the comment.');
						}
						await timeout(400);
						throwIfCancelled();
						if (!(await input.pressKeys(['Enter']))) {
							throw new Error('Firefox could not send the comment.');
						}
						// The field just empties; only SoundCloud can confirm it, or
						// the absence of a challenge without the API.
						if (!apiIsDone) changedSince = Date.now();
					}
					attempts++;
					challenged = false;
					lastAttempt = Date.now();
					lastApiCheck = Date.now();
					log(`Firefox: did the ${action}.`);
				}
			} else if (action === 'comment' && changedSince) {
				if (Date.now() - changedSince >= SETTLE_MS) {
					finish(`Firefox: SoundCloud ${action} posted.`);
					continue;
				}
			}
			if (attempts > 0 && Date.now() - lastApiCheck > API_CHECK_MS) {
				lastApiCheck = Date.now();
				if (await isDone(action)) {
					finish(`Firefox: SoundCloud ${action} saved.`);
					continue;
				}
				const givenUp =
					action === 'comment' ? !challenged : attempts >= MAX_ATTEMPTS;
				if (givenUp && Date.now() - lastAttempt > 3 * ATTEMPT_GAP_MS) {
					throw new Error(`SoundCloud did not save the ${action} in Firefox.`);
				}
			}
			await timeout(1_000);
		}
	} finally {
		if (firefoxProcess) await stopFirefox(firefoxProcess);
		desktop.close();
		if (profile) await removeTemporaryProfile(profile);
	}
}
