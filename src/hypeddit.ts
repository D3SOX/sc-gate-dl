import type { Page } from 'puppeteer-core';
import type { BandcampGateOptions } from './bandcampGate';
import { captureBrowserDownload } from './downloadStream';
import { GateDownloader } from './gateDownloader';
import { inspectHypedditPage } from './hypedditLinks';
import * as Selectors from './selectors';
import { visitSocialPopup } from './socialPopup';
import {
	completeSpotifyAuthorization,
	missingSpotifyCookiesError,
} from './spotifyAuth';
import { isBandcampUrl, REPO_URL } from './utils';

/** A gate page's Download button, or a smart link's list of platforms. */
const HYPEDDIT_PAGE_READY = `${Selectors.DOWNLOAD_PROCESS_BUTTON}, .hype-smart-link-list-section`;

interface GateDefinition {
	label: string;
	/** An either-or group takes its least difficult step. */
	difficulty: number;
	/** Links to the accounts the step still wants visited. */
	undone?: string;
	/** Defaults to `handleSocialStep`. */
	handler?: (page: Page) => Promise<void>;
}

export class HypedditDownloader extends GateDownloader {
	private downloadFilename: string | null = null;
	private downloadOptions: BandcampGateOptions = {};
	private readonly gateDefinitions: Record<string, GateDefinition> = {
		email: {
			label: 'Email',
			difficulty: 1,
			handler: (p) => this.handleEmailSlide(p),
		},
		sc: {
			label: 'SoundCloud',
			difficulty: 3,
			undone: '#soundcloud_status .hype-btn-soundcloud.undone',
		},
		ig: {
			label: 'Instagram',
			difficulty: 2,
			undone: '#instagram_status .hype-btn-instagram.undone',
		},
		tk: {
			label: 'TikTok',
			difficulty: 2,
			undone: '#tiktok_status .hype-btn-tiktok.undone',
		},
		yt: {
			label: 'YouTube',
			difficulty: 2,
			undone: '#youtube_status .hype-btn-youtube.undone',
		},
		fb: {
			label: 'Facebook',
			difficulty: 2,
			handler: (p) => this.handleFacebookSlide(p),
		},
		// Some gates want an OAuth connect (`#login_to_tw`) with an X account instead.
		tw: {
			label: 'X (Twitter)',
			difficulty: 4,
			undone: '#twitter_status a.undone',
		},
		dn: {
			label: 'Donation',
			difficulty: 1,
			handler: (p) => this.handleDonationSlide(p),
		},
		// Apple Music (MusicKit) and Deezer authorize the fan's own account.
		ap: { label: 'Apple Music', difficulty: 5 },
		dz: { label: 'Deezer', difficulty: 5 },
		bc: { label: 'Bandcamp', difficulty: 4 },
		sp: {
			label: 'Spotify',
			difficulty: 3,
			handler: (p) => this.handleSpotifySlide(p),
		},
		dw: {
			label: 'Download',
			difficulty: 0,
			handler: (p) => this.handleDownloadSlide(p),
		},
	};

