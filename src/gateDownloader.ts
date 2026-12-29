import { setTimeout as sleep } from 'node:timers/promises';
import type { Browser, CookieData, Page } from 'puppeteer-core';
import {
	BandcampGateDownloader,
	type BandcampGateOptions,
} from './bandcampGate';
import { CancellableBrowserLaunch } from './browserLaunch';
import { DirectDownloader, type DirectDownloadOptions } from './directDownload';
import { loadSoundcloudCookies } from './soundcloudAuth';
import {
	clickSoundcloudAllow,
	findSoundcloudAuthorizePage,
	saveSoundcloudLogin,
	signInToSoundcloud,
	waitForSoundcloudLogin,
} from './soundcloudLogin';
import { injectSpotifyCookies } from './spotifyAuth';
import type { GateConfig, ProgressCallback } from './types';

/**
 * Page function that fills every match. React only notices a value set through
 * the prototype's own setter.
 */
export function fillInputs(selector: string, value: string): void {
	for (const field of document.querySelectorAll<
		HTMLInputElement | HTMLTextAreaElement
	>(selector)) {
		Object.getOwnPropertyDescriptor(
			Object.getPrototypeOf(field),
			'value',
		)?.set?.call(field, value);
		field.dispatchEvent(new Event('input', { bubbles: true }));
		field.dispatchEvent(new Event('change', { bubbles: true }));
	}
}

/** How long connecting an account may take, not counting a sign-in. */
const CONNECT_TIMEOUT_MS = 180_000;

/** What the browser downloaders of all gates share. */
export abstract class GateDownloader {
	protected browser!: Browser;
	protected hasSpotifyCookies = false;
	protected progressCallback: ProgressCallback | null = null;
	/** Set by gates that only sometimes use the SoundCloud account. */
	usedSoundcloudAccount?: boolean;
	private readonly browserLaunch = new CancellableBrowserLaunch();
	private fileDownloader: { close(): Promise<void> } | null = null;
	private readonly closing = new AbortController();
	/**
	 * Aborted by `close()`. A closed page mostly looks like one that is not
	 * ready yet, so every wait must end with this signal, or a cancelled job
	 * keeps its queue slot. Poll loops get that from `wait()`.
	 */
	protected readonly signal = this.closing.signal;

	constructor(protected readonly config: GateConfig) {}

	abstract downloadAudio(
		url: string,
		options?: BandcampGateOptions,
	): Promise<string | null>;

	setProgressCallback(callback: ProgressCallback): void {
		this.progressCallback = callback;
	}

	async initialize(): Promise<void> {
		this.browser = await this.browserLaunch.launchConfigured(this.config);
		await this.browser
			.defaultBrowserContext()
			.setCookie(...(await loadSoundcloudCookies()));
		this.hasSpotifyCookies = await injectSpotifyCookies(this.browser);
	}

	/** `signInCookies`: a session from `soundcloudSessionFromFirefox`. */
	async prepareLogins(signInCookies?: CookieData[]): Promise<void> {
		await signInToSoundcloud(this.browser, { signInCookies });
	}

	async close(): Promise<void> {
		this.closing.abort(new Error('Download cancelled'));
		await this.fileDownloader?.close();
		await this.browserLaunch.close();
	}

	protected emitProgress(...progress: Parameters<ProgressCallback>): void {
		this.progressCallback?.(...progress);
	}

	/** Pauses a poll loop, and ends it by throwing once the job is cancelled. */
	protected wait(ms: number): Promise<void> {
		return sleep(ms, undefined, { signal: this.signal });
	}

	/** True after someone had to sign in on `page`, which can take minutes. */
	protected waitForSoundcloudLogin(page: Page): Promise<boolean> {
		return waitForSoundcloudLogin(page, {
			interactive: this.config.browserMode === 'headed',
			onProgress: this.progressCallback,
			signal: this.signal,
		});
	}

