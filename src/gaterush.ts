import {
	type ElementHandle,
	type HTTPRequest,
	type HTTPResponse,
	type Page,
	TimeoutError,
} from 'puppeteer-core';
import type { BandcampGateOptions } from './bandcampGate';
import { captureBrowserDownload } from './downloadStream';
import { fillInputs, GateDownloader } from './gateDownloader';
import * as Selectors from './selectors';
import { visitSocialPopup } from './socialPopup';
import {
	clickSoundcloudAllow,
	findSoundcloudAuthorizePage,
	isSoundcloudHost,
	saveSoundcloudLogin,
} from './soundcloudLogin';
import { errorMessage, resolveGateUrlOrFollow } from './utils';

/** Spotify follow step: honor-system open + confirm, like Instagram. */
const GATERUSH_SPOTIFY_BUTTON = `${Selectors.GATERUSH_STEP} :is(.list-btn.svc-spotify, .btn-spotify[data-open])`;

const FOLLOW_STEPS = {
	instagram: {
		label: 'Instagram',
		gate: 'ig',
		percent: 60,
		buttons: Selectors.GATERUSH_IG_ACCOUNT_BUTTON,
	},
	spotify: {
		label: 'Spotify',
		gate: 'sp',
		percent: 70,
		buttons: GATERUSH_SPOTIFY_BUTTON,
	},
} as const;

export class GaterushDownloader extends GateDownloader {
	private downloadOptions: BandcampGateOptions = {};

	async downloadAudio(
		url: string,
		options: BandcampGateOptions = {},
	): Promise<string | null> {
		this.downloadOptions = options;
		console.log('Navigating to GateRush gate...');
		this.emitProgress('handling_gates', 'Navigating to GateRush gate...', 25);

		const page = await this.browser.newPage();
		try {
			await page.setViewport({ width: 1920, height: 1080 });
			await this.declineAdCookies(page);
			await page.goto(url, { waitUntil: 'domcontentloaded' });
			while (true) {
				const next = await page.waitForFunction(
					(selectors) => {
						const download = document.querySelector(selectors.download);
						if (download?.classList.contains('ready')) return 'download';
						const step = document.querySelector(selectors.step);
						if (!step) return false;
						const skip = step.querySelector('[data-skip]');
						if (skip instanceof HTMLElement && skip.checkVisibility())
							return 'skip';
						if (step.querySelector(selectors.email)) return 'email';
						if (document.querySelector(selectors.soundcloud))
							return 'soundcloud';
						if (document.querySelector(selectors.instagram)) return 'instagram';
						if (document.querySelector(selectors.spotify)) return 'spotify';
						return 'unsupported';
					},
					{ timeout: 60_000 },
					{
						download: Selectors.GATERUSH_DOWNLOAD_BUTTON,
						step: Selectors.GATERUSH_STEP,
						email: Selectors.GATERUSH_EMAIL_INPUT,
						soundcloud: Selectors.GATERUSH_SC_CONNECT,
						instagram: Selectors.GATERUSH_IG_ACCOUNT_BUTTON,
						spotify: GATERUSH_SPOTIFY_BUTTON,
					},
				);
				const step = await next.jsonValue();
				await next.dispose();
				if (step === 'download') break;

				if (step === 'skip') {
					await this.skipStep(page);
				} else if (step === 'email') {
					this.emitProgress(
						'handling_gates',
						'Submitting GateRush email...',
						30,
						{
							currentGate: 'email',
						},
					);
					await this.handleEmail(page);
				} else if (step === 'soundcloud') {
					this.emitProgress(
						'handling_gates',
						'Connecting SoundCloud on GateRush...',
						45,
						{ currentGate: 'sc' },
					);
					await this.handleSoundcloudConnect(page);
				} else if (step === 'instagram' || step === 'spotify') {
					const { label, gate, percent } = FOLLOW_STEPS[step];
					this.emitProgress(
						'handling_gates',
						`Handling GateRush ${label} follows...`,
						percent,
						{ currentGate: gate },
					);
					await this.handleFollowStep(page, step);
				} else {
					const title = await page.$eval(
						`${Selectors.GATERUSH_STEP} .step-title`,
						(el) => el.textContent?.trim(),
					);
					throw new Error(`Unsupported GateRush step: ${title || 'unknown'}`);
				}
			}

			return await this.handleDownload(page);
		} finally {
			await page.close().catch(() => {});
		}
	}