	async downloadAudio(
		url: string,
		options: BandcampGateOptions = {},
	): Promise<string | null> {
		this.downloadOptions = options;
		console.log('Navigating to Hypeddit post...');
		this.emitProgress('handling_gates', 'Navigating to Hypeddit post...', 25);

		const page = await this.browser.newPage();
		try {
			await page.setViewport({ width: 1920, height: 1080 });
			// The gate or smart link list is in the HTML the server sends, and the
			// Download button works from DOMContentLoaded, so this skips the images
			// and analytics that load and network idle would wait for.
			await page.goto(url, {
				waitUntil: 'domcontentloaded',
				timeout: 60_000,
			});
			await page.waitForSelector(HYPEDDIT_PAGE_READY);

			// Some Hypeddit URLs resolve to a smart link "selection" page that lists multiple
			// platforms (Bandcamp, Hypeddit, etc.). In that case we need to follow the
			// Hypeddit anchor before we can run the gate flow.
			const visited = new Set([page.url()]);
			for (let hop = 0; hop < 5; hop++) {
				const hypedditUrl = inspectHypedditPage(
					await page.content(),
					page.url(),
				);
				if (!hypedditUrl) break;
				if (visited.has(hypedditUrl))
					throw new Error('Hypeddit smartlink loop detected.');
				visited.add(hypedditUrl);
				console.log(
					`Smart link selection page detected, following Hypeddit URL: ${hypedditUrl}`,
				);
				this.emitProgress(
					'handling_gates',
					'Following Hypeddit smart link...',
					27,
				);
				await page.goto(hypedditUrl, {
					waitUntil: 'domcontentloaded',
					timeout: 60_000,
				});
				await page.waitForSelector(HYPEDDIT_PAGE_READY);
			}

			await page.waitForSelector(Selectors.DOWNLOAD_PROCESS_BUTTON);
			await page.click(Selectors.DOWNLOAD_PROCESS_BUTTON);
			await this.wait(500);
			await page.waitForSelector(Selectors.ALL_STEPS_CONTAINER);

			const groups = (
				await page.evaluate(
					(allStepsDivsSelector) =>
						Array.from(
							document.querySelectorAll(allStepsDivsSelector),
							(div) => div.classList.item(0) ?? '',
						),
					Selectors.ALL_STEPS_CHILD_DIVS,
				)
			).filter(Boolean);
			console.log('Hypeddit gates found', groups);
			this.spotifySkippable = (await page.$('#skipper_sp')) !== null;

			// Progress runs from 30% to 80%.
			for (const [index, group] of groups.entries()) {
				const choices = group.split('|').filter(Boolean);
				const gateName = this.pickPreferredGate(choices);
				const gate = this.gateDefinitions[gateName];
				if (!gate) {
					throw new Error(
						`No handler found for gate ${gateName}. Please create an issue about this on ${REPO_URL}/issues`,
					);
				}
				if (choices.length > 1) {
					console.log(
						`Hypeddit OR gate found (${group}), selected ${gateName}`,
					);
					await this.selectOrGate(page, gateName);
				}

				console.log(`Now handling ${gateName} gate...`);
				this.emitProgress(
					'handling_gates',
					`Handling ${gate.label} gate...`,
					30 + (index * 50) / groups.length,
					{ currentGate: gateName },
				);
				await (gate.handler
					? gate.handler(page)
					: this.handleSocialStep(page, gateName, gate));
				console.log(`✓ ${gateName} gate handled successfully`);
				// Let the step carousel's 0.4s slide finish before the next click.
				await this.wait(500);
			}

			return this.downloadFilename;
		} finally {
			await page.close().catch(() => {});
		}
	}

	private async handleEmailSlide(page: Page) {
		await page.waitForSelector(Selectors.EMAIL_NEXT_BUTTON);
		// not all email gates require entering a name
		if (await page.$(Selectors.EMAIL_NAME_INPUT)) {
			if (!this.config.name) {
				throw new Error(
					'This Hypeddit gate requires a name. Set GATE_NAME in your .env file.',
				);
			}
			await page.type(Selectors.EMAIL_NAME_INPUT, this.config.name);
		}
		if (!this.config.email) {
			throw new Error(
				'This Hypeddit gate requires an email. Set GATE_EMAIL in your .env file.',
			);
		}
		await page.type(Selectors.EMAIL_ADDRESS_INPUT, this.config.email);
		await page.click(Selectors.EMAIL_NEXT_BUTTON);
		await this.waitForEmailAccepted(page);
	}

	// Hypeddit checks the address (/verifyEmailAddress) before it moves the
	// slide on. Until then the email slide covers the next step's buttons.
	private async waitForEmailAccepted(page: Page) {
		const result = await page
			.waitForFunction(
				() => {
					const step = document.querySelector('#step_email');
					if (!step || step.closest('.move-left')) return 'accepted';
					const captcha = document.querySelector('#gatePreviewCaptcha');
					if (captcha && !captcha.classList.contains('hide')) return 'captcha';
					const error = Array.from(
						step.querySelectorAll<HTMLElement>(
							'.hype-invalid-feedback, .error-msg',
						),
						(element) => element.innerText.trim(),
					).find(Boolean);
					return error ? `error:${error}` : false;
				},
				{ timeout: 30_000 },
			)
			.then((handle) => handle.jsonValue() as Promise<string>)
			.catch(() => 'timeout');
		if (result === 'accepted') return;
		if (result === 'captcha') {
			return this.finishByHand(
				page,
				'email',
				'Email',
				'Solve the Hypeddit captcha in the remote browser and press Next to continue.',
			);
		}
		if (result.startsWith('error:'))
			throw new Error(
				`Hypeddit rejected the email step (${result.slice(6)}). Check GATE_EMAIL and GATE_NAME.`,
			);
		throw new Error('Hypeddit did not accept the email step in time.');
	}