	/**
	 * Lets a gate that already opened SoundCloud's authorize page connect the
	 * account, until `isDone` says the gate has it. SoundCloud opens in a popup
	 * or in the same tab, and may ask for a login before or after its Allow
	 * page, so this looks at every tab.
	 */
	protected async approveSoundcloudOauth(
		gate: string,
		isDone: () => Promise<boolean>,
	): Promise<void> {
		let deadline = Date.now() + CONNECT_TIMEOUT_MS;
		let lastAllowAt = 0;
		while (Date.now() < deadline) {
			if (await isDone()) {
				await saveSoundcloudLogin(this.browser.defaultBrowserContext());
				console.log(`${gate}: SoundCloud step completed.`);
				return;
			}

			for (const page of await this.browser.pages(true)) {
				if (!(await this.waitForSoundcloudLogin(page))) continue;
				this.emitProgress('handling_gates', 'Connecting SoundCloud...', 55, {
					currentGate: 'soundcloud',
					browserActive: true,
				});
				deadline = Date.now() + CONNECT_TIMEOUT_MS;
				lastAllowAt = 0;
				break;
			}

			// Retry Allow only when the form is still up a while later.
			if (Date.now() - lastAllowAt > 4_000) {
				const page = await findSoundcloudAuthorizePage(this.browser);
				if (page && (await clickSoundcloudAllow(page))) {
					console.log(`${gate}: clicked SoundCloud Allow`);
					lastAllowAt = Date.now();
				}
			}
			await this.wait(500);
		}
		throw new Error(
			`Timed out waiting for ${gate} to confirm the SoundCloud step.`,
		);
	}

	/** Saves the file a gate unlocked and returns its name in `./downloads`. */
	protected async downloadFile(
		url: string,
		options?: DirectDownloadOptions,
	): Promise<string> {
		this.signal.throwIfAborted();
		const direct = new DirectDownloader();
		this.fileDownloader = direct;
		direct.setProgressCallback((stage, message, percent, extra) =>
			this.emitProgress(stage, message, percent, {
				...extra,
				// Nothing to clean up on an account the gate did not use.
				browserless: this.usedSoundcloudAccount === false,
			}),
		);
		return direct.downloadAudio(url, options);
	}

	/** Like `downloadFile`, for a gate that unlocks a Bandcamp page. */
	protected async downloadFromBandcamp(
		page: Page,
		url: string,
		options?: BandcampGateOptions,
	): Promise<string> {
		this.signal.throwIfAborted();
		const bandcamp = new BandcampGateDownloader(
			page,
			this.progressCallback ?? undefined,
			this.config.browserMode === 'headed',
		);
		this.fileDownloader = bandcamp;
		return bandcamp.downloadAudio(url, options);
	}
}

/** A gate with an API, which needs the browser only to connect an account. */
export abstract class ApiGateDownloader extends GateDownloader {
	override usedSoundcloudAccount = false;

	/** Nothing yet: `startBrowser` launches it for the first account. */
	override async initialize(): Promise<void> {}

	override async prepareLogins(signInCookies?: CookieData[]): Promise<void> {
		await super.initialize();
		await super.prepareLogins(signInCookies);
	}

	/** Has the browser running, to connect `account` to the gate. */
	protected async startBrowser(
		account: 'SoundCloud' | 'Spotify',
	): Promise<void> {
		if (account === 'SoundCloud') this.usedSoundcloudAccount = true;
		this.emitProgress('handling_gates', `Connecting ${account}...`, 50, {
			currentGate: account.toLowerCase(),
			browserActive: this.config.browserMode === 'headed',
		});
		if (!this.browser) await super.initialize();
	}

	/** Runs `use` with `url` open in a tab of its own. */
	protected async withPage(
		url: string,
		use: (page: Page) => Promise<void>,
	): Promise<void> {
		const page = await this.browser.newPage();
		try {
			await page.setViewport({ width: 1920, height: 1080 });
			await page.goto(url, {
				waitUntil: 'domcontentloaded',
				timeout: 60_000,
			});
			await use(page);
		} finally {
			await page.close().catch(() => {});
		}
	}
}
