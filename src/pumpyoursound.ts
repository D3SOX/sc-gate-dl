import type { Page } from 'puppeteer-core';
import type { BandcampGateOptions } from './bandcampGate';
import { urlLooksLikeDirectDownload } from './directLinkRules';
import { GateDownloader } from './gateDownloader';
import { safeFetch, safeFetchFollowing } from './safeOutboundUrl';
import {
	completeSpotifyAuthorization,
	findSpotifyAuthorizePage,
	missingSpotifyCookiesError,
} from './spotifyAuth';
import {
	CHROME_USER_AGENT,
	envFlag,
	errorMessage,
	isBandcampUrl,
	isNavigationError,
	trimExtractedUrl,
} from './utils';

const SPOTIFY_FOLLOW_LINK = 'a[href*="/auth/spotify-follow/"]';

/**
 * What the gate page never needs: pictures, video, fonts and analytics.
 * `document.readyState === 'complete'`, which every step waits for, also waits
 * for every image, so skipping them makes each step's page ready sooner.
 * Cookiebot, jQuery, require.js and the social SDKs stay allowed.
 */
export const PUMPYOURSOUND_BLOCKED_URLS = [
	'*.png',
	'*.jpg',
	'*.jpeg',
	'*.gif',
	'*.webp',
	'*.avif',
	'*.svg',
	'*.ico',
	'*.mp4',
	'*.webm',
	'*.mp3',
	'*.woff',
	'*.woff2',
	'*.ttf',
	'*.otf',
	'*google-analytics.com*',
	'*doubleclick.net*',
	'*googlesyndication.com*',
	'*hotjar.com*',
];

/** `SC_GATE_DL_PYS_FAST=false` loads the gate page in full. */
export function pumpyoursoundFastPages(
	env: Record<string, string | undefined> = process.env,
): boolean {
	return envFlag(env.SC_GATE_DL_PYS_FAST, true);
}

type PumpyoursoundStep = {
	kind: string;
	done: boolean;
	/** `id` of the step's `<li>`, e.g. `facebook_follow` or `facebook_share`. */
	slot: string | null;
};

/**
 * Honor-system confirm links, keyed by step kind (or `<li>` id for the two
 * Facebook steps). The page always contains the share confirm link inside
 * `#facebook-share-modal`, even when the gate has no Facebook share step.
 */
const MARK_COMPLETE_SELECTORS = new Map([
	['instagram', '[data-href*="/auth/instagram-follow/"]'],
	['youtube', 'a[href*="/auth/youtube-follow/"]'],
	// Like is either an `/auth/facebook-like/` AJAX link on the button or the
	// "Continue & Close" link of the like modal.
	[
		'facebook_follow',
		'#facebook_follow [data-href*="/auth/facebook-like/"], a[href*="do=markFacebookStepAsComplete"]:not([href*="type=share"])',
	],
	[
		'facebook_share',
		'a[href*="do=markFacebookStepAsComplete"][href*="type=share"]',
	],
]);

function pumpyoursoundMarkCompleteSelector(
	step: PumpyoursoundStep,
): string | null {
	const key = step.kind === 'facebook' ? step.slot : step.kind;
	return (key && MARK_COMPLETE_SELECTORS.get(key)) || null;
}

const GOOGLE_DOC_RE = /^https:\/\/docs\.google\.com\/document\/d\/([\w-]+)/i;
const MEDIAFIRE_FILE_RE =
	/^https?:\/\/(?:www\.)?mediafire\.com\/(?:file|download)\//i;

