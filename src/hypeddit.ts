import { Presets, SingleBar } from 'cli-progress';
import type { Browser, CookieData, Page } from 'puppeteer';
import {
	BandcampGateDownloader,
	type BandcampGateOptions,
} from './bandcampGate';
import {
	browserModeToLaunchOptions,
	CancellableBrowserLaunch,
} from './browserLaunch';
import { DirectDownloader } from './directDownload';
import { progressBarStream } from './downloadStream';
import { inspectHypedditPage } from './hypedditLinks';
import { PhaseTimer } from './phaseTimer';
import Selectors from './selectors';
import { visitSocialPopup } from './socialPopup';
import { loadSoundcloudCookies } from './soundcloudAuth';
import {
	clickSoundcloudAllow,
	signInToSoundcloud,
	waitForSoundcloudLogin,
} from './soundcloudLogin';
import { completeSpotifyAuthorization } from './spotifyAuth';
import type {
	GateConfig,
	JobProgress,
	JobStage,
	ProgressCallback,
} from './types';
import { isBandcampUrl, loadCookies, REPO_URL, timeout } from './utils';

/** A gate page's Download button, or a smart link's list of platforms. */
const HYPEDDIT_PAGE_READY = `${Selectors.DOWNLOAD_PROCESS_BUTTON}, .hype-smart-link-list-section`;
// Steps that selectors.ts does not cover yet; markup from live gates.
const DN_STEP = '#step_dn';
// "Skip donation" only advances the slide, like the page's Next buttons.
const DN_SKIP_LINK = '#step_dn a.myCarouselSocialSection';
const DN_SKIPPER_BUTTON = '#skipper_dn';
const TW_STEP = '#step_tw';
const TW_SKIPPER_BUTTON = '#skipper_tw';
const TW_STATUS_UNDONE_BUTTON = '#twitter_status a.undone';
const TW_NEXT_BUTTON = '#skipper_tw_next';

// Steps that may need someone at the remote browser, with their skip button.
const MANUAL_STEPS = {
	bc: { step: Selectors.BC_STEP, skip: Selectors.BC_SKIPPER_BUTTON },
	ig: { step: '#step_ig', skip: Selectors.IG_SKIPPER_BUTTON },
	// X OAuth connect (`#login_to_tw`) needs an X account.
	tw: { step: TW_STEP, skip: TW_SKIPPER_BUTTON },
	// Apple Music (MusicKit) and Deezer authorize the fan's own account.
	ap: { step: '#step_ap', skip: '#skipper_ap' },
	dz: { step: '#step_dz', skip: '#skipper_dz' },
} as const;

interface GateDefinition {
	name: string;
	label: string;
	difficulty: number;
	handler: (page: Page) => Promise<void>;
}

export class HypedditDownloader {
	private browser!: Browser; // null-asserted because it is initialized async and every call to it comes logically after the init
	private readonly browserLaunch = new CancellableBrowserLaunch();
	private downloadFilename: string | null = null;
	private config: GateConfig;
	private spotifyCookiesExists = false;
	private progressCallback: ProgressCallback | null = null;
	private cancelPendingDownloadWait: (() => void) | null = null;
	private readonly downloadStartTimeoutMs = 60_000;
	private destinationDownloader:
		| BandcampGateDownloader
		| DirectDownloader
		| null = null;
	private downloadOptions: BandcampGateOptions = {};
	downloadMethod: 'gate' | 'bandcamp-stream' = 'gate';
	private readonly gateDefinitions: GateDefinition[] = [
		{
			name: 'email',
			label: 'Email',
			difficulty: 1,
			handler: (p) => this.handleEmailSlide(p),
		},
		{
			name: 'sc',
			label: 'SoundCloud',
			difficulty: 3,
			handler: (p) => this.handleSoundcloudSlide(p),
		},
		{
			name: 'ig',
			label: 'Instagram',
			difficulty: 2,
			handler: (p) => this.handleInstagramSlide(p),
		},
		{
			name: 'tk',
			label: 'TikTok',
			difficulty: 2,
			handler: (p) => this.handleTiktokSlide(p),
		},
		{
			name: 'yt',
			label: 'YouTube',
			difficulty: 2,
			handler: (p) => this.handleYoutubeSlide(p),
		},
		{
			name: 'fb',
			label: 'Facebook',
			difficulty: 2,
			handler: (p) => this.handleFacebookSlide(p),
		},
		{
			name: 'tw',
			label: 'X (Twitter)',
			difficulty: 4,
			handler: (p) => this.handleTwitterSlide(p),
		},
		{
			name: 'dn',
			label: 'Donation',
			difficulty: 1,
			handler: (p) => this.handleDonationSlide(p),
		},
		{
			name: 'ap',
			label: 'Apple Music',
			difficulty: 5,
			handler: (p) => this.handleOptionalSocialSlide(p, 'Apple Music', 'ap'),
		},
		{
			name: 'dz',
			label: 'Deezer',
			difficulty: 5,
			handler: (p) => this.handleOptionalSocialSlide(p, 'Deezer', 'dz'),
		},
		{
			name: 'bc',
			label: 'Bandcamp',
			difficulty: 4,
			handler: (p) => this.handleBandcampSlide(p),
		},
		{
			name: 'sp',
			label: 'Spotify',
			difficulty: 3,
			handler: (p) => this.handleSpotifySlide(p),
		},
		{
			name: 'dw',
			label: 'Download',
			difficulty: 0,
			handler: (p) => this.handleDownloadSlide(p),
		},
	];