	/**
	 * Takes the skip a step offers, or visits its accounts. Hypeddit does not
	 * check what happened there. Whatever is left needs a person.
	 */
	private async handleSocialStep(
		page: Page,
		gate: string,
		{ label, undone }: GateDefinition,
	) {
		await page.waitForSelector(`#step_${gate}`, { visible: true });
		if (await this.clickIfVisible(page, `#skipper_${gate}`)) return;
		if (
			undone &&
			(await this.visitPopupButtons(page, undone, `#skipper_${gate}_next`))
		)
			return;
		await this.finishByHand(page, gate, label);
	}

	private async clickIfVisible(page: Page, selector: string): Promise<boolean> {
		const button = await page.$(selector);
		if (!(await button?.isVisible())) return false;
		await button?.evaluate((element) => (element as HTMLElement).click());
		return true;
	}

	/** Waits for someone to finish the step in the visible browser. */
	private async finishByHand(
		page: Page,
		gate: string,
		label: string,
		task = `Complete the ${label} step in the remote browser to continue.`,
	) {
		if (this.config.browserMode !== 'headed') {
			throw new Error(
				`Hypeddit's ${label} step needs a person. Retry the gate download with a visible (headed) browser.`,
			);
		}
		await page.bringToFront();
		this.emitProgress('handling_gates', task, 50, {
			currentGate: gate,
			browserActive: true,
			requiresAttention: true,
		});
		try {
			await this.waitForStepDone(page, gate, 120_000);
		} catch (cause) {
			throw new Error(
				`Complete the ${label} step in the remote browser, then retry the gate download.`,
				{ cause },
			);
		}
		this.emitProgress('handling_gates', `${label} step completed.`, 50, {
			currentGate: gate,
			browserActive: true,
			requiresAttention: false,
		});
	}

	/** A finished slide moves left (opacity 0) instead of being hidden. */
	private async waitForStepDone(page: Page, gate: string, timeout: number) {
		await page.waitForFunction(
			(selector) => {
				const step = document.querySelector(selector);
				return !step?.checkVisibility() || !!step.closest('.move-left');
			},
			{ timeout, signal: this.signal },
			`#step_${gate}`,
		);
	}

	// Donations are optional; Hypeddit cannot verify a PayPal payment.
	private async handleDonationSlide(page: Page) {
		await page.waitForSelector('#step_dn', { visible: true });
		// "Skip donation" only advances the slide, like the page's Next buttons.
		if (await this.clickIfVisible(page, '#step_dn a.myCarouselSocialSection'))
			return;
		if (await this.clickIfVisible(page, '#skipper_dn')) return;
		throw new Error(
			`Hypeddit donation step has no skip link. Please create an issue about this on ${REPO_URL}/issues`,
		);
	}

	/**
	 * Visit each pending account popup, then use the Next the page offers.
	 * Returns false when the step needs another way through.
	 */
	private async visitPopupButtons(
		page: Page,
		undoneSelector: string,
		nextSelector: string,
	): Promise<boolean> {
		let visited = false;
		while (true) {
			const button = await page.$(undoneSelector);
			if (!button) break;
			try {
				if (!(await button.isVisible())) break;
				if (!(await visitSocialPopup(page, button))) break;
				visited = true;
				await page.waitForFunction(
					(element) =>
						!element.isConnected || !element.classList.contains('undone'),
					{ timeout: 10_000 },
					button,
				);
			} catch {
				break;
			} finally {
				await button.dispose();
			}
		}
		if (visited) {
			await page
				.waitForSelector(nextSelector, { visible: true, timeout: 10_000 })
				.catch(() => {});
		}
		return this.clickIfVisible(page, nextSelector);
	}