/** First link in a Google Doc's text that points at a file or file host. */
export function findFileLinkInText(text: string): string | null {
	for (const match of text.matchAll(/https?:\/\/[^\s<>"']+/g)) {
		const link = trimExtractedUrl(match[0]);
		try {
			if (
				MEDIAFIRE_FILE_RE.test(link) ||
				isBandcampUrl(link) ||
				urlLooksLikeDirectDownload(new URL(link))
			) {
				return link;
			}
		} catch {
			// not a URL
		}
	}
	return null;
}

/** The direct `downloadNNNN.mediafire.com` URL behind a MediaFire file page. */
export function findMediafireDirectUrl(html: string): string | null {
	return (
		html.match(/https:\/\/download\d*\.mediafire\.com\/[^\s"'<>]+/)?.[0] ?? null
	);
}

/** Like the direct downloader, checks every redirect hop against private hosts. */
async function fetchText(url: string, cancel: AbortSignal): Promise<string> {
	const signal = AbortSignal.any([cancel, AbortSignal.timeout(30_000)]);
	const { response } = await safeFetchFollowing(url, (hopUrl) =>
		safeFetch(hopUrl, { headers: { 'User-Agent': CHROME_USER_AGENT }, signal }),
	);
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Fetching ${url} failed (${response.status})`);
	}
	return response.text();
}

/**
 * MediaFire answers a deleted file, or a link with a wrong file key, with a
 * 404 (`error.php?errno=320`), whatever the name part of the link says.
 */
async function readMediafirePage(
	url: string,
	read: (url: string) => Promise<string>,
): Promise<string> {
	try {
		return await read(url);
	} catch (error) {
		if (error instanceof Error && /\(404\)$/.test(error.message)) {
			throw new Error(
				`MediaFire no longer has the file this gate links (HTTP 404), so the uploader probably deleted it: ${url}`,
			);
		}
		throw error;
	}
}

/**
 * Some fangates link a Google Doc (with the real link inside) or a MediaFire
 * page instead of the file. Follows those to something the downloaders take.
 */
export async function resolvePumpyoursoundFileLink(
	url: string,
	read: (url: string) => Promise<string>,
): Promise<string> {
	let current = url;
	for (let hop = 0; hop < 3; hop++) {
		const docId = current.match(GOOGLE_DOC_RE)?.[1];
		if (docId) {
			const text = await read(
				`https://docs.google.com/document/d/${docId}/export?format=txt`,
			);
			const link = findFileLinkInText(text);
			if (!link) {
				throw new Error(
					`PumpYourSound download link is a Google Doc without a file link: ${current}`,
				);
			}
			console.log(`PumpYourSound: Google Doc links ${link}`);
			current = link;
			continue;
		}
		if (MEDIAFIRE_FILE_RE.test(current)) {
			const direct = findMediafireDirectUrl(
				await readMediafirePage(current, read),
			);
			if (!direct) {
				throw new Error(
					`PumpYourSound download link is a MediaFire page without a download link: ${current}`,
				);
			}
			return direct;
		}
		return current;
	}
	return current;
}

function isFacebookUrl(url: string): boolean {
	try {
		return /(^|\.)facebook\.com$/i.test(new URL(url).hostname);
	} catch {
		return false;
	}
}

/**
 * PumpYourSound fangate downloader.
 *
 * Flow (from live repro):
 * 1. Complete SC Follow via SC.connect popup → Allow →
 *    `/?do=mySoundcloud*` → `/auth/soundcloud-events/`
 * 2. Mark Instagram/YouTube/Facebook like/share via their honor-system
 *    confirm links (`/auth/...` or `?do=markFacebookStepAsComplete`)
 * 3. Spotify Follow via same-tab Spotify OAuth (`/auth/spotify-follow/`)
 * 4. Optional SC comment via `/auth/sc-comment/`
 * 5. POST free-download form → 303 `/fangate/download/{id}?downloadLink=...`
 * 6. Fetch `downloadLink` / `data-redirect-link` (Google Doc and MediaFire
 *    links resolved first) via DirectDownloader, or hand Bandcamp links to
 *    BandcampGateDownloader
 *
 * Every step waits for the page's late-bound handlers (`#preloader` hidden).
 */
export class PumpyoursoundDownloader extends GateDownloader {
	async downloadAudio(
		url: string,
		options: BandcampGateOptions = {},
	): Promise<string | null> {
		console.log('Navigating to PumpYourSound gate...');
		this.emitProgress(
			'handling_gates',
			'Navigating to PumpYourSound gate...',
			25,
		);

		const page = await this.browser.newPage();
		try {
			await page.setViewport({ width: 1920, height: 1080 });
			const blocking = pumpyoursoundFastPages()
				? await this.blockHeavyAssets(page)
				: null;
			await page.goto(url, {
				waitUntil: 'domcontentloaded',
				timeout: 60_000,
			});
			// The steps wait for the page's own scripts (waitForGateReady), which
			// says more than network idle and never waits on analytics.
			await this.waitForGateReady(page);
			await this.dismissOverlays(page);
			await this.completeGateSteps(page);

			const downloadLink = await this.submitAndReadDownloadLink(page);
			console.log(`PumpYourSound: download link ${downloadLink}`);
			const fileUrl = await resolvePumpyoursoundFileLink(downloadLink, (link) =>
				fetchText(link, this.signal),
			);
			if (isBandcampUrl(fileUrl)) {
				// The download page redirects to the link itself after a countdown,
				// which would race the Bandcamp navigation.
				await page.goto('about:blank').catch(() => {});
				// Bandcamp's own pages load in full.
				await blocking
					?.send('Network.setBlockedURLs', { urls: [] })
					.catch(() => {});
				return await this.downloadFromBandcamp(page, fileUrl, options);
			}
			this.emitProgress(
				'handling_gates',
				'Downloading PumpYourSound file...',
				80,
			);

			return await this.downloadFile(fileUrl);
		} finally {
			await page.close().catch(() => {});
		}
	}

	/**
	 * Blocks pictures, fonts, video and analytics on the gate tab only (popups
	 * and Bandcamp load in full). Chrome drops them itself, without the
	 * per-request round trip of request interception.
	 */
	private async blockHeavyAssets(page: Page) {
		try {
			const session = await page.createCDPSession();
			await session.send('Network.enable');
			await session.send('Network.setBlockedURLs', {
				urls: PUMPYOURSOUND_BLOCKED_URLS,
			});
			return session;
		} catch (error) {
			console.log(
				`PumpYourSound: loading the page in full (${errorMessage(error)})`,
			);
			return null;
		}
	}

	private async dismissOverlays(page: Page) {
		await page.evaluate(() => {
			document
				.querySelector<HTMLElement>(
					'#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll, #CybotCookiebotDialogBodyButtonAccept',
				)
				?.click();
			for (const btn of document.querySelectorAll('button')) {
				if (/^no$/i.test((btn.textContent || '').trim())) {
					btn.click();
				}
			}
		});
		await this.wait(400);
	}

	private async completeGateSteps(page: Page) {
		for (let loop = 0; loop < 14; loop++) {
			await this.waitForGateReady(page);
			const status = await this.readStepStatus(page);
			console.log('PumpYourSound steps:', status);

			if (status.every((s) => s.done)) {
				return;
			}

			const needSc = status.some((s) => s.kind === 'soundcloud' && !s.done);
			const needComment = status.some((s) => s.kind === 'comment' && !s.done);
			const needSpotify = status.some((s) => s.kind === 'spotify' && !s.done);
			// Twitter is listed on some fangates but has no mark-complete control yet —
			// leave it out so it surfaces as unsupported instead of a false social miss.
			const socialIndex = status.findIndex(
				(s) =>
					(s.kind === 'instagram' ||
						s.kind === 'facebook' ||
						s.kind === 'youtube') &&
					!s.done,
			);

			if (needSc) {
				this.emitProgress(
					'handling_gates',
					'Connecting SoundCloud on PumpYourSound...',
					40,
					{ currentGate: 'sc' },
				);
				await this.handleSoundcloudFollow(page);
				continue;
			}

			const social = status[socialIndex];
			if (social) {
				this.emitProgress(
					'handling_gates',
					'Handling PumpYourSound social step...',
					55,
					{ currentGate: 'social' },
				);
				await this.handleSocialMarkComplete(page, social, socialIndex);
				continue;
			}

			if (needSpotify) {
				this.emitProgress(
					'handling_gates',
					'Following on Spotify for PumpYourSound...',
					60,
					{ currentGate: 'sp' },
				);
				await this.handleSpotifyFollow(page);
				continue;
			}

			if (needComment) {
				this.emitProgress(
					'handling_gates',
					'Sending SoundCloud comment on PumpYourSound...',
					65,
					{ currentGate: 'sc' },
				);
				await this.handleComment(page);
				continue;
			}

			throw new Error(
				`Unsupported PumpYourSound gate steps: ${status
					.filter((s) => !s.done)
					.map((s) => s.kind)
					.join(', ')}`,
			);
		}

		throw new Error(
			'PumpYourSound gate steps did not complete in time. Check SoundCloud login / Allow OAuth.',
		);
	}

	/**
	 * The site binds its click handlers (social AJAX, SC.connect, nette) late,
	 * via require.js, and hides `#preloader` once that's done and again after
	 * every nette request. Clicks before that only open the social popup.
	 */
	private async waitForGateReady(page: Page) {
		await page
			.waitForFunction(
				() => {
					const preloader = document.querySelector('#preloader');
					// Steps are server-rendered, so an email-only gate has none to wait for.
					return (
						document.readyState === 'complete' &&
						(!preloader || getComputedStyle(preloader).display === 'none')
					);
				},
				{ timeout: 30_000 },
			)
			.catch(() => {
				console.log(
					'PumpYourSound: page scripts not ready after 30s, continuing',
				);
			});
	}

	private async readStepStatus(page: Page): Promise<PumpyoursoundStep[]> {
		return page.evaluate(() => {
			return Array.from(document.querySelectorAll('.fangateStep')).map((el) => {
				const cls = el.className;
				const kind =
					cls.match(/fangateStep--([a-z]+)/i)?.[1]?.toLowerCase() || 'unknown';
				return {
					kind,
					done: el.classList.contains('done'),
					slot: el.closest('li')?.id || null,
				};
			});
		});
	}

	/**
	 * `/auth/spotify-follow/` redirects the gate tab to Spotify's consent page;
	 * the callback follows the artist and redirects back to the fangate.
	 */
	private async handleSpotifyFollow(page: Page) {
		if (!this.hasSpotifyCookies) {
			throw missingSpotifyCookiesError('PumpYourSound');
		}
		const href = await page
			.$eval(SPOTIFY_FOLLOW_LINK, (a) => (a as HTMLAnchorElement).href)
			.catch(() => null);
		if (!href) {
			throw new Error('PumpYourSound Spotify Follow link not found.');
		}
		await page.goto(href, { waitUntil: 'domcontentloaded', timeout: 60_000 });
		if (await findSpotifyAuthorizePage(this.browser)) {
			const result = await completeSpotifyAuthorization(
				this.browser,
				this.signal,
			);
			console.log(`PumpYourSound: Spotify authorization ${result}`);
		}
		await page.waitForFunction(
			() =>
				/(^|\.)pumpyoursound\.com$/.test(location.hostname) &&
				!location.pathname.startsWith('/auth/') &&
				!!document.querySelector('.fangateStep'),
			{ timeout: 60_000 },
		);
		const done = await page.$('.fangateStep--spotify.done');
		if (!done) {
			throw new Error(
				`PumpYourSound Spotify step is still incomplete after Spotify authorization (back on ${page.url()}).`,
			);
		}
		await done.dispose();
		console.log('PumpYourSound: spotify step marked done');
	}

	private async handleSoundcloudFollow(page: Page) {
		const clicked = await page.evaluate(() => {
			const el = document.querySelector<HTMLElement>(
				'.socBtn__soundcloud.sn-connect-with-soundcloud',
			);
			if (!el) return false;
			el.click();
			return true;
		});
		if (!clicked) {
			throw new Error('PumpYourSound SoundCloud Follow button not found.');
		}
		await this.completeSoundcloudOauth(page, 'soundcloud');
	}

	private async handleComment(page: Page) {
		const comment = this.config.comment.trim();
		if (comment.length < 2) {
			throw new Error(
				'This PumpYourSound gate requires SC_COMMENT (at least 2 characters).',
			);
		}

		await page.evaluate((text) => {
			const input = document.querySelector<HTMLInputElement>(
				'input[name="fangate_comment"], input.fangatex__icomment',
			);
			if (!input) {
				throw new Error('PumpYourSound comment input not found.');
			}
			input.value = text;
			input.dispatchEvent(new Event('input', { bubbles: true }));
			input.dispatchEvent(new Event('change', { bubbles: true }));
			const send = document.querySelector<HTMLElement>('#fangate-send-comment');
			if (!send) {
				throw new Error('PumpYourSound comment send button not found.');
			}
			const href = send.getAttribute('data-href');
			if (href) {
				const u = new URL(href, location.origin);
				u.searchParams.set('text', text);
				send.setAttribute('data-href', `${u.pathname}${u.search}`);
			}
			send.click();
		}, comment);

		await this.completeSoundcloudOauth(page, 'comment');
	}

	/** Approves SoundCloud's page until the gate marks its step done. */
	private completeSoundcloudOauth(
		gatePage: Page,
		step: 'soundcloud' | 'comment',
	): Promise<void> {
		return this.approveSoundcloudOauth('PumpYourSound', async () => {
			if (gatePage.isClosed()) {
				throw new Error(
					'PumpYourSound gate tab closed during SoundCloud OAuth.',
				);
			}
			return gatePage
				.evaluate(
					(step) => !!document.querySelector(`.fangateStep--${step}.done`),
					step,
				)
				.catch(() => false);
		});
	}

	/**
	 * Clicks the step's own confirm link (the site's jQuery/nette handlers send
	 * the AJAX request) and waits until that step shows `.done`.
	 */
	private async handleSocialMarkComplete(
		page: Page,
		step: PumpyoursoundStep,
		index: number,
	) {
		const label = step.slot ?? step.kind;
		const selector = pumpyoursoundMarkCompleteSelector(step);
		const href = selector
			? await page.evaluate((sel) => {
					const el = document.querySelector<HTMLElement>(sel);
					if (!el) return null;
					el.click();
					return el.getAttribute('data-href') || el.getAttribute('href');
				}, selector)
			: null;
		if (!href) {
			throw new Error(
				`PumpYourSound ${label} step is incomplete but no mark-complete control was found.`,
			);
		}
		console.log('PumpYourSound social mark-complete:', href);
		await this.waitForStepDone(page, index, label);
		for (const p of await this.browser.pages(true)) {
			if (p === page || p.isClosed()) continue;
			if (/instagram\.com|youtube\.com|facebook\.com/i.test(p.url())) {
				await p.close().catch(() => {});
			}
		}
	}

	/** Waits for step `index` to show `.done`, reloading once if it does not. */
	private async waitForStepDone(page: Page, index: number, label: string) {
		for (const reload of [false, true]) {
			if (reload) {
				await page
					.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 })
					.catch(() => {});
			}
			const deadline = Date.now() + 10_000;
			while (Date.now() < deadline) {
				if (isFacebookUrl(page.url())) {
					throw new Error(
						`PumpYourSound ${label} step redirected to Facebook sign-in, which is not supported.`,
					);
				}
				const done = await page
					.evaluate(
						(i) =>
							document
								.querySelectorAll('.fangateStep')
								[i]?.classList.contains('done') ?? false,
						index,
					)
					.catch(() => false);
				if (done) return;
				await this.wait(400);
			}
		}
		throw new Error(
			`PumpYourSound ${label} step did not complete after clicking its mark-complete control.`,
		);
	}

	private async submitAndReadDownloadLink(page: Page): Promise<string> {
		this.emitProgress(
			'handling_gates',
			'Submitting PumpYourSound download...',
			75,
		);

		const emailRequired = await page.$('#frm-freeDownloadForm-email');
		if (emailRequired) {
			const email = this.config.email?.trim();
			if (!email) {
				throw new Error(
					'This PumpYourSound gate requires an email. Set GATE_EMAIL in your .env file.',
				);
			}
			await page.evaluate((value) => {
				const modalToggle = document.querySelector<HTMLElement>(
					'a[href="#confirm-email-subscription"]',
				);
				modalToggle?.click();
				const input = document.querySelector<HTMLInputElement>(
					'#frm-freeDownloadForm-email',
				);
				if (input) {
					input.value = value;
					input.dispatchEvent(new Event('input', { bubbles: true }));
				}
			}, email);
			await this.wait(400);
		}

		console.log('PumpYourSound: submitting the download form...');
		const navigation = page
			.waitForNavigation({
				waitUntil: 'domcontentloaded',
				timeout: 60_000,
			})
			.catch(() => null);

		try {
			await page.evaluate(() => {
				const submit = document.querySelector<HTMLInputElement>(
					'#frm-freeDownloadForm input[type="submit"][name="send"]',
				);
				if (submit) {
					submit.click();
					return;
				}
				document
					.querySelector<HTMLFormElement>('#frm-freeDownloadForm')
					?.requestSubmit();
			});
		} catch (error) {
			if (!isNavigationError(error)) throw error;
			// Form submit navigated away — expected.
		}

		await navigation;
		console.log(
			`PumpYourSound: waiting for the download link on ${page.url()}`,
		);

		const deadline = Date.now() + 60_000;
		while (Date.now() < deadline) {
			const link =
				new URL(page.url()).searchParams.get('downloadLink') ||
				(await page
					.$eval('.fangateDownload', (el) =>
						el.getAttribute('data-redirect-link'),
					)
					.catch(() => null));
			if (link) return link;
			await this.wait(400);
			if (page.isClosed()) {
				throw new Error(
					'The PumpYourSound tab was closed before the download link appeared.',
				);
			}
		}

		throw new Error(
			'PumpYourSound download page never exposed a downloadLink after form submit. Incomplete gate steps?',
		);
	}
}