	/** The gate owner allowed skipping this step; the server does not require it. */
	private async skipStep(page: Page) {
		const step = await page.$(Selectors.GATERUSH_STEP);
		if (!step) return;
		try {
			await page.$eval(Selectors.GATERUSH_SKIP_BUTTON, (button) =>
				(button as HTMLButtonElement).click(),
			);
			await this.stepClosed(page, step, 10_000);
		} finally {
			await step.dispose();
		}
	}

	private stepClosed(
		page: Page,
		step: ElementHandle<Element>,
		timeoutMs: number,
	) {
		return page.waitForFunction(
			(element) =>
				!element.isConnected ||
				element.getAttribute('data-state') !== 'current',
			{ timeout: timeoutMs },
			step,
		);
	}

	/**
	 * GateRush loads its ad pixels unless the visitor declined them; its
	 * cookie dialog only opens on request, so store that choice up front.
	 */
	private async declineAdCookies(page: Page) {
		await page.evaluateOnNewDocument(() => {
			if (!location.hostname.endsWith('gaterush.me')) return;
			localStorage.setItem(
				'cookiePreferences',
				JSON.stringify({ necessary: true, advertisement: false }),
			);
		});
	}

	private async handleEmail(page: Page) {
		const nameInput = await page.$(Selectors.GATERUSH_NAME_INPUT);
		if (nameInput) {
			if (!this.config.name) {
				throw new Error(
					'This GateRush gate requires a name. Set GATE_NAME in your .env file.',
				);
			}
			await page.evaluate(
				fillInputs,
				Selectors.GATERUSH_NAME_INPUT,
				this.config.name,
			);
		}

		if (!this.config.email) {
			throw new Error(
				'This GateRush gate requires an email. Set GATE_EMAIL in your .env file.',
			);
		}
		await page.evaluate(
			fillInputs,
			Selectors.GATERUSH_EMAIL_INPUT,
			this.config.email,
		);

		// Humanized pointer clicks can miss this button on the redesigned layout.
		await page.$eval(Selectors.GATERUSH_EMAIL_SUBMIT, (button) =>
			(button as HTMLButtonElement).click(),
		);

		await page.waitForFunction(
			(selector) => {
				// The button leaves the selector once its step is done.
				const btn = document.querySelector<HTMLButtonElement>(selector);
				return !btn?.disabled;
			},
			{ timeout: 30_000 },
			Selectors.GATERUSH_EMAIL_SUBMIT,
		);

		if (await page.$(Selectors.GATERUSH_EMAIL_SUBMIT)) {
			throw new Error('GateRush email step did not complete');
		}
	}

	private async handleSoundcloudConnect(page: Page) {
		const commentInput = await page.$(Selectors.GATERUSH_COMMENT_INPUT);
		if (commentInput) {
			if (!this.config.comment.trim()) {
				throw new Error(
					'SC_COMMENT is required for GateRush SoundCloud connect.',
				);
			}
			await page.evaluate(
				fillInputs,
				Selectors.GATERUSH_COMMENT_INPUT,
				this.config.comment,
			);
			await this.wait(200);
		}

		await page.waitForFunction(
			(selector) => {
				const btn = document.querySelector<HTMLButtonElement>(selector);
				return !!btn && !btn.disabled;
			},
			{},
			Selectors.GATERUSH_SC_CONNECT,
		);

		// Single DOM click — page.click() can double-fire under CloakBrowser humanize.
		await page.evaluate((selector) => {
			document.querySelector<HTMLButtonElement>(selector)?.click();
		}, Selectors.GATERUSH_SC_CONNECT);

		await this.completeSoundcloudOauth(page);
	}