	private async handleFacebookSlide(page: Page) {
		await page.waitForSelector(Selectors.FB_NEXT_BUTTON);
		await page.click(Selectors.FB_NEXT_BUTTON);
	}

	private async handleSpotifySlide(page: Page) {
		await page.waitForSelector('#step_sp', { visible: true });
		if (await this.clickIfVisible(page, '#skipper_sp')) return;
		if (!this.hasSpotifyCookies) throw missingSpotifyCookiesError('Hypeddit');

		await page.waitForSelector(Selectors.SP_LOGIN_BUTTON);
		const optOut = await page.$(Selectors.SP_OPT_OUT_OPTION);
		await optOut?.click();
		await page.click(Selectors.SP_LOGIN_BUTTON);

		// Hypeddit's callback moves the slide on. An app that is already
		// authorized gets there without a consent page to see.
		const done = this.waitForStepDone(page, 'sp', 90_000).catch((cause) => {
			throw new Error('Hypeddit did not record the Spotify step in time.', {
				cause,
			});
		});
		await Promise.race([
			done,
			completeSpotifyAuthorization(this.browser, this.signal).then(() => done),
		]);
	}

	private async handleDownloadSlide(page: Page) {
		await page.waitForSelector(Selectors.DW_DOWNLOAD_BUTTON, { visible: true });
		const linkGate = await page.$eval(
			Selectors.DW_DOWNLOAD_BUTTON,
			(button) => button.getAttribute('data-type') === 'linkGate',
		);
		if (linkGate) {
			const origin = new URL(page.url()).origin;
			const unlocked = page.waitForResponse(
				(response) => {
					const url = new URL(response.url());
					return url.origin === origin && url.pathname === '/gate/download/ul';
				},
				{ timeout: 60_000 },
			);
			const [response] = await Promise.all([
				unlocked,
				page.click(Selectors.DW_DOWNLOAD_BUTTON),
			]);
			const result = (await response.json()) as {
				download_status?: boolean;
				custom_redirection_url?: string;
			};
			if (!result.download_status || !result.custom_redirection_url)
				throw new Error(
					'Hypeddit did not grant access to the unlocked destination. Review the gate in the remote browser.',
				);
			const destination = result.custom_redirection_url;

			if (isBandcampUrl(destination)) {
				this.downloadFilename = await this.downloadFromBandcamp(
					page,
					destination,
					this.downloadOptions,
				);
			} else {
				// Cancel the gate page's delayed navigation; fetch the granted file once.
				await page.goto('about:blank');
				this.downloadFilename = await this.downloadFile(destination);
			}
			return;
		}
		this.emitProgress('handling_gates', 'Preparing download...', 75);
		this.downloadFilename = await captureBrowserDownload(page, {
			label: 'Hypeddit',
			click: () => page.click(Selectors.DW_DOWNLOAD_BUTTON),
			signal: this.signal,
			onProgress: this.progressCallback,
		});
	}

	/** Set per post: whether its Spotify step offers a skip button. */
	private spotifySkippable = false;

	private gateDifficulty(gateName: string): number {
		const difficulty =
			this.gateDefinitions[gateName]?.difficulty ?? Number.MAX_SAFE_INTEGER;
		// Without cookies the Spotify handler fails unless the gate offers a skip;
		// a manual step can still pass.
		return gateName === 'sp' &&
			!this.hasSpotifyCookies &&
			!this.spotifySkippable
			? 6
			: difficulty;
	}

	private pickPreferredGate(candidates: string[]): string {
		if (!candidates.length)
			throw new Error('No preferred gate could be selected from OR gate group');
		return candidates.reduce((best, curr) =>
			this.gateDifficulty(curr) < this.gateDifficulty(best) ? curr : best,
		);
	}

	private async selectOrGate(page: Page, gate: string): Promise<void> {
		// A visible step means that a choice was already made.
		const step = await page.$(`#step_${gate}`);
		if (await step?.isVisible()) return;
		const option = await page.waitForSelector(
			`a[onclick*="jumpGate(this,'${gate}')"]`,
			{ visible: true, timeout: 30_000 },
		);
		await option?.evaluate((element) => (element as HTMLElement).click());
		await this.wait(500);
	}
}
