import type { Frame, Page } from 'puppeteer-core';
import { captureBrowserDownload } from './downloadStream';
import { fillInputs, GateDownloader } from './gateDownloader';
import {
	completeSpotifyAuthorization,
	missingSpotifyCookiesError,
} from './spotifyAuth';
import { isNavigationError } from './utils';

const DG_EMAIL_INPUT =
	'section.gate-flow .email-capture-row input[type="email"]';
const DG_EMAIL_NEXT = 'section.gate-flow .email-capture-row button';
const DG_FLOW_ERROR = 'section.gate-flow .download-error';

type Pane =
	| 'email'
	| 'instagram'
	| 'soundcloud'
	| 'spotify'
	| 'spotify-oauth'
	| 'youtube'
	| 'finish'
	| 'download'
	| 'unknown';

/** A step that only opens a page in a popup and asks to confirm the visit. */
interface HonorStep {
	message: string;
	percent: number;
	gate: string;
	/** `data-gate-key` values of the step's open button. */
	gateKeys: string[];
	open: string;
	confirm: string;
	maxAttempts: number;
}

const HONOR_STEPS: Partial<Record<Pane, HonorStep>> = {
	spotify: {
		message: 'Handling DownloadGater Spotify step...',
		percent: 35,
		gate: 'sp',
		gateKeys: ['spotifyFollow', 'spotifyPlaylistFollow'],
		open: '^(follow|save|open).*spotify$',
		confirm: "^(i followed|i saved it|i opened it|i['’]?(?:ve)? done it)$",
		maxAttempts: 8,
	},
	// Several accounts are served one at a time.
	instagram: {
		message: 'Handling DownloadGater Instagram follows...',
		percent: 40,
		gate: 'ig',
		gateKeys: ['instagramFollow'],
		open: 'follow on instagram',
		confirm: '^(i followed|i opened it)$',
		maxAttempts: 8,
	},
	youtube: {
		message: 'Handling DownloadGater YouTube step...',
		percent: 50,
		gate: 'yt',
		gateKeys: ['youtubeSubscribe'],
		open: '^subscribe on youtube$',
		confirm: '^i subscribed$',
		maxAttempts: 4,
	},
};

/** The page shows no known step for a moment while it hydrates. */
const UNKNOWN_STEP_GRACE_MS = 15_000;

const soundcloudUrlError = (page: Page) =>
	new URL(page.url()).searchParams.get('soundcloud_error');

export class DownloadgaterDownloader extends GateDownloader {
	async downloadAudio(url: string): Promise<string | null> {
		console.log('Navigating to DownloadGater gate...');
		this.emitProgress(
			'handling_gates',
			'Navigating to DownloadGater gate...',
			25,
		);

		const page = await this.browser.newPage();
		try {
			await page.setViewport({ width: 1920, height: 1080 });
			// clickFreeDownload waits for the gate flow to open, which says more
			// than network idle and never waits on analytics.
			await page.goto(url, { waitUntil: 'domcontentloaded' });
			await this.clickFreeDownload(page);

			let soundcloudAttempted = false;
			let lastPane: Pane | null = null;
			let paneSince = 0;
			let deadline = Date.now() + 180_000;
			while (true) {
				const pane = await this.detectPane(page);
				if (pane === 'download') break;
				if (Date.now() >= deadline) {
					throw new Error(
						'DownloadGater download button never appeared after completing gates.',
					);
				}
				if (pane !== lastPane) {
					console.log('DownloadGater pane:', pane);
					lastPane = pane;
					paneSince = Date.now();
				}

				const honor = HONOR_STEPS[pane];
				if (honor) {
					this.emitProgress('handling_gates', honor.message, honor.percent, {
						currentGate: honor.gate,
					});
					await this.handleHonorStep(page, pane, honor);
				} else if (pane === 'email') {
					this.emitProgress(
						'handling_gates',
						'Submitting DownloadGater email...',
						30,
						{ currentGate: 'email' },
					);
					await this.handleEmailStep(page);
				} else if (pane === 'spotify-oauth') {
					this.emitProgress(
						'handling_gates',
						'Connecting Spotify on DownloadGater...',
						45,
						{ currentGate: 'sp' },
					);
					await this.handleSpotifyOauthStep(page);
				} else if (pane === 'soundcloud' && !soundcloudAttempted) {
					soundcloudAttempted = true;
					this.emitProgress(
						'handling_gates',
						'Connecting SoundCloud on DownloadGater...',
						55,
						{ currentGate: 'sc' },
					);
					await this.handleSoundcloudConnect(page);
				} else {
					if (pane === 'finish') {
						// Shown after OAuth, before Download file.
						await this.clickFinish(page);
					} else if (pane === 'soundcloud') {
						// Still hydrating unlock → Download file; do not re-click Connect.
						const urlError = soundcloudUrlError(page);
						if (urlError) {
							throw new Error(
								`DownloadGater SoundCloud unlock failed: ${urlError}`,
							);
						}
					} else if (Date.now() - paneSince > UNKNOWN_STEP_GRACE_MS) {
						const title = await page.evaluate(() =>
							document.querySelector('#gate-flow-title')?.textContent?.trim(),
						);
						if (title) {
							throw new Error(`Unsupported DownloadGater step: ${title}`);
						}
					}
					await this.wait(500);
					continue;
				}
				deadline = Date.now() + 180_000;
			}

			return await this.handleDownload(page);
		} finally {
			await page.close().catch(() => {});
		}
	}

