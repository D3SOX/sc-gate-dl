import type { ElementHandle, HTTPResponse, Page } from 'puppeteer-core';
import type { BandcampGateOptions } from './bandcampGate';
import { fillInputs, GateDownloader } from './gateDownloader';
import { visitSocialPopup } from './socialPopup';
import {
	clickSoundcloudAllow,
	findSoundcloudAuthorizePage,
} from './soundcloudLogin';
import type { GateConfig } from './types';
import { isNavigationError, resolveGateUrlOrFollow } from './utils';

const STILLHYPE_ORIGIN_RE = /stillhype\.io/i;
const SC_AUTHORIZE_RE = /secure\.soundcloud\.com\/authorize/i;
const SC_OAUTH_CALLBACK_RE = /\/api\/oauth\/soundcloud/i;
// Separate steps show their own label ("Follow Maяcek on SoundCloud"); a
// bundle shows "Connect" until the fan has a SoundCloud token.
const SC_STEP_BUTTON_RE =
	/^(Follow|Like|Repost|Comment)\b.*\bon SoundCloud$|^Connect$|^Tap to confirm\s*[—–-]\s*already connected$/i;
// instagram/tiktok/twitter/youtube_follow list one "Follow <account> ↗" button
// per account; website_visit shows "Visit website ↗". Both open a new tab.
// Done accounts keep their button with a check icon in front.
const SOCIAL_BUTTON_RE = /^(Follow .+|Visit website) ↗$/;
// With enhancedFollow a visit only unlocks a confirm form: after a countdown
// the fan types their own handle and presses "I've followed", which the
// server checks (/api/gate/mark-complete).
const HANDLE_INPUT = 'input[aria-label^="Your "][aria-label$=" handle"]';
const COMMENT_INPUT = 'textarea[placeholder*="comment" i]';
const CONFIRM_FOLLOW_RE = /^I['’]ve followed$/i;
const UNLOCK_BUTTON_RE = /^(Unlock download|Download again)$/i;
const SKIP_EMAIL_RE = /^Skip for now$/i;

export type SocialPlatform = 'instagram' | 'tiktok' | 'twitter' | 'youtube';
/** The fan's own accounts, which enhanced follow steps ask for. */
export type StillhypeSocialHandles = Partial<Record<SocialPlatform, string>>;

/** Account names from `.env`; unset ones are asked for in the remote browser. */
export function socialHandlesFromEnv(): StillhypeSocialHandles {
	const { env } = process;
	return {
		instagram: env.INSTAGRAM_HANDLE,
		tiktok: env.TIKTOK_HANDLE,
		twitter: env.X_HANDLE,
		youtube: env.YOUTUBE_HANDLE,
	};
}

const PLATFORM_BY_INPUT_NAME: Record<string, SocialPlatform> = {
	Instagram: 'instagram',
	TikTok: 'tiktok',
	X: 'twitter',
	YouTube: 'youtube',
};

export class StillhypeDownloader extends GateDownloader {
	private readonly socialHandles: StillhypeSocialHandles;
	/** The gate unlocks the artist's own link instead of a StillHype file. */
	private externalDownload = false;
	/** Set once the site unlocked the file; it asks on its own after the last step. */
	private unlockUrl: string | null = null;
	/** Why the site last refused to unlock the file. */
	private unlockError: string | null = null;
	private downloadOptions: BandcampGateOptions = {};

	constructor(
		config: GateConfig,
		socialHandles: StillhypeSocialHandles = socialHandlesFromEnv(),
	) {
		super(config);
		this.socialHandles = socialHandles;
	}

	async downloadAudio(
		url: string,
		options: BandcampGateOptions = {},
	): Promise<string | null> {
		this.downloadOptions = options;
		console.log('Navigating to StillHype gate...');
		this.emitProgress('handling_gates', 'Navigating to StillHype gate...', 25);

		let page = await this.browser.newPage();
		const onUnlockResponse = async (response: HTTPResponse) => {
			if (!/\/api\/gate\/unlock/i.test(response.url())) return;
			const json = (await response.json().catch(() => null)) as {
				download_url?: unknown;
				error?: unknown;
			} | null;
			if (!response.ok()) {
				this.unlockError =
					typeof json?.error === 'string'
						? json.error
						: `HTTP ${response.status()}`;
			} else if (typeof json?.download_url === 'string' && json.download_url) {
				this.unlockUrl = json.download_url;
				console.log('StillHype: unlock API returned download URL');
			}
		};

		try {
			await page.setViewport({ width: 1920, height: 1080 });
			page.on('response', onUnlockResponse);
			// The file is fetched over HTTP; the site's own download would leave a
			// second copy in the browser's folder. Lasts as long as this session.
			await (await page.createCDPSession()).send(
				'Browser.setDownloadBehavior',
				{
					behavior: 'deny',
				},
			);
			// waitForGateReady says more than network idle and never waits on the
			// player embed or analytics.
			await page.goto(url, { waitUntil: 'domcontentloaded' });
			await this.waitForGateReady(page);
			this.externalDownload = /is_external_download\\?"\s*:\s*true/.test(
				await page.content().catch(() => ''),
			);

			let deadline = Date.now() + 240_000;
			let oauthCompleted = false;
			let verifyingSince: number | null = null;
			let lastStatusLog = 0;
			// Visit buttons share one label, so count retries only while the
			// gate's "N OF M DONE" progress stays the same.
			let lastStep = '';
			let attempts = 0;
			const countAttempt = (step: string, progress: string, hint = '') => {
				const key = `${step}@${progress}`;
				attempts = key === lastStep ? attempts + 1 : 1;
				lastStep = key;
				if (attempts > 5) {
					throw new Error(`StillHype stalled retrying “${step}”.${hint}`);
				}
			};

			while (true) {
				if (this.unlockUrl) {
					return await this.saveUnlockedFile(page, this.unlockUrl);
				}
				if (Date.now() > deadline) {
					throw new Error(
						`StillHype download never unlocked after completing gate steps${this.unlockError ? ` (${this.unlockError})` : ''}.`,
					);
				}

				// Never evaluate the gate's DOM while a tab is in OAuth.
				if (await findSoundcloudAuthorizePage(this.browser)) {
					console.log('StillHype: on SoundCloud authorize…');
					await this.completeSoundcloudOauth();
					oauthCompleted = true;
					verifyingSince = null;
					// Signing in can take longer than the whole budget.
					deadline = Math.max(deadline, Date.now() + 120_000);
					continue;
				}

				page = await this.resolveLivePage(page, url);
				// Re-attach listener if we switched pages.
				page.off('response', onUnlockResponse);
				page.on('response', onUnlockResponse);

				// On the OAuth callback, or still navigating.
				if (
					!STILLHYPE_ORIGIN_RE.test(page.url()) ||
					SC_OAUTH_CALLBACK_RE.test(page.url())
				) {
					await this.wait(400);
					continue;
				}

				if (await this.hasUnlockControl(page)) {
					return await this.handleUnlock(page);
				}

				const status = await this.readGateStatus(page);
				const progress = status.split(' | ')[0] ?? '';
				if (Date.now() - lastStatusLog > 8_000) {
					console.log('StillHype status:', status);
					lastStatusLog = Date.now();
				}

				if (await this.handleEmailStepIfPresent(page)) {
					countAttempt(
						'email',
						progress,
						' Check GATE_EMAIL and GATE_NAME in your .env file.',
					);
				}
				await this.clickRetryIfPresent(page);

				if (await this.isVerifying(page)) {
					verifyingSince ??= Date.now();
					if (Date.now() - verifyingSince < 25_000) {
						await this.wait(500);
						continue;
					}
					console.log(
						'StillHype: Verifying… stuck — retrying the current step',
					);
				}
				verifyingSince = null;

				const social = await this.handleSocialStep(page);
				if (social) {
					console.log(`StillHype step: ${social}`);
					countAttempt(social, progress);
					// Waiting for a handle typed in the remote browser counts as progress.
					deadline = Math.max(deadline, Date.now() + 120_000);
					continue;
				}

				await this.fillCommentIfNeeded(page);

				const clicked = await this.clickNextSoundcloudStep(page);
				if (!clicked) {
					await this.wait(500);
					continue;
				}

				console.log(`StillHype step: ${clicked}`);
				this.emitProgress('handling_gates', `StillHype: ${clicked}...`, 45, {
					currentGate: 'sc',
				});
				countAttempt(
					clicked,
					progress,
					' Check SoundCloud login / Allow OAuth.',
				);

				// Wait for either Verifying… (token already present) or OAuth, which
				// the start of the loop completes.
				if ((await this.waitForStepNavigation(page)) !== 'verifying') continue;
				if (!oauthCompleted) {
					if (await this.waitForLateOauth(page, 5_000)) continue;
					// SoundCloud is connected, so later steps don't wait for an OAuth
					// that won't come.
					oauthCompleted = true;
				}
				await this.waitWhileVerifying(page);
			}
		} finally {
			page.off('response', onUnlockResponse);
			if (!page.isClosed()) {
				await page.close().catch(() => {});
			}
		}
	}

	private async safeEvaluate<T>(
		page: Page,
		fn: (...args: never[]) => T | Promise<T>,
		...args: unknown[]
	): Promise<T | null> {
		if (page.isClosed()) return null;
		try {
			return (await page.evaluate(
				fn as Parameters<Page['evaluate']>[0],
				...(args as never[]),
			)) as T;
		} catch (error) {
			if (isNavigationError(error)) return null;
			throw error;
		}
	}

	private async waitForGateReady(page: Page) {
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			const ready = await this.safeEvaluate(
				page,
				(stepRe: string, unlockRe: string) => {
					const stepPattern = new RegExp(stepRe, 'i');
					const unlockPattern = new RegExp(unlockRe, 'i');
					// The steps list counts "0 OF 3 DONE" (CSS uppercases it). A
					// required email step shows no button the patterns know.
					if (/\d+\s+of\s+\d+\s+done/i.test(document.body?.innerText ?? ''))
						return true;
					return Array.from(document.querySelectorAll('button')).some((btn) => {
						const text = (btn.textContent || '').trim();
						return (
							stepPattern.test(text) ||
							unlockPattern.test(text) ||
							/^Skip for now$/i.test(text)
						);
					});
				},
				SC_STEP_BUTTON_RE.source,
				UNLOCK_BUTTON_RE.source,
			);
			if (ready) return;
			await this.wait(250);
		}
		throw new Error('StillHype gate UI did not become ready in time.');
	}

	/**
	 * Prefer the live tab that currently owns the gate / OAuth flow.
	 * Same-tab OAuth keeps the same Page handle through SoundCloud → callback → gate.
	 */
	private async resolveLivePage(current: Page, gateUrl: string): Promise<Page> {
		const pages = (await this.browser.pages(true)).filter((p) => !p.isClosed());

		const callback = pages.find((p) => SC_OAUTH_CALLBACK_RE.test(p.url()));
		if (callback) return callback;

		if (!current.isClosed() && STILLHYPE_ORIGIN_RE.test(current.url())) {
			return current;
		}

		const stillhype = pages.find((p) => STILLHYPE_ORIGIN_RE.test(p.url()));
		if (stillhype) return stillhype;

		if (!current.isClosed()) return current;

		const page = await this.browser.newPage();
		await page.setViewport({ width: 1920, height: 1080 });
		await page.goto(gateUrl, { waitUntil: 'domcontentloaded' });
		return page;
	}

	private async hasUnlockControl(page: Page): Promise<boolean> {
		const result = await this.safeEvaluate(
			page,
			(pattern: string) => {
				const unlockPattern = new RegExp(pattern, 'i');
				return Array.from(document.querySelectorAll('button:enabled, a')).some(
					(el) => unlockPattern.test((el.textContent || '').trim()),
				);
			},
			UNLOCK_BUTTON_RE.source,
		);
		return result === true;
	}

	private async isVerifying(page: Page): Promise<boolean> {
		const result = await this.safeEvaluate(page, () =>
			Array.from(document.querySelectorAll('button')).some((btn) =>
				/^Verifying/i.test((btn.textContent || '').trim()),
			),
		);
		return result === true;
	}

	private async readGateStatus(page: Page): Promise<string> {
		const status = await this.safeEvaluate(page, () => {
			const buttons = Array.from(document.querySelectorAll('button'))
				.map(
					(b) => `${(b.textContent || '').trim()}${b.disabled ? '(dis)' : ''}`,
				)
				.filter(Boolean)
				.slice(0, 8);
			const progress =
				document.body?.innerText?.match(/\d+\s+OF\s+\d+\s+DONE/i)?.[0] ?? '?';
			return `${progress} | ${buttons.join(' · ')}`;
		});
		return status ?? '(unavailable)';
	}

	private async clickRetryIfPresent(page: Page) {
		const clicked = await this.safeEvaluate(page, () => {
			const btn = Array.from(document.querySelectorAll('button')).find(
				(el) =>
					/^(try again|retry|follow again|do it again)$/i.test(
						(el.textContent || '').trim(),
					) && !el.disabled,
			);
			btn?.click();
			return !!btn;
		});
		if (clicked) {
			console.log('StillHype: clicked retry');
			await this.wait(600);
		}
	}

	private async waitWhileVerifying(page: Page) {
		const deadline = Date.now() + 25_000;
		while (Date.now() < deadline) {
			const url = page.url();
			if (SC_AUTHORIZE_RE.test(url) || SC_OAUTH_CALLBACK_RE.test(url)) return;
			if (!(await this.isVerifying(page))) return;
			await this.wait(400);
		}
	}

	/** True after submitting the email form, which a gate may not accept. */
	private async handleEmailStepIfPresent(page: Page): Promise<boolean> {
		const emailState = await this.safeEvaluate(
			page,
			(skipPattern: string) => {
				const skipRe = new RegExp(skipPattern, 'i');
				const skip = Array.from(document.querySelectorAll('button')).find(
					(btn) => skipRe.test((btn.textContent || '').trim()) && !btn.disabled,
				);
				if (skip) {
					skip.click();
					return 'skipped' as const;
				}
				const nameInput = document.querySelector<HTMLInputElement>(
					'input[placeholder="Your name"]',
				);
				const emailInput = document.querySelector<HTMLInputElement>(
					'input[type="email"]',
				);
				if (nameInput || emailInput) return 'form' as const;
				return null;
			},
			SKIP_EMAIL_RE.source,
		);

		if (emailState === 'skipped') {
			await this.wait(500);
			return false;
		}
		if (emailState !== 'form') return false;

		if (!this.config.email) {
			throw new Error(
				'This StillHype gate requires an email. Set GATE_EMAIL in your .env file.',
			);
		}

		await this.safeEvaluate(
			page,
			fillInputs,
			'input[placeholder="Your name"]',
			this.config.name ?? '',
		);
		await this.safeEvaluate(
			page,
			fillInputs,
			'input[type="email"]',
			this.config.email,
		);
		await this.safeEvaluate(page, () => {
			Array.from(document.querySelectorAll('button'))
				.find(
					(button) =>
						/^(continue|submit|unlock|join)/i.test(
							(button.textContent || '').trim(),
						) && !button.disabled,
				)
				?.click();
		});
		this.emitProgress('handling_gates', 'Submitting StillHype email...', 35, {
			currentGate: 'email',
		});
		await page
			.waitForFunction(
				() =>
					!document.querySelector(
						'input[placeholder="Your name"], input[type="email"]',
					),
				{ timeout: 5_000, signal: this.signal },
			)
			.catch(() => {});
		return true;
	}

	/**
	 * Visit the active social or website step's next account. Only the active
	 * step renders its buttons, so this never jumps ahead of a locked step.
	 */
	private async handleSocialStep(page: Page): Promise<string | null> {
		if (page.isClosed()) return null;
		try {
			if (await this.hasFollowConfirm(page)) {
				await this.confirmSocialFollow(page);
				return 'confirm follow';
			}
			const found = await page.evaluateHandle((pattern: string) => {
				const socialPattern = new RegExp(pattern);
				return (
					Array.from(document.querySelectorAll('button')).find(
						(button) =>
							socialPattern.test((button.textContent || '').trim()) &&
							!button.disabled &&
							!button.querySelector('svg') &&
							button.checkVisibility(),
					) ?? null
				);
			}, SOCIAL_BUTTON_RE.source);
			const button = found.asElement() as ElementHandle<Element> | null;
			if (!button) {
				await found.dispose();
				return null;
			}
			let label: string;
			try {
				label = await button.evaluate((el) => (el.textContent || '').trim());
				this.emitProgress('handling_gates', `StillHype: ${label}`, 45, {
					currentGate: 'social',
				});
				// The site counts the click; the tab it opens only needs closing.
				await visitSocialPopup(page, button);
				// Enhanced follow asks for a handle; otherwise the button is done.
				const settled = await page
					.waitForFunction(
						(clicked, selector) => {
							const input = document.querySelector(selector);
							if (input instanceof HTMLElement && input.checkVisibility())
								return 'confirm';
							const done =
								!clicked.isConnected ||
								(clicked instanceof HTMLButtonElement && clicked.disabled) ||
								!!clicked.querySelector('svg');
							return done ? 'done' : '';
						},
						{ timeout: 2_000, polling: 200 },
						button,
						HANDLE_INPUT,
					)
					.catch(() => null);
				const outcome = await settled?.jsonValue();
				await settled?.dispose();
				if (outcome === 'confirm') await this.confirmSocialFollow(page);
			} finally {
				await button.dispose();
			}
			return label;
		} catch (error) {
			if (isNavigationError(error)) return null;
			throw error;
		}
	}

	private async hasFollowConfirm(page: Page): Promise<boolean> {
		const visible = await this.safeEvaluate(
			page,
			(selector: string) =>
				Array.from(document.querySelectorAll<HTMLElement>(selector)).some(
					(input) => input.checkVisibility(),
				),
			HANDLE_INPUT,
		);
		return visible === true;
	}

	private async confirmSocialFollow(page: Page) {
		const inputName =
			(await this.safeEvaluate(
				page,
				(selector: string) =>
					document
						.querySelector(selector)
						?.getAttribute('aria-label')
						?.replace(/^Your | handle$/g, '') ?? '',
				HANDLE_INPUT,
			)) ?? '';
		const platform = PLATFORM_BY_INPUT_NAME[inputName];
		const handle = platform ? this.socialHandles[platform]?.trim() : undefined;
		if (!handle) {
			await this.waitForManualFollowConfirm(page, inputName || 'social');
			return;
		}

		await this.safeEvaluate(page, fillInputs, HANDLE_INPUT, handle);

		// The button counts down first and restarts it when the server says
		// "too soon"; a rejected handle shows an alert.
		const deadline = Date.now() + 60_000;
		while (Date.now() < deadline) {
			const state = await this.safeEvaluate(
				page,
				(selector: string, confirmRe: string) => {
					const pending = Array.from(
						document.querySelectorAll<HTMLElement>(selector),
					).some((input) => input.checkVisibility());
					if (!pending) return 'done';
					const alert = Array.from(
						document.querySelectorAll<HTMLElement>('[role="alert"]'),
					).find((el) => el.checkVisibility() && el.textContent?.trim());
					if (alert) return `error:${alert.textContent?.trim()}`;
					const confirmPattern = new RegExp(confirmRe, 'i');
					const button = Array.from(document.querySelectorAll('button')).find(
						(el) =>
							confirmPattern.test((el.textContent || '').trim()) &&
							!el.disabled,
					);
					button?.click();
					return button ? 'clicked' : 'waiting';
				},
				HANDLE_INPUT,
				CONFIRM_FOLLOW_RE.source,
			);
			if (state === 'done') return;
			if (state?.startsWith('error:'))
				throw new Error(
					`StillHype did not accept your ${inputName} handle: ${state.slice(6)}`,
				);
			await this.wait(state === 'clicked' ? 1_000 : 300);
		}
		throw new Error(
			`StillHype did not confirm the ${inputName} follow in time.`,
		);
	}

	private async waitForManualFollowConfirm(page: Page, platform: string) {
		await page.bringToFront().catch(() => {});
		this.emitProgress(
			'handling_gates',
			`Type your own ${platform} handle in the remote browser and confirm the follow to continue.`,
			50,
			{ currentGate: 'social', browserActive: true, requiresAttention: true },
		);
		const deadline = Date.now() + 5 * 60_000;
		while (await this.hasFollowConfirm(page)) {
			if (Date.now() > deadline)
				throw new Error(
					`Confirm the ${platform} follow in the remote browser, then retry the gate download.`,
				);
			await this.wait(500);
		}
		this.emitProgress('handling_gates', `${platform} follow confirmed.`, 50, {
			currentGate: 'social',
			browserActive: true,
			requiresAttention: false,
		});
	}

	private async fillCommentIfNeeded(page: Page) {
		// The step shows a textarea; after OAuth its button is "Tap to confirm…".
		const needsComment = await this.safeEvaluate(
			page,
			(selector: string) => !!document.querySelector(selector),
			COMMENT_INPUT,
		);
		if (!needsComment) return;

		const comment = this.config.comment.trim();
		if (!comment) {
			throw new Error(
				'This StillHype gate requires SC_COMMENT before commenting on SoundCloud.',
			);
		}

		await this.safeEvaluate(page, fillInputs, COMMENT_INPUT, comment);
		await this.wait(200);
	}

	private async clickNextSoundcloudStep(page: Page): Promise<string | null> {
		return this.safeEvaluate(
			page,
			(pattern: string) => {
				const stepPattern = new RegExp(pattern, 'i');
				const btn = Array.from(document.querySelectorAll('button')).find(
					(el) =>
						stepPattern.test((el.textContent || '').trim()) && !el.disabled,
				);
				if (!btn) return null;
				const label = (btn.textContent || '').trim();
				btn.click();
				return label;
			},
			SC_STEP_BUTTON_RE.source,
		);
	}

	/**
	 * After a step click: either Verifying… (already authed) or same-tab OAuth.
	 * Avoid evaluate while the document is navigating away.
	 */
	private async waitForStepNavigation(
		page: Page,
	): Promise<'oauth' | 'verifying' | 'timeout'> {
		const deadline = Date.now() + 12_000;
		while (Date.now() < deadline) {
			const url = page.url();
			if (SC_AUTHORIZE_RE.test(url) || SC_OAUTH_CALLBACK_RE.test(url)) {
				return 'oauth';
			}
			const oauthTab = await findSoundcloudAuthorizePage(this.browser);
			if (oauthTab && oauthTab !== page) return 'oauth';

			if (STILLHYPE_ORIGIN_RE.test(url)) {
				if (await this.isVerifying(page)) return 'verifying';
				if (this.unlockUrl || (await this.hasUnlockControl(page)))
					return 'verifying';
			}
			await this.wait(200);
		}
		return 'timeout';
	}

	private async waitForLateOauth(page: Page, ms: number): Promise<boolean> {
		const deadline = Date.now() + ms;
		while (Date.now() < deadline) {
			const url = page.url();
			if (SC_AUTHORIZE_RE.test(url) || SC_OAUTH_CALLBACK_RE.test(url)) {
				return true;
			}
			if (await findSoundcloudAuthorizePage(this.browser)) return true;
			await this.wait(200);
		}
		return false;
	}

	/** Allow on authorize, then wait until we're back on stillhype.io/g/. */
	private async completeSoundcloudOauth() {
		const hardDeadline = Date.now() + 12 * 60_000;
		let deadline = Date.now() + 120_000;
		let nextAllowAt = 0;

		while (Date.now() < deadline) {
			const oauthPage = await findSoundcloudAuthorizePage(this.browser);
			if (!oauthPage) {
				const pages = await this.browser.pages(true);
				if (pages.some((page) => /stillhype\.io\/g\//i.test(page.url()))) {
					console.log('StillHype: returned from SoundCloud OAuth');
					await this.wait(1_500);
					return;
				}
			} else if (Date.now() >= nextAllowAt) {
				// The pause keeps a slow redirect from getting a second Allow click.
				if (await this.waitForSoundcloudLogin(oauthPage)) {
					deadline = Date.now() + 120_000;
				}
				if (await clickSoundcloudAllow(oauthPage)) {
					console.log('StillHype: SoundCloud Allow clicked');
					deadline = Math.max(
						deadline,
						Math.min(hardDeadline, Date.now() + 120_000),
					);
					nextAllowAt = Date.now() + 8_000;
				}
			}
			await this.wait(400);
		}

		// The query can hold OAuth codes.
		const tabs = (await this.browser.pages(true)).map(
			(page) => page.url().split(/[?#]/)[0],
		);
		throw new Error(
			`Timed out waiting for SoundCloud OAuth Allow / StillHype callback. Open tabs: ${tabs.join(', ')}`,
		);
	}

	/** Gets the file's URL from the unlock button or link and saves the file. */
	private async handleUnlock(page: Page): Promise<string> {
		this.emitProgress('handling_gates', 'Unlocking StillHype download...', 75);
		if (!this.unlockUrl) {
			this.unlockError = null;
			const href = await this.safeEvaluate(
				page,
				(pattern: string) => {
					const unlockPattern = new RegExp(pattern, 'i');
					const control = Array.from(
						document.querySelectorAll<HTMLButtonElement | HTMLAnchorElement>(
							'button:enabled, a',
						),
					).find((el) => unlockPattern.test((el.textContent || '').trim()));
					if (control instanceof HTMLAnchorElement) {
						if (/^https?:/i.test(control.href)) return control.href;
					}
					control?.click();
					return null;
				},
				UNLOCK_BUTTON_RE.source,
			);
			this.unlockUrl ??= href;
		}
		const deadline = Date.now() + 30_000;
		while (!this.unlockUrl) {
			if (this.unlockError) {
				throw new Error(
					`StillHype refused to unlock the download: ${this.unlockError}`,
				);
			}
			if (Date.now() > deadline) {
				throw new Error('StillHype did not return a download link.');
			}
			await this.wait(200);
		}
		return this.saveUnlockedFile(page, this.unlockUrl);
	}

	/**
	 * External-download gates unlock the artist's own link (Drive, Dropbox, …),
	 * which the site just opens; fetch it like any other direct link.
	 */
	private async saveUnlockedFile(page: Page, url: string): Promise<string> {
		const destination = this.externalDownload
			? await resolveGateUrlOrFollow(url).catch(() => null)
			: null;
		if (destination?.provider === 'bandcamp') {
			return this.downloadFromBandcamp(
				page,
				destination.url,
				this.downloadOptions,
			);
		}
		if (destination && destination.provider !== 'direct') {
			throw new Error(
				`StillHype unlocked an external ${destination.provider} link (${destination.url}). Download that link as its own job.`,
			);
		}
		return this.downloadFile(destination?.url ?? url);
	}
}