	/**
	 * Wait for SoundCloud authorize + #submit_approval, approve it, then wait for
	 * GateRush to mark the SoundCloud step complete. Never force-closes Allow.
	 */
	private async completeSoundcloudOauth(gatePage: Page) {
		const startedAt = Date.now();
		let deadline = Date.now() + 120_000;
		let lastAllowAt = 0;
		let retryAfterLogin = false;
		let retriedAfterLogin = false;

		while (Date.now() < deadline) {
			if (!gatePage.isClosed()) {
				const gateDone = await gatePage
					.evaluate(
						(connect) =>
							!!document.querySelector('#stepStage .step-row') &&
							!document.querySelector(connect),
						Selectors.GATERUSH_SC_CONNECT,
					)
					.catch(() => false);
				if (gateDone) {
					await saveSoundcloudLogin(gatePage.browserContext());
					console.log('GateRush: SoundCloud step marked completed.');
					return;
				}
			}

			for (const candidate of await this.browser.pages(true)) {
				if (!(await this.waitForSoundcloudLogin(candidate))) continue;
				// GateRush stops watching its popup after 60 seconds, even while
				// the user is still signing in. Finish that popup before retrying.
				retryAfterLogin =
					!retriedAfterLogin && Date.now() - startedAt >= 60_000;
				deadline = Date.now() + 120_000;
				break;
			}

			// Retry Allow only when the form is still up a while later.
			if (lastAllowAt === 0 || Date.now() - lastAllowAt > 4_000) {
				const authorizePage = await findSoundcloudAuthorizePage(this.browser);
				if (authorizePage && (await clickSoundcloudAllow(authorizePage))) {
					console.log('GateRush: clicked SoundCloud Allow');
					lastAllowAt = Date.now();
					continue;
				}
			}

			if (retryAfterLogin) {
				const oauthOpen = (await this.browser.pages(true)).some(
					(candidate) =>
						!candidate.isClosed() &&
						candidate !== gatePage &&
						(isSoundcloudHost(candidate.url()) ||
							candidate.url().includes('/callback/soundcloud')),
				);
				if (!oauthOpen) {
					const retried = await gatePage.$$eval(
						Selectors.GATERUSH_SC_CONNECT,
						(buttons) => {
							const button = buttons[0] as HTMLButtonElement | undefined;
							if (!button) return false;
							button.click();
							return true;
						},
					);
					if (retried) {
						retryAfterLogin = false;
						retriedAfterLogin = true;
						lastAllowAt = 0;
						deadline = Date.now() + 120_000;
						continue;
					}
				}
			}

			await this.wait(400);
		}

		// Their query strings can hold OAuth codes.
		const tabs = (await this.browser.pages(true)).map(
			(tab) => tab.url().split(/[?#]/)[0],
		);
		throw new Error(
			`Timed out waiting for SoundCloud OAuth Allow / GateRush callback. Open tabs: ${tabs.join(', ')}`,
		);
	}

	/**
	 * Instagram and Spotify steps open each profile in a popup, then enable a
	 * confirm control after a short delay; GateRush cannot verify either follow.
	 */
	private async handleFollowStep(page: Page, kind: keyof typeof FOLLOW_STEPS) {
		const {
			label,
			gate,
			percent,
			buttons: buttonSelector,
		} = FOLLOW_STEPS[kind];
		const step = await page.$(Selectors.GATERUSH_STEP);
		if (!step) throw new Error(`GateRush ${label} step was not found.`);
		try {
			const buttons = await page.$$(buttonSelector);
			let needsAttention = false;
			try {
				for (const button of buttons) {
					const pending = await button.evaluate(
						(element) =>
							element instanceof HTMLButtonElement &&
							element.checkVisibility() &&
							!element.disabled &&
							!element.classList.contains('done'),
					);
					if (!pending) continue;
					if (!(await visitSocialPopup(page, button))) {
						needsAttention = true;
						break;
					}
					try {
						await page.waitForFunction(
							(element) => {
								if (!element.isConnected) return true;
								const confirm = element.matches('[data-open]')
									? element
											.closest('.follow-pair')
											?.querySelector('[data-confirm]')
									: element;
								if (confirm?.classList.contains('done')) return true;
								if (
									!(confirm instanceof HTMLButtonElement) ||
									confirm.disabled ||
									!confirm.checkVisibility() ||
									!/^(done|i followed)$/i.test(
										confirm.textContent?.trim() ?? '',
									)
								)
									return false;
								confirm.click();
								return true;
							},
							{ timeout: 10_000 },
							button,
						);
					} catch {
						needsAttention = true;
						break; // Additional interaction is needed; surface the browser below.
					}
				}
			} finally {
				await Promise.all(buttons.map((button) => button.dispose()));
			}
			if (!needsAttention) {
				try {
					await this.stepClosed(page, step, 5_000);
				} catch {
					needsAttention = true;
				}
			}
			if (needsAttention) {
				await page.bringToFront();
				this.emitProgress(
					'handling_gates',
					`Complete the ${label} follows and confirmations in the remote browser to continue.`,
					percent,
					{ currentGate: gate, browserActive: true, requiresAttention: true },
				);
			}
			// Wait for this step, even when the next step reuses the same selectors.
			await this.stepClosed(page, step, 120_000).catch((cause) => {
				if (!(cause instanceof TimeoutError)) throw cause;
				throw new Error(
					`Complete the ${label} step in the remote browser, then retry the gate download.`,
					{ cause },
				);
			});
			this.emitProgress(
				'handling_gates',
				`GateRush ${label} step completed.`,
				percent + 5,
				{
					currentGate: gate,
					browserActive: true,
					requiresAttention: false,
				},
			);
		} finally {
			await step.dispose();
		}
	}

	private async handleDownload(page: Page): Promise<string> {
		this.emitProgress('handling_gates', 'Preparing GateRush download...', 75);

		const reward = await page.evaluate(() => {
			const gate = (
				window as { __GATE__?: { slug?: string; rewardIsLink?: boolean } }
			).__GATE__;
			return { slug: gate?.slug ?? '', isLink: !!gate?.rewardIsLink };
		});
		if (reward.isLink) {
			const destination = await this.readRewardLink(page, reward.slug);
			console.log(`GateRush link reward: ${destination}`);
			return this.downloadRewardLink(page, destination);
		}

		return captureBrowserDownload(page, {
			label: 'GateRush',
			click: () => page.click(Selectors.GATERUSH_DOWNLOAD_BUTTON),
			signal: this.signal,
			onProgress: this.progressCallback,
		});
	}

	/**
	 * GateRush answers `/download/:slug` for a link reward with a redirect to
	 * the artist's link (the Open button sends it to a new tab). Navigate the
	 * gate tab there and stop at the redirect so only its target is read.
	 */
	private async readRewardLink(page: Page, slug: string): Promise<string> {
		if (!slug) throw new Error('GateRush link reward is missing its gate id.');
		const downloadUrl = new URL(
			`/download/${encodeURIComponent(slug)}`,
			page.url(),
		).href;
		let resolveLink!: (url: string) => void;
		let rejectLink!: (error: Error) => void;
		const link = new Promise<string>((resolve, reject) => {
			resolveLink = resolve;
			rejectLink = reject;
		});
		// It can reject before it is awaited; `await link` still throws.
		link.catch(() => {});
		const onRequest = (request: HTTPRequest) => {
			if (request.isInterceptResolutionHandled()) return;
			if (request.redirectChain()[0]?.url() === downloadUrl) {
				resolveLink(request.url());
				void request.abort('aborted').catch(() => {});
				return;
			}
			void request.continue().catch(() => {});
		};
		const onResponse = (response: HTTPResponse) => {
			if (response.url() !== downloadUrl) return;
			const status = response.status();
			if (status < 300 || status >= 400)
				rejectLink(
					new Error(
						`GateRush did not unlock the link reward (HTTP ${status}). Review the gate in the remote browser.`,
					),
				);
		};
		const onAbort = () => rejectLink(this.signal.reason);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			timer = setTimeout(
				() => rejectLink(new Error('GateRush did not open the link reward.')),
				30_000,
			);
			this.signal.addEventListener('abort', onAbort);
			await page.setRequestInterception(true);
			page.on('request', onRequest);
			page.on('response', onResponse);
			await page.evaluate((href) => window.location.assign(href), downloadUrl);
			const destination = await link;
			if (new URL(destination).hostname === new URL(downloadUrl).hostname) {
				throw new Error(
					'GateRush sent the link reward back to the gate. Review the gate in the remote browser.',
				);
			}
			return destination;
		} finally {
			clearTimeout(timer);
			this.signal.removeEventListener('abort', onAbort);
			page.off('request', onRequest);
			page.off('response', onResponse);
			await page.setRequestInterception(false).catch(() => {});
		}
	}

	/** Hand the unlocked link to the Bandcamp or direct-file downloader. */
	private async downloadRewardLink(
		page: Page,
		destination: string,
	): Promise<string> {
		const resolved = await resolveGateUrlOrFollow(destination).catch(
			() => null,
		);
		if (resolved?.provider === 'bandcamp') {
			return this.downloadFromBandcamp(
				page,
				resolved.url,
				this.downloadOptions,
			);
		}
		if (resolved && resolved.provider !== 'direct') {
			throw new Error(
				`GateRush unlocked a ${resolved.provider} link: ${resolved.url}. Download it from that URL instead.`,
			);
		}

		await page.goto('about:blank');
		try {
			return await this.downloadFile(resolved?.url ?? destination);
		} catch (cause) {
			if (resolved || !/returned HTML/.test(errorMessage(cause))) throw cause;
			// e.g. a Laylo drop, which texts the file to fans who RSVP by phone.
			throw new Error(
				`GateRush unlocked ${destination}, which is neither a direct download nor a supported source. Open it in a browser to get the file.`,
				{ cause },
			);
		}
	}
}