	constructor(config: GateConfig) {
		this.config = config;
	}

	private getGateDefinition(gateName: string) {
		return this.gateDefinitions.find((gate) => gate.name === gateName);
	}

	setProgressCallback(callback: ProgressCallback): void {
		this.progressCallback = callback;
	}

	private emitProgress(
		stage: JobStage,
		message: string,
		percent: number,
		extra?: Partial<JobProgress>,
	): void {
		if (this.progressCallback) {
			this.progressCallback(stage, message, percent, extra);
		}
	}

	async initialize() {
		this.browser = await this.browserLaunch.launch({
			...browserModeToLaunchOptions(this.config.browserMode),
			userDataDir: this.config.userDataDir ?? './browser-data',
		});

		// Load and set cookies at browser context level to make them available to all pages
		const browserContext = this.browser.defaultBrowserContext();
		const soundCloudCookies = await loadSoundcloudCookies();
		await browserContext.setCookie(...soundCloudCookies);
		this.spotifyCookiesExists = await Bun.file('spotify-cookies.json').exists();
		if (this.spotifyCookiesExists) {
			const spotifyCookies = await loadCookies('spotify-cookies.json');
			await browserContext.setCookie(...spotifyCookies);
		}
	}

	async handlePossibleCaptcha(page: Page) {
		const captchaContainer = await page.$(
			Selectors.SOUNDCLOUD_CAPTCHA_CONTAINER,
		);
		if (!captchaContainer) {
			console.log('No captcha found, we can continue');
			return;
		}
		// find iframe
		const captchaIframe = await page.$(Selectors.SOUNDCLOUD_CAPTCHA_IFRAME);
		if (!captchaIframe) {
			throw new Error('Captcha iframe not found');
		}
		await timeout(10_000);

		console.log('Captcha iframe found');
		const frame = await captchaIframe.contentFrame();

		// Wait for slider inside the iframe
		await frame.waitForSelector(Selectors.SOUNDCLOUD_CAPTCHA_SLIDER, {
			timeout: 50_000,
		});

		const slider = await frame.$(Selectors.SOUNDCLOUD_CAPTCHA_SLIDER);
		if (!slider) {
			throw new Error('Slider not found');
		}
		const iframeBox = await captchaIframe.boundingBox();
		if (!iframeBox) {
			throw new Error('Iframe bounding box not found');
		}

		const sliderBox = await slider.boundingBox();
		if (!sliderBox) {
			throw new Error('Slider bounding box not found');
		}

		const sliderTrack = await frame.$(Selectors.SOUNDCLOUD_CAPTCHA_TRACK);
		if (!sliderTrack) {
			throw new Error('Slider track not found');
		}
		const trackBox = await sliderTrack.boundingBox();
		if (!trackBox) {
			throw new Error('Track bounding box not found');
		}

		// Puppeteer reports boxes relative to the main page, also inside the
		// captcha iframe, so they need no iframe offset.
		// Start from the center of the slider handle
		const startX = sliderBox.x + sliderBox.width / 2;
		const startY = sliderBox.y + sliderBox.height / 2;
		// End at the right edge of the track
		const endX = trackBox.x + trackBox.width - sliderBox.width / 2;
		const endY = startY; // Keep same Y position

		console.log('Dragging slider from', startX, 'to', endX);

		// Perform the drag using the page's mouse API with absolute coordinates
		await page.mouse.move(startX, startY); // Move to slider center
		await page.mouse.down(); // Press mouse button
		await page.mouse.move(endX, endY, { steps: 20 }); // Smooth movement to the right
		await timeout(500);
		await page.mouse.up(); // Release mouse button

		console.log('Drag performed');

		// wait for the captcha to be solved
		try {
			await page.waitForSelector(Selectors.SOUNDCLOUD_CAPTCHA_CONTAINER, {
				hidden: true,
				timeout: 5_000,
			});
		} catch {
			this.emitProgress(
				'handling_gates',
				'Solve the SoundCloud captcha in the browser to continue...',
				50,
				{
					currentGate: 'captcha',
					browserActive: this.config.browserMode === 'headed',
					requiresAttention: true,
				},
			);
			await page.waitForSelector(Selectors.SOUNDCLOUD_CAPTCHA_CONTAINER, {
				hidden: true,
				timeout: 120_000,
			});
		}
	}

