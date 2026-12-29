import type { HTTPResponse, Page } from 'puppeteer-core';
import { captureBrowserDownload } from './downloadStream';
import {
	engageInFirefox,
	FIREFOX_UNAVAILABLE,
	firefoxRepostAvailable,
	SoundcloudBlockedError,
} from './firefoxRepost';
import { fillInputs, GateDownloader } from './gateDownloader';
import * as Selectors from './selectors';
import { hasSoundcloudLogin, SoundcloudClient } from './soundcloud';
import { soundcloudCookiesForFirefox } from './soundcloudLogin';
import { errorMessage } from './utils';

const SOUNDCLOUD_TRACK_RE =
	/^https:\/\/(?:www\.|m\.)?soundcloud\.com\/(?!web-auth\b)[^/?#]+\/[^/?#]+/i;

type PaneKind =
	| 'reveal'
	| 'email'
	| 'social_open'
	| 'soundcloud_connect'
	| 'soundcloud_repost'
	| 'soundcloud_wait'
	| 'droploud_follow'
	| 'disclaimer'
	| 'unlocked'
	| 'unknown';

export class DroploudDownloader extends GateDownloader {
	private firefoxRun: Promise<void> | null = null;

	async downloadAudio(url: string): Promise<string | null> {
		console.log('Navigating to Droploud gate...');
		this.emitProgress('handling_gates', 'Navigating to Droploud gate...', 25);

		const page = await this.browser.newPage();
		try {
			await page.setViewport({ width: 1920, height: 1080 });
			await page.goto(url, { waitUntil: 'domcontentloaded' });
			// Hydration says more than network idle and never waits on analytics.
			await this.waitForHydration(page);
			await this.dismissCookieBanner(page);

			const maxSteps = 16;
			let unlocked = false;
			for (let i = 0; i < maxSteps; i++) {
				const kind = await this.detectPaneKind(page);
				console.log(`Droploud pane: ${kind}`);
				const percent = Math.min(70, 30 + i * 4);

				if (kind === 'unlocked') {
					unlocked = true;
					break;
				}
				if (kind === 'reveal') {
					this.emitProgress(
						'handling_gates',
						'Opening Droploud gate...',
						percent,
					);
					await this.handleRevealStep(page);
					continue;
				}
				if (kind === 'email') {
					this.emitProgress(
						'handling_gates',
						'Submitting Droploud email step...',
						percent,
						{ currentGate: 'email' },
					);
					await this.handleEmailStep(page);
					continue;
				}
				if (kind === 'droploud_follow') {
					this.emitProgress(
						'handling_gates',
						'Skipping Droploud follow step...',
						percent,
						{ currentGate: 'social' },
					);
					await this.handleDroploudFollowStep(page);
					continue;
				}
				if (kind === 'disclaimer') {
					this.emitProgress(
						'handling_gates',
						'Confirming Droploud disclaimer...',
						percent,
						{ currentGate: 'social' },
					);
					await this.handleDisclaimerStep(page);
					continue;
				}
				if (kind === 'soundcloud_connect') {
					this.emitProgress(
						'handling_gates',
						'Connecting SoundCloud on Droploud...',
						percent,
						{ currentGate: 'sc' },
					);
					await this.handleSoundcloudConnect(page);
					continue;
				}
				if (kind === 'soundcloud_repost') {
					this.emitProgress(
						'handling_gates',
						'Reposting on SoundCloud for Droploud...',
						percent,
						{ currentGate: 'sc' },
					);
					await this.handleSoundcloudRepostStep(page);
					continue;
				}
				if (kind === 'soundcloud_wait') {
					this.emitProgress(
						'handling_gates',
						'Waiting for Droploud to check SoundCloud...',
						percent,
						{ currentGate: 'sc' },
					);
					await this.waitForSoundcloudConnected(page);
					continue;
				}
				if (kind === 'social_open') {
					this.emitProgress(
						'handling_gates',
						'Handling Droploud social step...',
						percent,
						{ currentGate: 'social' },
					);
					await this.handleSocialOpenStep(page);
					continue;
				}

				const title = await this.paneTitle(page);
				throw new Error(
					`Unsupported Droploud gate step${title ? `: ${title}` : ''}. Please create an issue if this keeps happening.`,
				);
			}

			if (!unlocked && (await this.detectPaneKind(page)) !== 'unlocked') {
				throw new Error('Droploud gate did not unlock after completing steps');
			}

			return await this.handleDownload(page);
		} finally {
			await page.close().catch(() => {});
		}
	}

	override async close(): Promise<void> {
		await super.close();
		// Firefox stops at its next step; wait until it has closed.
		await this.firefoxRun?.catch(() => {});
	}

	private async dismissCookieBanner(page: Page) {
		const dismissed = await page.evaluate((selector) => {
			const buttons = Array.from(
				document.querySelectorAll<HTMLButtonElement>(selector),
			);
			const choice =
				buttons.find((btn) =>
					/reject non-essential/i.test(btn.textContent || ''),
				) ?? buttons.find((btn) => /accept all/i.test(btn.textContent || ''));
			choice?.click();
			return !!choice;
		}, Selectors.DROPLOUD_COOKIE_BUTTONS);
		if (!dismissed) return;
		await page
			.waitForFunction(
				(selector) => !document.querySelector(selector),
				{ timeout: 5_000 },
				Selectors.DROPLOUD_COOKIE_BUTTONS,
			)
			.catch(() => {});
	}

	/** Classifies the visible gate card; waits briefly while the stage fades between steps. */
	private async detectPaneKind(page: Page): Promise<PaneKind> {
		const deadline = Date.now() + 6_000;
		while (true) {
			const kind: PaneKind = await page.evaluate(
				(selectors) => {
					const text = (el: Element | null | undefined) =>
						(el?.textContent || '').replace(/\s+/g, ' ').trim();
					// The stage hides for ~210 ms while it swaps in the next step.
					if (
						document.querySelector(selectors.stage) &&
						!document.querySelector(selectors.stageVisible)
					) {
						return 'unknown';
					}
					const title = text(document.querySelector(selectors.title));
					const primary = Array.from(
						document.querySelectorAll<HTMLButtonElement>(selectors.primary),
					);
					if (
						/download unlocked/i.test(title) ||
						primary.some((btn) => /^download$/i.test(text(btn)))
					) {
						return 'unlocked';
					}
					if (document.querySelector(selectors.emailInput)) return 'email';
					if (
						primary.some(
							(btn) =>
								btn.type === 'button' &&
								!btn.closest('form') &&
								/^free download$/i.test(text(btn)),
						)
					) {
						return 'reveal';
					}
					if (document.querySelector(selectors.dlFollowWrap)) {
						return 'droploud_follow';
					}
					if (
						document.querySelector(selectors.scConnect) ||
						document.querySelector(selectors.scComment)
					) {
						return 'soundcloud_connect';
					}
					if (document.querySelector(selectors.scRows)) {
						return 'soundcloud_repost';
					}
					if (/soundcloud connected/i.test(title)) return 'soundcloud_wait';
					if (
						document.querySelector(selectors.honorDone) ||
						document.querySelector(selectors.honorRow)
					) {
						return 'social_open';
					}
					if (
						document.querySelector(selectors.disclaimerCheck) &&
						Array.from(document.querySelectorAll(selectors.buttons)).some(
							(btn) => /^i confirm/i.test(text(btn)),
						)
					) {
						return 'disclaimer';
					}
					return 'unknown';
				},
				{
					stage: Selectors.DROPLOUD_STAGE,
					stageVisible: Selectors.DROPLOUD_STAGE_VISIBLE,
					title: Selectors.DROPLOUD_PANE_TITLE,
					primary: Selectors.DROPLOUD_PRIMARY_BUTTON,
					buttons: Selectors.DROPLOUD_PANE_BUTTONS,
					emailInput: Selectors.DROPLOUD_EMAIL_INPUT,
					dlFollowWrap: Selectors.DROPLOUD_DLFOLLOW_WRAP,
					scConnect: Selectors.DROPLOUD_SC_CONNECT,
					scComment: Selectors.DROPLOUD_SC_COMMENT_INPUT,
					scRows: Selectors.DROPLOUD_SC_ROWS,
					honorRow: Selectors.DROPLOUD_HONOR_ROW,
					honorDone: Selectors.DROPLOUD_HONOR_DONE,
					disclaimerCheck: Selectors.DROPLOUD_DISCLAIMER_CHECK,
				},
			);
			if (kind !== 'unknown' || Date.now() >= deadline) return kind;
			await this.wait(250);
		}
	}

	private async paneTitle(page: Page): Promise<string> {
		return page.evaluate((selector) => {
			return document.querySelector(selector)?.textContent?.trim() || '';
		}, Selectors.DROPLOUD_PANE_TITLE);
	}

	/**
	 * Identifies the current step: its title plus its link targets, since two
	 * consecutive link steps can share a label. Null while the stage is fading.
	 */
	private async paneSignature(page: Page): Promise<string | null> {
		return page.evaluate(
			(selectors) => {
				if (
					document.querySelector(selectors.stage) &&
					!document.querySelector(selectors.stageVisible)
				) {
					return null;
				}
				const title =
					document.querySelector(selectors.title)?.textContent?.trim() || '';
				const links = Array.from(
					document.querySelectorAll(`${selectors.honorRow} .ds-honor-n a`),
				)
					.map((link) => link.getAttribute('href') || link.textContent || '')
					.join(',');
				return `${title}|${links}`;
			},
			{
				stage: Selectors.DROPLOUD_STAGE,
				stageVisible: Selectors.DROPLOUD_STAGE_VISIBLE,
				title: Selectors.DROPLOUD_PANE_TITLE,
				honorRow: Selectors.DROPLOUD_HONOR_ROW,
			},
		);
	}

	/**
	 * Polls until a different step is visible. `failure` may return an error
	 * message (e.g. a validation alert) to stop waiting early.
	 */
	private async waitForPaneChange(
		page: Page,
		before: string | null,
		timeoutMs: number,
		failure?: () => Promise<string | null>,
	): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const current = await this.paneSignature(page);
			if (current !== null && current !== before) {
				await this.wait(300);
				return true;
			}
			const message = await failure?.();
			if (message) throw new Error(message);
			await this.wait(200);
		}
		return false;
	}

	private async waitForSoundcloudConnected(page: Page) {
		const before = await this.paneSignature(page);
		if (!(await this.waitForPaneChange(page, before, 60_000))) {
			throw new Error('Droploud step did not advance (SoundCloud connected).');
		}
	}

	/** Clicks an enabled gate-card button; trusted clicks keep popups allowed. */
	private async clickPaneButton(
		page: Page,
		label: RegExp,
		trusted = false,
	): Promise<boolean> {
		// Match and click the same element, so a re-rendered pane can't swap
		// in another action between the lookup and the click.
		const handles = await page.$$(Selectors.DROPLOUD_PANE_BUTTONS);
		// Untrusted clicks check and click in one call. A trusted click is a
		// separate input event, so it re-checks right before clicking.
		const usable = (handle: (typeof handles)[number], click: boolean) =>
			handle
				.evaluate(
					(button, source, flags, click) => {
						const ok =
							new RegExp(source, flags).test(
								(button.textContent || '').replace(/\s+/g, ' ').trim(),
							) &&
							!(button as HTMLButtonElement).disabled &&
							button.getAttribute('aria-disabled') !== 'true' &&
							button.getAttribute('aria-busy') !== 'true';
						if (ok && click) (button as HTMLElement).click();
						return ok;
					},
					label.source,
					label.flags,
					click,
				)
				.catch(() => false);
		try {
			for (const handle of handles) {
				if (!trusted) {
					if (await usable(handle, true)) return true;
					continue;
				}
				if (!(await usable(handle, false))) continue;
				await handle.scrollIntoView().catch(() => {});
				if (!(await usable(handle, false))) return false;
				await handle.click({ delay: 40 });
				return true;
			}
			return false;
		} finally {
			for (const handle of handles) await handle.dispose();
		}
	}

	/** Waits for a tab opened after `pagesBefore` was taken. */
	private async waitForNewPage(
		page: Page,
		pagesBefore: Set<Page>,
		timeoutMs: number,
	): Promise<Page | undefined> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const pages = await this.browser.pages(true);
			const opened = pages.find(
				(candidate) =>
					candidate !== page &&
					!pagesBefore.has(candidate) &&
					!candidate.isClosed(),
			);
			if (opened) return opened;
			await this.wait(200);
		}
		return undefined;
	}

	/**
	 * The gate is server-rendered; clicks and typing before React hydrates are
	 * dropped or reset. Hydrated elements carry React's `__reactProps$…` key.
	 */
	private async waitForHydration(page: Page) {
		try {
			await page.waitForFunction(
				(selector) => {
					const button = document.querySelector(selector);
					return (
						!!button &&
						Object.keys(button).some((key) => key.startsWith('__reactProps'))
					);
				},
				{ timeout: 30_000 },
				Selectors.DROPLOUD_PANE_BUTTONS,
			);
		} catch {
			console.warn('Droploud: gate did not report hydration; continuing.');
		}
	}

	private async handleRevealStep(page: Page) {
		const before = await this.paneSignature(page);
		// Retry: a click that lands while React is still settling is ignored.
		for (let attempt = 0; attempt < 4; attempt++) {
			if (!(await this.clickPaneButton(page, /^free download$/i))) {
				const current = await this.paneSignature(page);
				if (current !== null && current !== before) return;
				throw new Error('Droploud Free download button is not available.');
			}
			if (await this.waitForPaneChange(page, before, 5_000)) return;
		}
		throw new Error('Droploud gate did not open after Free download.');
	}

	private async handleEmailStep(page: Page) {
		const email = this.config.email?.trim();
		if (!email) {
			throw new Error(
				'This Droploud gate requires an email. Set GATE_EMAIL in your .env file.',
			);
		}

		const before = await this.paneSignature(page);

		// React can reset the field and box while it finishes hydrating, so
		// re-apply both until the submit button unlocks.
		let unlocked = false;
		for (let attempt = 0; attempt < 5 && !unlocked; attempt++) {
			await page.evaluate(
				(selectors, value) => {
					// React's own props show its state when the DOM is out of sync.
					const reactProps = (el: Element) => {
						const key = Object.keys(el).find((k) =>
							k.startsWith('__reactProps'),
						);
						return key
							? (
									el as unknown as Record<
										string,
										{ value?: unknown; checked?: unknown }
									>
								)[key]
							: undefined;
					};
					const input = document.querySelector<HTMLInputElement>(
						selectors.input,
					);
					if (input && (reactProps(input)?.value ?? input.value) !== value) {
						// React-controlled input needs the native value setter.
						const setter = Object.getOwnPropertyDescriptor(
							window.HTMLInputElement.prototype,
							'value',
						)?.set;
						setter?.call(input, value);
						input.dispatchEvent(new Event('input', { bubbles: true }));
					}
					const checkbox = document.querySelector<HTMLInputElement>(
						selectors.consent,
					);
					if (
						checkbox &&
						!(reactProps(checkbox)?.checked ?? checkbox.checked)
					) {
						// A box left ticked from before hydration must toggle on again.
						checkbox.checked = false;
						checkbox.click();
					}
				},
				{
					input: Selectors.DROPLOUD_EMAIL_INPUT,
					consent: Selectors.DROPLOUD_EMAIL_CONSENT,
				},
				email,
			);
			unlocked = await page
				.waitForFunction(
					(selector) => {
						const btn = document.querySelector<HTMLButtonElement>(selector);
						return !!btn && !btn.disabled;
					},
					{ timeout: 2_000 },
					Selectors.DROPLOUD_EMAIL_SUBMIT,
				)
				.then(
					() => true,
					() => false,
				);
		}
		if (!unlocked) {
			throw new Error(
				'Droploud email step stayed locked. Check that GATE_EMAIL is a valid address.',
			);
		}

		await page.evaluate((selector) => {
			document.querySelector<HTMLButtonElement>(selector)?.click();
		}, Selectors.DROPLOUD_EMAIL_SUBMIT);

		const advanced = await this.waitForPaneChange(
			page,
			before,
			20_000,
			async () => {
				const error = await page.evaluate((selector) => {
					return document.querySelector(selector)?.textContent?.trim() || '';
				}, Selectors.DROPLOUD_EMAIL_ERROR);
				return error ? `Droploud rejected the email: ${error}` : null;
			},
		);
		if (!advanced) {
			throw new Error('Droploud email step did not complete.');
		}
	}

	private async handleDroploudFollowStep(page: Page) {
		const before = await this.paneSignature(page);

		const skipped = await page.evaluate((selector) => {
			const skip = document.querySelector<HTMLButtonElement>(selector);
			if (skip && !skip.disabled) {
				skip.click();
				return true;
			}
			return false;
		}, Selectors.DROPLOUD_DLFOLLOW_SKIP);

		if (!skipped) {
			throw new Error('Droploud follow skip/continue button not found.');
		}

		if (!(await this.waitForPaneChange(page, before, 20_000))) {
			throw new Error('Droploud follow step did not advance after skip.');
		}
	}

	private async handleDisclaimerStep(page: Page) {
		const before = await this.paneSignature(page);
		await page.evaluate((selector) => {
			const checkbox = document.querySelector<HTMLInputElement>(selector);
			if (checkbox && !checkbox.checked) {
				checkbox.click();
			}
		}, Selectors.DROPLOUD_DISCLAIMER_CHECK);

		const deadline = Date.now() + 10_000;
		while (!(await this.clickPaneButton(page, /^i confirm/i))) {
			if (Date.now() >= deadline) {
				throw new Error('Droploud disclaimer confirm button stayed disabled.');
			}
			await this.wait(200);
		}

		if (!(await this.waitForPaneChange(page, before, 20_000))) {
			throw new Error('Droploud disclaimer step did not advance.');
		}
	}

	/**
	 * Honor-system link step (Instagram, YouTube, TikTok, Facebook, Spotify, …):
	 * open every link, close the popups, then press "I've done it".
	 */
	private async handleSocialOpenStep(page: Page) {
		const before = await this.paneSignature(page);
		const stepTitle = await this.paneTitle(page);
		console.log(`Droploud social open: ${stepTitle || 'untitled step'}`);

		for (let attempt = 0; attempt < 20; attempt++) {
			const row = await page.$(Selectors.DROPLOUD_HONOR_ROW_PENDING);
			if (!row) break;
			try {
				if (await row.evaluate((el) => el.matches('.is-blocked'))) {
					throw new Error(
						`Droploud could not open a link popup (${stepTitle || 'unknown'}). Popups may be blocked.`,
					);
				}
				const button = await row.$(Selectors.DROPLOUD_HONOR_OPEN);
				if (!button) {
					throw new Error('Droploud open-link button disappeared mid-step.');
				}

				const pagesBefore = new Set(await this.browser.pages(true));
				// Trusted click — Droploud opens the link with window.open from the handler.
				await button.click({ delay: 40 });
				await button.dispose();

				await page
					.waitForFunction(
						(el) =>
							!el.isConnected || el.matches('.is-open, .is-done, .is-blocked'),
						{ timeout: 8_000 },
						row,
					)
					.catch(() => {
						console.warn('Droploud: a link was not marked opened; retrying.');
					});

				const popup = await this.waitForNewPage(page, pagesBefore, 5_000);
				if (popup) {
					// Honor system: opening is enough. Let the page start loading first.
					await this.wait(1_200);
					await popup.close().catch(() => {});
				}
			} finally {
				await row.dispose();
			}
			await page.bringToFront().catch(() => {});
		}

		const deadline = Date.now() + 15_000;
		while (!(await this.clickPaneButton(page, /^i've done it$/i))) {
			if (!(await page.$(Selectors.DROPLOUD_HONOR_DONE))) {
				// Already confirmed; the next step is fading in.
				break;
			}
			if (Date.now() >= deadline) {
				throw new Error(
					`Droploud social step still has unopened links (${stepTitle || 'unknown'}). Popups may be blocked.`,
				);
			}
			await this.wait(250);
		}

		if (!(await this.waitForPaneChange(page, before, 45_000))) {
			throw new Error(
				`Droploud social step did not advance after confirm (${stepTitle || 'unknown'}). Try again or run non-headless.`,
			);
		}
	}

	/**
	 * Manual repost pane shown after connecting SoundCloud: open the track,
	 * repost it there, then let Droploud verify the repost.
	 */
	private async handleSoundcloudRepostStep(page: Page) {
		const before = await this.paneSignature(page);
		const stepTitle = await this.paneTitle(page);
		console.log(`Droploud SoundCloud step: ${stepTitle || 'untitled step'}`);

		let repostError: Error | null = null;
		const pagesBefore = new Set(await this.browser.pages(true));
		if (await this.clickPaneButton(page, /^open track on soundcloud$/i, true)) {
			const popup = await this.waitForNewPage(page, pagesBefore, 10_000);
			if (!popup) {
				throw new Error(
					'Droploud did not open the SoundCloud track. Popups may be blocked.',
				);
			}
			let trackUrl: string;
			try {
				trackUrl = await this.soundcloudTrackUrl(popup);
			} finally {
				await popup.close().catch(() => {});
			}
			const firefox = firefoxRepostAvailable();
			if (firefox) {
				repostError = await this.repostInFirefox(firefox, trackUrl);
			} else {
				await this.repostOverApi(trackUrl);
			}
			await page.bringToFront().catch(() => {});
		}

		let verifyFound: boolean | null = null;
		// Droploud rate-limits repost scans ("Checked a moment ago. Try again in 105s").
		let cooldownUntil = 0;
		const onVerify = async (res: HTTPResponse) => {
			if (!res.url().includes('/soundcloud/verify-repost')) return;
			try {
				const body = JSON.parse(await res.text()) as {
					found?: boolean;
					retry_after_sec?: number;
				};
				verifyFound = body.found === true;
				if (typeof body.retry_after_sec === 'number') {
					cooldownUntil = Date.now() + (body.retry_after_sec + 1) * 1_000;
				}
			} catch {
				// ignore parse errors (e.g. the CORS preflight)
			}
		};
		page.on('response', onVerify);

		try {
			let verifyClicks = 0;
			let nextVerifyAt = 0;
			const deadline = Date.now() + 240_000;
			while (Date.now() < deadline) {
				const current = await this.paneSignature(page);
				if (current !== null && current !== before) {
					await this.wait(300);
					return;
				}
				// Manual like mode: Droploud cannot see the like and offers Continue after 5 s.
				if (await this.clickPaneButton(page, /^continue$/i)) {
					console.log('Droploud: like not seen; continuing with the repost.');
				} else if (
					verifyClicks < 4 &&
					Date.now() >= Math.max(nextVerifyAt, cooldownUntil) &&
					(await this.clickPaneButton(page, /^verify( again)?$/i))
				) {
					verifyClicks++;
					nextVerifyAt = Date.now() + 15_000;
				} else if (
					verifyClicks >= 4 &&
					Date.now() >= nextVerifyAt &&
					(await this.clickPaneButton(page, /^continue anyway$/i))
				) {
					console.warn('Droploud: repost not verified; using Continue anyway.');
					nextVerifyAt = Date.now() + 15_000;
				}
				await this.wait(500);
			}
		} finally {
			page.off('response', onVerify);
		}

		if (repostError) throw repostError;
		if (verifyFound === false) {
			throw new Error(
				'Droploud could not verify the SoundCloud repost. Check the SoundCloud sign-in (Settings > Accounts, or `bun start --login`) and try again.',
			);
		}
		throw new Error(
			`Droploud SoundCloud step did not advance (${stepTitle || 'unknown'}). Try again or run non-headless.`,
		);
	}

	/** The track Droploud opened, usually in `popup`. */
	private async soundcloudTrackUrl(popup: Page): Promise<string> {
		const deadline = Date.now() + 25_000;
		while (Date.now() < deadline) {
			for (const page of [popup, ...(await this.browser.pages(true))]) {
				if (!page.isClosed() && SOUNDCLOUD_TRACK_RE.test(page.url())) {
					return page.url();
				}
			}
			await this.wait(200);
		}
		throw new Error('The SoundCloud popup never opened the track.');
	}

	/**
	 * Reposts in a plain Firefox, which SoundCloud's bot protection lets
	 * through where the automated browser gets a challenge. Returns the error
	 * to report if Droploud cannot verify the repost afterwards.
	 */
	private async repostInFirefox(
		firefox: string,
		trackUrl: string,
	): Promise<Error | null> {
		try {
			this.emitProgress(
				'handling_gates',
				'Reposting on SoundCloud in Firefox...',
				50,
				{ currentGate: 'sc', browserActive: true },
			);
			console.log(`Droploud: reposting ${trackUrl} in Firefox…`);
			const cookies = await soundcloudCookiesForFirefox(this.browser);
			const soundcloud = hasSoundcloudLogin() ? new SoundcloudClient() : null;
			this.firefoxRun = engageInFirefox(
				firefox,
				trackUrl,
				cookies,
				['repost'],
				{
					isDone: soundcloud
						? () => soundcloud.isTrackReposted(trackUrl)
						: undefined,
					log: (line) => console.log(`Droploud: ${line}`),
					signal: this.signal,
				},
			);
			await this.firefoxRun;
			return null;
		} catch (error) {
			if (error instanceof SoundcloudBlockedError) throw error;
			const repostError =
				error instanceof Error ? error : new Error(String(error));
			// Droploud's own Verify is the authority; report this only if it fails.
			console.warn(`Droploud: ${repostError.message}`);
			return repostError;
		}
	}

	/** Without a usable Firefox; SoundCloud refuses this for most connections. */
	private async repostOverApi(trackUrl: string): Promise<void> {
		try {
			const soundcloud = new SoundcloudClient();
			if (await soundcloud.isTrackReposted(trackUrl).catch(() => false)) return;
			await soundcloud.repostTrack(trackUrl);
		} catch (error) {
			throw new Error(
				`Droploud needs a SoundCloud repost: ${errorMessage(error)} ${FIREFOX_UNAVAILABLE}`,
				{ cause: error },
			);
		}
	}

	private async handleSoundcloudConnect(page: Page) {
		const before = await this.paneSignature(page);
		const commentInput = await page.$(Selectors.DROPLOUD_SC_COMMENT_INPUT);
		if (commentInput) {
			await commentInput.dispose();
			const comment = this.config.comment.trim();
			// Droploud keeps Connect disabled while comment.trim().length < 2
			if (comment.length < 2) {
				throw new Error(
					'Droploud requires SC_COMMENT to be at least 2 characters (your .env value is too short).',
				);
			}

			// React-controlled input: native setter + input event enables Connect.
			await page.evaluate(
				fillInputs,
				Selectors.DROPLOUD_SC_COMMENT_INPUT,
				comment,
			);
		}

		try {
			await page.waitForFunction(
				(selector) => {
					const btn = document.querySelector<HTMLButtonElement>(selector);
					return !!btn && !btn.disabled;
				},
				{ timeout: 10_000 },
				Selectors.DROPLOUD_SC_CONNECT,
			);
		} catch {
			throw new Error(
				'Droploud Connect SoundCloud button stayed disabled. Try again.',
			);
		}

		const pagesBefore = new Set(await this.browser.pages(true));

		// Trusted click so Droploud's window.open popup is not blocked.
		const connect = await page.$(Selectors.DROPLOUD_SC_CONNECT);
		if (!connect) {
			throw new Error('Droploud Connect SoundCloud button disappeared.');
		}
		await connect.click({ delay: 40 });
		await connect.dispose();

		const popup = await this.waitForNewPage(page, pagesBefore, 15_000);
		if (!popup) {
			throw new Error(
				'SoundCloud OAuth window not found. Popups may be blocked.',
			);
		}
		await this.completeSoundcloudOauth(popup);
		// It closes itself once it has reported back to the gate.
		const closeDeadline = Date.now() + 20_000;
		while (!popup.isClosed() && Date.now() < closeDeadline) {
			await this.wait(200);
		}
		await popup.close().catch(() => {});

		// Droploud polls its gate status and then leaves the Connect pane.
		if (!(await this.waitForPaneChange(page, before, 90_000))) {
			throw new Error(
				'Droploud did not register the SoundCloud connection. Try again or run non-headless.',
			);
		}
	}

	private async completeSoundcloudOauth(oauthPage: Page) {
		// The popup may already be closing.
		await oauthPage.setViewport({ width: 1920, height: 1080 }).catch(() => {});
		await this.approveSoundcloudOauth(
			'Droploud',
			async () =>
				oauthPage.isClosed() ||
				oauthPage.url().includes('api.droploud.com/api/soundcloud/callback') ||
				/connected/i.test(await oauthPage.title().catch(() => '')),
		);
	}

	private async handleDownload(page: Page): Promise<string> {
		this.emitProgress('handling_gates', 'Preparing Droploud download...', 75);

		// The unlock API refuses with a JSON error, e.g. the daily download limit
		// ("Daily download limit reached for this track. Try again tomorrow.").
		const refused = new AbortController();
		const onResponse = async (response: HTTPResponse) => {
			if (
				response.request().method() !== 'POST' ||
				!/\/api\/gate\/[^/]+\/download$/.test(
					new URL(response.url()).pathname,
				) ||
				response.ok()
			) {
				return;
			}
			const body = (await response.json().catch(() => null)) as {
				error?: unknown;
			} | null;
			const reason =
				typeof body?.error === 'string'
					? body.error
					: `HTTP ${response.status()}`;
			refused.abort(new Error(`Droploud refused the download: ${reason}`));
		};
		page.on('response', onResponse);
		try {
			return await captureBrowserDownload(page, {
				label: 'Droploud',
				click: async () => {
					if (!(await this.clickPaneButton(page, /^download$/i))) {
						throw new Error('Droploud DOWNLOAD button not found');
					}
				},
				signal: AbortSignal.any([this.signal, refused.signal]),
				onProgress: this.progressCallback,
			});
		} finally {
			page.off('response', onResponse);
		}
	}
}