	private async clickFreeDownload(page: Page) {
		// GatePage renders the CTA before React hydrates it, and a click before
		// hydration is ignored. Click until the gate flow opens.
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			const clicked = await page.evaluate(() => {
				const byClass = document.querySelector<HTMLButtonElement>(
					'button.download-button',
				);
				const button =
					byClass && !byClass.disabled
						? byClass
						: Array.from(document.querySelectorAll('button')).find(
								(btn) =>
									/free\s*download/i.test((btn.textContent || '').trim()) &&
									!btn.disabled,
							);
				button?.click();
				return !!button;
			});
			const opened = await page
				.waitForSelector('section.gate-flow', {
					timeout: clicked ? 1_500 : 250,
				})
				.then(
					() => true,
					() => false,
				);
			if (opened) return;
		}
		throw new Error(
			'DownloadGater FREE DOWNLOAD button did not open the gate.',
		);
	}

	/**
	 * Classifies the current unlock step from GatePage's markup: the title's
	 * `data-gate-platform` wordmark, honor-system buttons' `data-gate-key`, and
	 * the email capture row. OAuth steps (SoundCloud, Spotify) share the
	 * "Verified unlock" kicker, so it does not mean the gate is unlocked.
	 */
	private async detectPane(page: Page): Promise<Pane> {
		return page.evaluate((emailInput): Pane => {
			const buttons = Array.from(document.querySelectorAll('button'));
			const buttonText = (btn: Element) => (btn.textContent || '').trim();
			const hasButton = (pattern: RegExp) =>
				buttons.some((btn) => pattern.test(buttonText(btn)));

			if (hasButton(/^(download file|download zip)$/i)) return 'download';
			if (hasButton(/^finish$/i)) return 'finish';
			if (document.querySelector(emailInput)) return 'email';

			const heading = document.querySelector('#gate-flow-title');
			const wordmark = heading?.querySelector('[data-gate-platform]');
			const platform = wordmark?.getAttribute('data-gate-platform') ?? '';
			const title =
				wordmark?.getAttribute('aria-label') ||
				heading?.textContent?.trim() ||
				'';
			const gateKeys = buttons.map((btn) => btn.dataset.gateKey ?? '');

			if (
				hasButton(/connect\b.*\bspotify/i) ||
				(platform === 'spotify' &&
					!!document.querySelector('.spotify-action-list'))
			) {
				return 'spotify-oauth';
			}
			if (
				platform === 'soundcloud' ||
				hasButton(/connect.*soundcloud/i) ||
				(/^complete soundcloud$/i.test(title) &&
					!!document.querySelector('textarea'))
			) {
				return 'soundcloud';
			}
			if (
				platform === 'instagram' ||
				gateKeys.includes('instagramFollow') ||
				/instagram/i.test(title) ||
				hasButton(/follow on instagram/i)
			) {
				return 'instagram';
			}
			if (
				platform === 'spotify' ||
				gateKeys.some((key) => key.startsWith('spotify')) ||
				/spotify/i.test(title)
			) {
				return 'spotify';
			}
			if (platform === 'youtube' || gateKeys.includes('youtubeSubscribe')) {
				return 'youtube';
			}
			return 'unknown';
		}, DG_EMAIL_INPUT);
	}

	/**
	 * Opens the requested social page, waits for DownloadGater's confirmation,
	 * closes the popup, and confirms completion.
	 */
	private async handleHonorStep(page: Page, pane: Pane, step: HonorStep) {
		for (let attempt = 0; attempt < step.maxAttempts; attempt++) {
			if ((await this.detectPane(page)) !== pane) return;

			const pagesBefore = new Set(await this.browser.pages(true));
			const opened = await page.evaluate(
				(pattern, gateKeys) => {
					const actionPattern = new RegExp(pattern, 'i');
					// Multi-account steps label the button "Follow @name — 1 of 3".
					const btn = Array.from(
						document.querySelectorAll<HTMLButtonElement>('button'),
					).find(
						(el) =>
							!el.disabled &&
							(gateKeys.includes(el.dataset.gateKey ?? '') ||
								actionPattern.test((el.textContent || '').trim())),
					);
					btn?.click();
					return btn ? (btn.textContent || '').trim() : null;
				},
				step.open,
				step.gateKeys,
			);

			if (opened === null) {
				await this.wait(500);
				continue;
			}

			// The artist chooses the link, so its host can be any.
			let popup: Page | undefined;
			const popupDeadline = Date.now() + 8_000;
			while (Date.now() < popupDeadline) {
				popup = (await this.browser.pages(true)).find(
					(candidate) => candidate !== page && !pagesBefore.has(candidate),
				);
				if (popup && !['', 'about:blank'].includes(popup.url())) break;
				await this.wait(200);
			}
			if (!popup) {
				await this.wait(500);
				continue;
			}

			await page
				.waitForFunction(
					(pattern, gateKeys, clicked) => {
						const confirmPattern = new RegExp(pattern, 'i');
						const buttons = Array.from(
							document.querySelectorAll<HTMLButtonElement>('button'),
						);
						if (
							buttons.some(
								(el) =>
									confirmPattern.test((el.textContent || '').trim()) &&
									!el.disabled,
							)
						)
							return true;
						// Multi-account steps relabel the open button for the next account.
						const next = buttons.find((el) =>
							gateKeys.includes(el.dataset.gateKey ?? ''),
						);
						return (
							!!next &&
							!next.disabled &&
							(next.textContent || '').trim() !== clicked
						);
					},
					{ timeout: 8_000 },
					step.confirm,
					step.gateKeys,
					opened,
				)
				.catch(() => {});

			await popup.close().catch(() => {});

			const confirmed = await page.evaluate((pattern) => {
				const confirmPattern = new RegExp(pattern, 'i');
				const btn = Array.from(document.querySelectorAll('button')).find(
					(el) =>
						confirmPattern.test((el.textContent || '').trim()) &&
						!(el as HTMLButtonElement).disabled,
				) as HTMLButtonElement | undefined;
				btn?.click();
				return !!btn;
			}, step.confirm);

			await this.wait(confirmed ? 800 : 500);
		}
		if ((await this.detectPane(page)) !== pane) return;

		throw new Error(
			`DownloadGater ${pane} step did not advance. Allow popups and retry.`,
		);
	}

	/** "Email capture": one email field and a Next button that enables once valid. */
	private async handleEmailStep(page: Page) {
		if (!this.config.email) {
			throw new Error(
				'This DownloadGater gate requires an email. Set GATE_EMAIL in your .env file.',
			);
		}
		await page.evaluate(fillInputs, DG_EMAIL_INPUT, this.config.email);
		await page.waitForFunction(
			(selector) =>
				document.querySelector<HTMLButtonElement>(selector)?.disabled === false,
			{ timeout: 10_000 },
			DG_EMAIL_NEXT,
		);
		await page.$eval(DG_EMAIL_NEXT, (button) =>
			(button as HTMLButtonElement).click(),
		);
		const handle = await page.waitForFunction(
			(input, error) => {
				if (!document.querySelector(input)) return 'done';
				return document.querySelector(error)?.textContent?.trim() || false;
			},
			{ timeout: 30_000 },
			DG_EMAIL_INPUT,
			DG_FLOW_ERROR,
		);
		const outcome = await handle.jsonValue();
		await handle.dispose();
		if (outcome !== 'done') {
			throw new Error(`DownloadGater email capture failed: ${outcome}`);
		}
	}

	/**
	 * Spotify OAuth variant (`spotifyVerification` other than `visit`): the
	 * button starts Spotify login in this tab, DownloadGater follows the
	 * profiles and playlists server-side, then redirects back to the gate with
	 * `spotify_unlock=<token>` or `spotify_error=<code>`.
	 */
	private async handleSpotifyOauthStep(page: Page) {
		if (!this.hasSpotifyCookies) {
			throw missingSpotifyCookiesError('DownloadGater');
		}

		let unlocked = false;
		let spotifyError: string | null = null;
		const onNavigated = (frame: Frame) => {
			if (frame !== page.mainFrame()) return;
			const params = new URL(frame.url()).searchParams;
			unlocked ||= params.has('spotify_unlock');
			spotifyError = params.get('spotify_error') ?? spotifyError;
		};
		page.on('framenavigated', onNavigated);
		try {
			const clicked = await page.evaluate(() => {
				const btn = Array.from(
					document.querySelectorAll<HTMLButtonElement>('button'),
				).find((el) => /connect\b.*\bspotify/i.test(el.textContent || ''));
				if (!btn || btn.disabled) return false;
				btn.click();
				return true;
			});
			if (!clicked) {
				throw new Error('DownloadGater Spotify connect button not found.');
			}

			const authorization = await completeSpotifyAuthorization(
				this.browser,
				this.signal,
			);
			console.log(`DownloadGater: Spotify authorization ${authorization}`);

			const deadline = Date.now() + 60_000;
			while (Date.now() < deadline) {
				if (spotifyError) {
					throw new Error(
						`DownloadGater Spotify unlock failed: ${spotifyError}`,
					);
				}
				const onGate =
					!page.isClosed() &&
					/^\/g\//.test(new URL(page.url()).pathname) &&
					new URL(page.url()).hostname.endsWith('downloadgater.com');
				const pane = onGate
					? await this.detectPane(page).catch(() => null)
					: null;
				// GatePage hydrates lazily after the redirect; wait for a real step.
				if (pane && pane !== 'spotify-oauth' && pane !== 'unknown') return;
				if (
					pane === 'spotify-oauth' &&
					authorization === 'not_opened' &&
					!unlocked
				) {
					throw new Error(
						'DownloadGater did not open Spotify authorization. Review the gate in the remote browser.',
					);
				}
				await this.wait(500);
			}
			throw new Error(
				'DownloadGater did not unlock after Spotify authorization.',
			);
		} finally {
			page.off('framenavigated', onNavigated);
		}
	}

	private async clickFinish(page: Page) {
		await page.evaluate(() =>
			Array.from(document.querySelectorAll('button'))
				.find((button) => /^finish$/i.test((button.textContent || '').trim()))
				?.click(),
		);
	}

	private async handleSoundcloudConnect(page: Page) {
		const comment = this.config.comment.trim();
		const needsComment = await page.evaluate(() =>
			Boolean(document.querySelector('textarea')),
		);
		if (needsComment) {
			if (comment.length < 1) {
				throw new Error(
					'This DownloadGater gate requires SC_COMMENT before connecting SoundCloud.',
				);
			}
			await page.focus('textarea');
			await page.evaluate(fillInputs, 'textarea', comment);
			await this.wait(300);
		}

		const clicked = await page.evaluate(() => {
			// "Connect & Follow on Spotify" is the Spotify step, not this one.
			const btn = Array.from(document.querySelectorAll('button')).find((el) => {
				const text = el.textContent || '';
				return (
					/connect.*soundcloud/i.test(text) ||
					(/connect & (follow|repost)/i.test(text) && !/spotify/i.test(text))
				);
			}) as HTMLButtonElement | undefined;
			if (!btn || btn.disabled) return false;
			btn.click();
			return true;
		});
		if (!clicked) {
			throw new Error('DownloadGater SoundCloud connect button not found.');
		}

		// OAuth normally runs in this tab. Never navigate it away from the callback
		// endpoint; that drops the unlock token.
		await this.approveSoundcloudOauth('DownloadGater', async () => {
			if (!/^https:\/\/(www\.)?downloadgater\.com\/(?!api\/)/i.test(page.url()))
				return false;
			const error = soundcloudUrlError(page);
			if (error) {
				throw new Error(`DownloadGater SoundCloud unlock failed: ${error}`);
			}
			return this.soundcloudStepDone(page).catch((error) => {
				if (isNavigationError(error)) return false;
				throw error;
			});
		});
	}

	/** Whether the gate went on after the SoundCloud step. */
	private async soundcloudStepDone(page: Page): Promise<boolean> {
		const pane = await this.detectPane(page);
		// Unlock query is present briefly, then stripped into localStorage by the SPA.
		if (/[?&]unlock=/i.test(page.url())) {
			await this.wait(1_500);
			return true;
		}
		if (pane === 'soundcloud' || pane === 'unknown') return false;
		await this.wait(500);
		return true;
	}

	private async handleDownload(page: Page): Promise<string> {
		this.emitProgress(
			'handling_gates',
			'Preparing DownloadGater download...',
			75,
		);

		return captureBrowserDownload(page, {
			label: 'DownloadGater',
			click: () =>
				page.evaluate(() =>
					Array.from(document.querySelectorAll('button'))
						.find((button) =>
							/^(download file|download zip)$/i.test(
								(button.textContent || '').trim(),
							),
						)
						?.click(),
				),
			signal: this.signal,
			onProgress: this.progressCallback,
			// The server may have to build a ZIP first.
			startTimeoutMs: 5 * 60_000,
		});
	}
}