	/** `signInCookies`: a session from `soundcloudSessionFromFirefox`. */
	async prepareLogins(signInCookies?: CookieData[]) {
		await signInToSoundcloud(this.browser, {
			solveCaptcha: (page) => this.handlePossibleCaptcha(page),
			signInCookies,
		});

		if (this.spotifyCookiesExists) {
			const spotifyPage = await this.browser.newPage();
			spotifyPage.setViewport({ width: 1920, height: 1080 });
			await spotifyPage.goto('http://accounts.spotify.com/');
			await spotifyPage.waitForNetworkIdle({ timeout: 30_000, idleTime: 10 });
			await Promise.all([
				spotifyPage.click(Selectors.SPOTIFY_ACCOUNT_SETTINGS_LINK),
				spotifyPage.waitForNavigation({ waitUntil: 'domcontentloaded' }),
			]);
			await spotifyPage.waitForNetworkIdle({ timeout: 30_000, idleTime: 10 });
			await spotifyPage.close();
		}
	}

	async downloadAudio(
		url: string,
		options: BandcampGateOptions = {},
	): Promise<string | null> {
		this.downloadOptions = options;
		this.downloadMethod = 'gate';
		console.log('Navigating to Hypeddit post...');
		this.emitProgress('handling_gates', 'Navigating to Hypeddit post...', 25);

		const timer = new PhaseTimer('Hypeddit');
		let outcome = 'stopped';
		const page = await this.browser.newPage();
		try {
			await page.setViewport({ width: 1920, height: 1080 });
			await timer.time('page load', async () => {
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
			});
			// click the download button
			await page.click(Selectors.DOWNLOAD_PROCESS_BUTTON);
			await timeout(500);
			await page.waitForSelector(Selectors.ALL_STEPS_CONTAINER);

			// fetch gates by getting all divs with their first CSS class inside #all_steps
			const rawGateNames = await page.evaluate((allStepsDivsSelector) => {
				return Array.from(
					document.querySelectorAll<HTMLDivElement>(allStepsDivsSelector),
				).map((div) => div.classList.item(0));
			}, Selectors.ALL_STEPS_CHILD_DIVS);
			console.log('Hypeddit gates found', rawGateNames);
			// Only an either-or group with Spotify needs to know about its skip.
			this.spotifySkippable =
				rawGateNames.some(
					(name) => name?.includes('|') && name.split('|').includes('sp'),
				) &&
				(await page.$(Selectors.SP_SKIPPER_BUTTON).catch(() => null)) !== null;

			const normalizedGates = rawGateNames.flatMap((rawGateName) => {
				if (!rawGateName) {
					return [];
				}
				if (!rawGateName.includes('|')) {
					return [{ gateName: rawGateName, candidates: [rawGateName] }];
				}
				const candidates = rawGateName.split('|').filter(Boolean);
				const preferredGate = this.pickPreferredGate(candidates);
				console.log(
					`Hypeddit OR gate found (${rawGateName}), selected ${preferredGate}`,
				);
				return [{ gateName: preferredGate, candidates }];
			});

			// Calculate progress per gate (from 30% to 80%)
			const totalGates = normalizedGates.length;
			const progressPerGate = totalGates > 0 ? 50 / totalGates : 50;
			let gateIndex = 0;

			// go through all gate names and call the corresponding gate handler
			for (const { gateName, candidates } of normalizedGates) {
				const gateDefinition = this.getGateDefinition(gateName);
				if (!gateDefinition) {
					throw new Error(
						`No handler found for gate ${gateName}. Please create an issue about this on ${REPO_URL}/issues`,
					);
				}

				if (candidates.length > 1) {
					await timer.time('either-or choice', () =>
						this.selectOrGate(page, candidates, gateName),
					);
				}

				const { label: gateLabel, handler: gateHandler } = gateDefinition;

				const currentProgress = 30 + gateIndex * progressPerGate;

				console.log(`Now handling ${gateName} gate...`);
				this.emitProgress(
					'handling_gates',
					`Handling ${gateLabel} gate...`,
					currentProgress,
					{ currentGate: gateName },
				);

				await timer.time(`${gateName} gate`, () => gateHandler(page));

				console.log(`✓ ${gateName} gate handled successfully`);
				gateIndex++;
				// Let the step carousel's 0.4s slide finish before the next click.
				await timeout(500);
			}

			if (this.downloadFilename) outcome = 'finished';
			return this.downloadFilename;
		} finally {
			console.log(timer.summary(outcome));
			// browser is no longer needed
			await page.close().catch(() => {});
		}
	}

	async close() {
		await this.destinationDownloader?.close();
		this.cancelPendingDownloadWait?.();
		this.cancelPendingDownloadWait = null;
		await this.browserLaunch.close();
	}

	private async handleEmailSlide(page: Page) {
		const nextButton = await page.waitForSelector(Selectors.EMAIL_NEXT_BUTTON);
		if (!nextButton) {
			throw new Error('Next button not found');
		}
		// not all email gates require entering a name
		const emailNameInput = await page.$(Selectors.EMAIL_NAME_INPUT);
		if (emailNameInput) {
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
		await nextButton.click();
		await this.waitForEmailAccepted(page);
	}

	// Hypeddit checks the address (/verifyEmailAddress) before it moves the
	// slide on. Until then the email slide covers the next step's buttons.
	private async waitForEmailAccepted(page: Page) {
		const outcome = () =>
			page
				.waitForFunction(
					() => {
						const step = document.querySelector('#step_email');
						if (!step || step.closest('.move-left')) return 'accepted';
						const captcha = document.querySelector('#gatePreviewCaptcha');
						if (captcha && !captcha.classList.contains('hide'))
							return 'captcha';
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
				.then((handle) => handle.jsonValue() as Promise<string>);
		let result = await outcome().catch(() => 'timeout');
		if (result === 'captcha') {
			await page.bringToFront();
			this.emitProgress(
				'handling_gates',
				'Solve the Hypeddit captcha in the remote browser and press Next to continue.',
				50,
				{ currentGate: 'email', browserActive: true, requiresAttention: true },
			);
			result = await page
				.waitForFunction(
					() => {
						const step = document.querySelector('#step_email');
						return !step || !!step.closest('.move-left');
					},
					{ timeout: 120_000 },
				)
				.then(() => 'accepted')
				.catch(() => 'timeout');
			this.emitProgress(
				'handling_gates',
				result === 'accepted'
					? 'Email step completed.'
					: 'Hypeddit email step timed out.',
				50,
				{ currentGate: 'email', browserActive: true, requiresAttention: false },
			);
		}
		if (result === 'accepted') return;
		if (result.startsWith('error:'))
			throw new Error(
				`Hypeddit rejected the email step (${result.slice(6)}). Check GATE_EMAIL and GATE_NAME.`,
			);
		throw new Error('Hypeddit did not accept the email step in time.');
	}

	// Handles gates that list individual action buttons (follow/like/repost/...)
	// which each open a popup and mark themselves as done on click. Hypeddit does
	// not verify the actions were actually performed, so closing the popup is enough.
	private async handleSocialButtonsSlide(
		page: Page,
		platform: string,
		options: {
			statusButtonSelector: string;
			undoneButtonSelector: string;
			nextButtonSelector: string;
			windowUrlPart: string;
		},
	) {
		const {
			statusButtonSelector,
			undoneButtonSelector,
			nextButtonSelector,
			windowUrlPart,
		} = options;

		await page.waitForSelector(statusButtonSelector);
		// click each button that is not done yet
		// loop until there are no more buttons with the undone class
		while (true) {
			// try to find a button that's not done
			const button = await page.$(undoneButtonSelector);
			if (!button) {
				break;
			}

			await page.click(undoneButtonSelector);

			// wait for the popup window to appear (with timeout)
			let popupWindow: Page | undefined;
			const maxWaitTime = 5000;
			const startTime = Date.now();
			while (!popupWindow && Date.now() - startTime < maxWaitTime) {
				const pages = await this.browser.pages(true);
				popupWindow = pages.find(
					(window) => window !== page && window.url().includes(windowUrlPart),
				);
				if (!popupWindow) {
					await timeout(200);
				}
			}

			if (!popupWindow) {
				throw new Error(`${platform} window not found after clicking button`);
			}
			await popupWindow.close();

			// The button's onclick drops `undone` as it opens the popup.
			await page
				.waitForFunction(
					(element) =>
						!element.isConnected || !element.classList.contains('undone'),
					{ timeout: 4_000 },
					button,
				)
				.catch(() => {});
			await button.dispose();
		}

		// then we can click next
		await page.waitForSelector(nextButtonSelector);
		await page.click(nextButtonSelector);
	}

	private async handleSoundcloudSlide(page: Page) {
		// check if #skipper_sc exists, if yes we can just click it to skip this step
		const skipperSc = await page.evaluate((skipperScSelector) => {
			return document.querySelector(skipperScSelector) !== null;
		}, Selectors.SC_SKIPPER_BUTTON);
		if (skipperSc) {
			console.log('Soundcloud gate can be skipped for this post. Skipping...');
			await page.click(Selectors.SC_SKIPPER_BUTTON);
			return;
		}

		// Hypeddit no longer connects to SoundCloud via OAuth: the gate now lists
		// individual follow/like/comment/repost buttons that each open a popup and
		// are marked done on click, just like the Instagram/TikTok gates.
		const statusButtons = await page.$(Selectors.SC_STATUS_BUTTON);
		if (statusButtons) {
			await this.handleSocialButtonsSlide(page, 'SoundCloud', {
				statusButtonSelector: Selectors.SC_STATUS_BUTTON,
				undoneButtonSelector: Selectors.SC_STATUS_UNDONE_BUTTON,
				nextButtonSelector: Selectors.SC_NEXT_BUTTON,
				windowUrlPart: 'soundcloud.com',
			});
			return;
		}

		// legacy OAuth connect flow
		// not all hypeddit soundcloud gates have a comment text field, if it does not exist we can skip this
		const scCommentText = await page.$(Selectors.SC_COMMENT_TEXT_INPUT);
		if (scCommentText) {
			// if it exists, we need to enter a comment
			await page.type(Selectors.SC_COMMENT_TEXT_INPUT, this.config.comment);
			await timeout(750);
		}

		// then we can click next
		const loginButton = await page.waitForSelector(Selectors.SC_LOGIN_BUTTON);
		if (!loginButton) {
			throw new Error('Login button not found');
		}
		await loginButton.click();
		await timeout(1_500);

		// wait for the SoundCloud window to appear (with timeout)
		let soundCloudWindow: Page | undefined;
		const maxWaitTime = 5000;
		const startTime = Date.now();
		while (!soundCloudWindow && Date.now() - startTime < maxWaitTime) {
			const pages = await this.browser.pages(true);
			soundCloudWindow = pages.find((window) =>
				window.url().includes('soundcloud.com'),
			);
			if (!soundCloudWindow) {
				await timeout(200);
			}
		}

		if (!soundCloudWindow) {
			throw new Error(
				'SoundCloud window not found after clicking login button',
			);
		}
		await soundCloudWindow.bringToFront();
		await soundCloudWindow.setViewport({ width: 1920, height: 1080 });
		await soundCloudWindow.waitForNetworkIdle({ timeout: 15_000 });
		await waitForSoundcloudLogin(soundCloudWindow, {
			interactive: this.config.browserMode === 'headed',
			onWaiting: () =>
				this.emitProgress(
					'handling_gates',
					'Log in to SoundCloud in the browser to continue...',
					50,
					{
						currentGate: 'soundcloud',
						browserActive: true,
						requiresAttention: true,
					},
				),
		});

		// The window closes itself once SoundCloud accepted the click. Retry
		// Allow only when the form is still up a while later.
		const deadline = Date.now() + 120_000;
		let lastAllowAt = 0;
		while (!soundCloudWindow.isClosed()) {
			if (Date.now() > deadline) {
				throw new Error('Timed out waiting for SoundCloud OAuth Allow.');
			}
			if (
				Date.now() - lastAllowAt > 4_000 &&
				(await clickSoundcloudAllow(soundCloudWindow))
			) {
				lastAllowAt = Date.now();
			}
			await timeout(400);
		}
	}

	private async handleInstagramSlide(page: Page) {
		await page.waitForSelector('#step_ig', { visible: true });
		const skip = await page.$(Selectors.IG_SKIPPER_BUTTON);
		if (skip && (await skip.isVisible())) {
			await skip.click();
			return;
		}
		if (
			await this.visitPopupButtons(
				page,
				Selectors.IG_STATUS_UNDONE_BUTTON,
				Selectors.IG_NEXT_BUTTON,
			)
		)
			return;
		await this.handleOptionalSocialSlide(page, 'Instagram', 'ig');
	}

	// X shows either per-account visit buttons, marked done on click like
	// Instagram, or an OAuth connect that only someone with an X account can do.
	private async handleTwitterSlide(page: Page) {
		await page.waitForSelector(TW_STEP, { visible: true });
		const skip = await page.$(TW_SKIPPER_BUTTON);
		if (skip && (await skip.isVisible())) {
			await skip.click();
			return;
		}
		if (
			await this.visitPopupButtons(
				page,
				TW_STATUS_UNDONE_BUTTON,
				TW_NEXT_BUTTON,
			)
		)
			return;
		await this.handleOptionalSocialSlide(page, 'X (Twitter)', 'tw');
	}

	// Donations are optional; Hypeddit cannot verify a PayPal payment.
	private async handleDonationSlide(page: Page) {
		await page.waitForSelector(DN_STEP, { visible: true });
		for (const selector of [DN_SKIP_LINK, DN_SKIPPER_BUTTON]) {
			const skip = await page.$(selector);
			if (skip && (await skip.isVisible())) {
				await skip.evaluate((element) => (element as HTMLElement).click());
				return;
			}
		}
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
		const next = visited
			? await page
					.waitForSelector(nextSelector, {
						visible: true,
						timeout: 10_000,
					})
					.catch(() => null)
			: await page.$(nextSelector);
		if (!next || !(await next.isVisible())) return false;
		await next.evaluate((element) => (element as HTMLElement).click());
		return true;
	}

	private async handleTiktokSlide(page: Page) {
		// check if #skipper_tk exists, if yes we can just click it to skip this step
		const skipperTk = await page.evaluate((skipperTkSelector) => {
			return document.querySelector(skipperTkSelector) !== null;
		}, Selectors.TK_SKIPPER_BUTTON);
		if (skipperTk) {
			console.log('TikTok gate can be skipped for this post. Skipping...');
			await page.click(Selectors.TK_SKIPPER_BUTTON);
			return;
		}

		await this.handleSocialButtonsSlide(page, 'TikTok', {
			statusButtonSelector: Selectors.TK_STATUS_BUTTON,
			undoneButtonSelector: Selectors.TK_STATUS_UNDONE_BUTTON,
			nextButtonSelector: Selectors.TK_NEXT_BUTTON,
			windowUrlPart: 'tiktok.com',
		});
	}

	private async handleYoutubeSlide(page: Page) {
		// check if #skipper_yt exists, if yes we can just click it to skip this step
		const skipperYt = await page.evaluate((skipperYtSelector) => {
			return document.querySelector(skipperYtSelector) !== null;
		}, Selectors.YT_SKIPPER_BUTTON);
		if (skipperYt) {
			console.log('YouTube gate can be skipped for this post. Skipping...');
			await page.click(Selectors.YT_SKIPPER_BUTTON);
			return;
		}

		await this.handleSocialButtonsSlide(page, 'YouTube', {
			statusButtonSelector: Selectors.YT_STATUS_BUTTON,
			undoneButtonSelector: Selectors.YT_STATUS_UNDONE_BUTTON,
			nextButtonSelector: Selectors.YT_NEXT_BUTTON,
			windowUrlPart: 'youtube.com',
		});
	}

	private async handleFacebookSlide(page: Page) {
		await page.waitForSelector(Selectors.FB_NEXT_BUTTON);
		await page.click(Selectors.FB_NEXT_BUTTON);
	}

	private async handleBandcampSlide(page: Page) {
		await this.handleOptionalSocialSlide(page, 'Bandcamp', 'bc');
	}

	private async handleOptionalSocialSlide(
		page: Page,
		label: string,
		gate: keyof typeof MANUAL_STEPS,
	) {
		const { step: stepSelector, skip: skipSelector } = MANUAL_STEPS[gate];
		await page.waitForSelector(stepSelector, { visible: true });
		const skip = await page.$(skipSelector);
		if (skip && (await skip.isVisible())) {
			await skip.click();
			return;
		}

		await page.bringToFront();
		this.emitProgress(
			'handling_gates',
			`Complete the ${label} step in the remote browser to continue.`,
			50,
			{ currentGate: gate, browserActive: true, requiresAttention: true },
		);
		// A finished slide moves left (opacity 0) instead of being hidden. The
		// losing wait ends with its timeout or the page.
		try {
			await Promise.race([
				page.waitForSelector(stepSelector, { hidden: true, timeout: 120_000 }),
				page.waitForSelector(`.move-left ${stepSelector}`, {
					timeout: 120_000,
				}),
			]);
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

	private async handleSpotifySlide(page: Page) {
		// check if #skipper_sp exists, if yes we can just click it to skip this step
		const skipperSp = await page.evaluate((skipperSpSelector) => {
			return document.querySelector(skipperSpSelector) !== null;
		}, Selectors.SP_SKIPPER_BUTTON);
		if (skipperSp) {
			console.log('Spotify gate can be skipped for this post. Skipping...');
			await page.click(Selectors.SP_SKIPPER_BUTTON);
			return;
		}

		if (!this.spotifyCookiesExists) {
			throw new Error(
				'Spotify cookies are required to handle the Spotify gate. Please export your Spotify cookies and save them to spotify-cookies.json in the project root.',
			);
		}

		await page.waitForSelector(Selectors.SP_LOGIN_BUTTON);

		// if there is an optInSectionSpotify, we should click the anchor with class .optOutOption first
		const optInSectionSpotify = await page.$(Selectors.SP_OPT_IN_SECTION);
		if (optInSectionSpotify) {
			const optOutOption = await optInSectionSpotify.$(
				Selectors.SP_OPT_OUT_OPTION,
			);
			if (optOutOption) {
				await optOutOption.click();
			}
		}

		// then we can click the login button
		await page.click(Selectors.SP_LOGIN_BUTTON);
		// TODO: I think this timeout is the only thing that keeps it working when spotify is already authorized,
		// TODO: Maybe we should also wait for a window to open in parallel to this and it being closed again?
		await timeout(1_500);

		// we might need to click the accept button in the new window if the app is not authorized yet
		const browserWindows = await this.browser.pages(true);
		const spotifyWindow = browserWindows.find((window) =>
			window.url().includes('spotify.com'),
		);
		// TODO: we should also try to deauthorize hypeddit from spotify and see if this code still works
		if (spotifyWindow) {
			await spotifyWindow.bringToFront();
			await spotifyWindow.setViewport({ width: 1920, height: 1080 });
			// Clicks Agree again when the first click misses the shifting button.
			await completeSpotifyAuthorization(this.browser);

			// Hypeddit's callback closes the popup once it recorded the step.
			const closeDeadline = Date.now() + 30_000;
			while (!spotifyWindow.isClosed()) {
				if (Date.now() > closeDeadline) {
					throw new Error('Hypeddit Spotify popup did not close after Agree.');
				}
				await timeout(100);
			}
		}
	}

	private async handleDownloadSlide(page: Page) {
		const downloadButton = await page.waitForSelector(
			Selectors.DW_DOWNLOAD_BUTTON,
			{
				visible: true,
			},
		);
		if (!downloadButton) {
			throw new Error('Download button not found');
		}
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
				const bandcamp = new BandcampGateDownloader(
					page,
					this.progressCallback ?? undefined,
					this.config.browserMode === 'headed',
				);
				this.destinationDownloader = bandcamp;
				const result = await bandcamp.downloadAudio(
					destination,
					this.downloadOptions,
				);
				this.downloadFilename = result.filename;
				this.downloadMethod = result.method;
			} else {
				// Cancel the gate page's delayed navigation; fetch the granted file once.
				await page.goto('about:blank');
				const direct = new DirectDownloader();
				this.destinationDownloader = direct;
				if (this.progressCallback)
					direct.setProgressCallback((stage, message, percent, extra) =>
						this.progressCallback?.(stage, message, percent, {
							...extra,
							browserless: false,
						}),
					);
				this.downloadFilename = await direct.downloadAudio(destination);
			}
			return;
		}
		console.log('Download button found, setting up CDP session...');
		this.emitProgress('handling_gates', 'Preparing download...', 75);

		// configure CDP session to allow monitoring download events
		const client = await page.createCDPSession();
		await client.send('Browser.setDownloadBehavior', {
			behavior: 'allow',
			downloadPath: './downloads',
			eventsEnabled: true,
		});

		// track download state
		let downloadGuid: string | null = null;
		let downloadCompleteResolve: (value: string) => void;
		let downloadCompleteReject: (reason: Error) => void;
		const downloadCompletePromise = new Promise<string>((resolve, reject) => {
			downloadCompleteResolve = resolve;
			downloadCompleteReject = reject;
		});
		const cancelPendingDownloadWait = () => {
			downloadCompleteReject(new Error('Download was canceled'));
		};
		this.cancelPendingDownloadWait = cancelPendingDownloadWait;
		const downloadTimer = setTimeout(
			() =>
				downloadCompleteReject(
					new Error('Hypeddit download did not complete in time'),
				),
			10 * 60_000,
		);
		const downloadStartTimer = setTimeout(
			() =>
				downloadCompleteReject(
					new Error(
						'Hypeddit download did not start. Review the gate in the browser before retrying.',
					),
				),
			this.downloadStartTimeoutMs,
		);

		// create progress bar (for CLI)
		const pBar = new SingleBar(
			{
				format:
					'{prefix} {bar} {percentage}% | {current_mb}/{total_mb} MB | ETA: {eta_formatted}',
				hideCursor: true,
				stream: progressBarStream(),
			},
			{
				// modern preset
				barCompleteChar: '█',
				barIncompleteChar: '░',
				format: Presets.shades_classic.format,
			},
		);

		console.log('CDP session set up, waiting for download start event...');

		// listen for download start event
		client.on('Browser.downloadWillBegin', (event) => {
			clearTimeout(downloadStartTimer);
			downloadGuid = event.guid;
			this.downloadFilename = event.suggestedFilename;
			console.log('Download started:', this.downloadFilename);
			this.emitProgress(
				'downloading',
				`Downloading ${this.downloadFilename}...`,
				0,
			);
		});

		// listen for download status changes
		client.on('Browser.downloadProgress', (event) => {
			if (event.guid === downloadGuid && this.downloadFilename) {
				if (event.state === 'completed') {
					pBar.stop();
					console.log('Download completed');
					this.emitProgress('downloading', 'Download complete', 100);
					downloadCompleteResolve(this.downloadFilename);
				} else if (event.state === 'inProgress') {
					const { receivedBytes, totalBytes } = event;

					if (pBar.isActive) {
						pBar.update(receivedBytes, {
							total_mb: Number((totalBytes / 1024 / 1024).toFixed(2)),
							current_mb: Number((receivedBytes / 1024 / 1024).toFixed(2)),
						});
					} else {
						pBar.start(totalBytes, receivedBytes, { prefix: 'Downloading' });
					}

					this.emitProgress(
						'downloading',
						`Downloading... ${(receivedBytes / 1024 / 1024).toFixed(1)} / ${(totalBytes / 1024 / 1024).toFixed(1)} MB`,
						0,
						{
							downloadBytes: receivedBytes,
							totalBytes: totalBytes,
						},
					);
				} else if (event.state === 'canceled') {
					pBar.stop();
					downloadCompleteReject(new Error('Download was canceled'));
				}
			}
		});

		console.log('Waiting for download start event...');
		const retryTimer = setTimeout(async () => {
			if (!downloadGuid) {
				// click button again when download has not started after 10 seconds
				console.log(
					'Download not started after 10 seconds, clicking button again...',
				);
				try {
					await page.click(Selectors.DW_DOWNLOAD_BUTTON);
				} catch {
					// Browser closure can race this best-effort retry during cancellation.
				}
			}
		}, 10_000);

		try {
			// click the download button and wait for download to complete
			await Promise.all([
				page.click(Selectors.DW_DOWNLOAD_BUTTON),
				downloadCompletePromise,
			]);

			console.log('Download complete, detaching CDP session...');
		} finally {
			if (this.cancelPendingDownloadWait === cancelPendingDownloadWait) {
				this.cancelPendingDownloadWait = null;
			}
			clearTimeout(downloadTimer);
			clearTimeout(downloadStartTimer);
			clearTimeout(retryTimer);
			pBar.stop();
			await client.detach().catch(() => {});
		}
	}

	/** Set per post: whether its Spotify step offers a skip button. */
	private spotifySkippable = false;

	private gateDifficulty(gateName: string): number {
		const difficulty =
			this.getGateDefinition(gateName)?.difficulty ?? Number.MAX_SAFE_INTEGER;
		// Without cookies the Spotify handler fails unless the gate offers a skip;
		// a manual step can still pass.
		return gateName === 'sp' &&
			!this.spotifyCookiesExists &&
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

	private async selectOrGate(
		page: Page,
		candidates: string[],
		selectedGate: string,
	): Promise<void> {
		// If the selected gate step is already visible, an OR gate was already selected.
		const selectedStepVisible = await page.evaluate((gate) => {
			const selectedStep = document.querySelector<HTMLElement>(`#step_${gate}`);
			if (!selectedStep) {
				return false;
			}
			const style = window.getComputedStyle(selectedStep);
			return (
				!selectedStep.classList.contains('hide') &&
				style.display !== 'none' &&
				style.visibility !== 'hidden'
			);
		}, selectedGate);
		if (selectedStepVisible) {
			return;
		}

		// Wait for OR gate options to become visible before selecting one.
		await page.waitForFunction(
			(gates) => {
				return gates.some((gate: string) => {
					const gateAnchor = document.querySelector<HTMLElement>(
						`a[onclick*="jumpGate(this,'${gate}')"]`,
					);
					if (!gateAnchor) {
						return false;
					}
					const style = window.getComputedStyle(gateAnchor);
					return (
						style.display !== 'none' &&
						style.visibility !== 'hidden' &&
						gateAnchor.offsetParent !== null
					);
				});
			},
			{ timeout: 30_000 },
			candidates,
		);

		await page.evaluate((gate) => {
			const gateAnchor = document.querySelector<HTMLElement>(
				`a[onclick*="jumpGate(this,'${gate}')"]`,
			);
			if (!gateAnchor) {
				throw new Error(`Could not find OR gate anchor for ${gate}`);
			}
			gateAnchor.click();
		}, selectedGate);

		await timeout(500);
	}
}
