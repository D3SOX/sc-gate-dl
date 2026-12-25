import type { Browser, CookieData } from 'puppeteer';
import { CancellableBrowserLaunch } from './browserLaunch';
import { DirectDownloader } from './directDownload';
import {
	engageInFirefox,
	type FirefoxEngagement,
	firefoxRepostAvailable,
} from './firefoxRepost';
import { SoundcloudClient } from './soundcloud';
import { loadSoundcloudCookies } from './soundcloudAuth';
import {
	clickSoundcloudAllow,
	saveSoundcloudLogin,
	signInToSoundcloud,
	waitForSoundcloudLogin,
} from './soundcloudLogin';
import type { GateConfig, ProgressCallback } from './types';
import { timeout } from './utils';

export interface ArtistfyStep {
	id: string;
	position: number;
	type: string;
	label?: string;
	target_url: string | null;
}

export interface ArtistfyGate {
	track: { id: string; title?: string; permalink?: string | null };
	steps: ArtistfyStep[];
}

export interface ArtistfyStatus {
	connected: boolean;
}

/** Artistfy's check of the SoundCloud steps on the connected account. */
export type ArtistfyCheck =
	{ done: boolean; missing: string[] } | { retryAfterMs: number };

export interface ArtistfyApi {
	gate(slug: string): Promise<ArtistfyGate>;
	createSession(trackId: string): Promise<string>;
	status(sessionId: string): Promise<ArtistfyStatus>;
	/** Marks a link step as opened; Artistfy refuses to confirm it before. */
	openStep(sessionId: string, stepId: string): Promise<void>;
	/** Confirms a step; `value` is the address for the email step. */
	completeStep(
		sessionId: string,
		stepId: string,
		value?: string,
	): Promise<void>;
	checkSoundcloud(sessionId: string): Promise<ArtistfyCheck>;
	downloadLink(sessionId: string): Promise<string>;
}

export const ARTISTFY_SOUNDCLOUD_STEPS = [
	'soundcloud_follow',
	'soundcloud_like',
	'soundcloud_repost',
	'soundcloud_comment',
] as const;
export type ArtistfySoundcloudStep = (typeof ARTISTFY_SOUNDCLOUD_STEPS)[number];

const ORIGIN = 'https://artistfy.io';
const HOSTS = new Set(['artistfy.io', 'www.artistfy.io']);
const USER_AGENT =
	'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const OAUTH_TIMEOUT_MS = 120_000;
/** The gate page checks a fresh comment again after these pauses. */
const RECHECK_DELAYS_MS = [5_000, 9_000, 15_000];
/** Artistfy refuses to confirm a link step the instant it was opened. */
const LINK_DWELL_MS = 3_000;
/** Wait out Artistfy's check cooldown only when it is this short. */
const MAX_COOLDOWN_MS = 150_000;

const STEP_NAMES: Record<ArtistfySoundcloudStep, FirefoxEngagement> = {
	soundcloud_follow: 'follow',
	soundcloud_like: 'like',
	soundcloud_repost: 'repost',
	soundcloud_comment: 'comment',
};

/** The gate slug from an `artistfy.io/gate/{slug}` URL. */
export function gateSlugFromUrl(value: string): string | null {
	try {
		const url = new URL(value);
		if (!HOSTS.has(url.hostname.toLowerCase())) return null;
		return url.pathname.match(/^\/gate\/([A-Za-z0-9._-]+)\/?$/)?.[1] ?? null;
	} catch {
		return null;
	}
}

function isSoundcloudStep(type: string): type is ArtistfySoundcloudStep {
	return (ARTISTFY_SOUNDCLOUD_STEPS as readonly string[]).includes(type);
}

/**
 * Walk an Artistfy gate to its download link. Email and link steps are
 * confirmed over the API. Artistfy only checks the SoundCloud steps on the
 * connected account and never does them itself, so `engage` does the ones
 * still missing after the account is connected.
 */
export async function runArtistfySession(
	api: ArtistfyApi,
	slug: string,
	handlers: {
		email?: string;
		comment: string;
		connectSoundcloud: (sessionId: string) => Promise<void>;
		engage: (
			missing: ArtistfySoundcloudStep[],
			trackUrl: string,
		) => Promise<void>;
		wait?: (ms: number) => Promise<unknown>;
		onStep?: (step: ArtistfyStep | null, action: 'email' | 'link') => void;
	},
): Promise<string> {
	const wait = handlers.wait ?? timeout;
	const gate = await api.gate(slug);
	const steps = [...gate.steps].sort((a, b) => a.position - b.position);
	const soundcloudSteps = steps.filter((step) => isSoundcloudStep(step.type));
	// The gate page drops link steps without a link, and Artistfy does not count them.
	const otherSteps = steps.filter(
		(step) =>
			!isSoundcloudStep(step.type) &&
			(step.type === 'email' || !!step.target_url),
	);

	const email = handlers.email?.trim();
	if (otherSteps.some((step) => step.type === 'email') && !email) {
		throw new Error(
			'This Artistfy gate requires GATE_EMAIL to complete the email step.',
		);
	}
	const trackUrl = gate.track.permalink;
	if (soundcloudSteps.length > 0 && !trackUrl) {
		throw new Error(
			'This Artistfy gate has SoundCloud steps but names no SoundCloud track.',
		);
	}
	if (
		soundcloudSteps.some((step) => step.type === 'soundcloud_comment') &&
		!handlers.comment.trim()
	) {
		throw new Error(
			'This Artistfy gate requires SC_COMMENT before commenting on SoundCloud.',
		);
	}

	const sessionId = await api.createSession(gate.track.id);
	for (const step of otherSteps) {
		if (step.type === 'email') {
			handlers.onStep?.(step, 'email');
			await api.completeStep(sessionId, step.id, email);
		} else {
			handlers.onStep?.(step, 'link');
			await api.openStep(sessionId, step.id);
			await wait(LINK_DWELL_MS);
			await api.completeStep(sessionId, step.id);
		}
	}

	if (trackUrl && soundcloudSteps.length > 0) {
		await handlers.connectSoundcloud(sessionId);
		let check = await checkSoundcloud(api, sessionId, wait);
		if (!check.done && check.missing.length > 0) {
			const unknown = check.missing.filter((type) => !isSoundcloudStep(type));
			if (unknown.length > 0) {
				throw new Error(
					`Artistfy SoundCloud step ${unknown.join(', ')} is not supported yet.`,
				);
			}
			await handlers.engage(
				check.missing as ArtistfySoundcloudStep[],
				trackUrl,
			);
			// SoundCloud takes a moment to list a fresh comment.
			for (const delay of [0, ...RECHECK_DELAYS_MS]) {
				if (delay) await wait(delay);
				check = await checkSoundcloud(api, sessionId, wait);
				if (check.done) break;
			}
		}
		if (!check.done) {
			const names = check.missing.map((type) =>
				isSoundcloudStep(type) ? STEP_NAMES[type] : type,
			);
			throw new Error(
				names.length > 0
					? `Artistfy did not see the SoundCloud ${names.join(', ')} on the account.`
					: 'Artistfy did not accept the SoundCloud steps.',
			);
		}
	}

	return api.downloadLink(sessionId);
}

/** Artistfy's SoundCloud check, waiting out one short cooldown. */
async function checkSoundcloud(
	api: ArtistfyApi,
	sessionId: string,
	wait: (ms: number) => Promise<unknown>,
): Promise<{ done: boolean; missing: string[] }> {
	for (let attempt = 0; ; attempt++) {
		const check = await api.checkSoundcloud(sessionId);
		if (!('retryAfterMs' in check)) return check;
		if (attempt > 0 || check.retryAfterMs > MAX_COOLDOWN_MS) {
			throw new Error(
				`Artistfy asks to wait ${Math.ceil(check.retryAfterMs / 1000)} s before checking SoundCloud again.`,
			);
		}
		await wait(check.retryAfterMs);
	}
}

/** The gate's JSON API at `artistfy.io/api/gate.php`; `signal` aborts every request. */
export function createArtistfyApi(signal?: AbortSignal): ArtistfyApi {
	const request = async (
		payload: Record<string, unknown>,
	): Promise<{ status: number; data: Record<string, unknown> }> => {
		const response = await fetch(`${ORIGIN}/api/gate.php`, {
			method: 'POST',
			headers: {
				Accept: 'application/json',
				'Content-Type': 'application/json',
				'User-Agent': USER_AGENT,
			},
			body: JSON.stringify(payload),
			redirect: 'error',
			signal: AbortSignal.any([
				...(signal ? [signal] : []),
				AbortSignal.timeout(30_000),
			]),
		});
		const data = (await response.json().catch(() => ({}))) as Record<
			string,
			unknown
		>;
		return { status: response.status, data };
	};
	/** Artistfy answers `ok: false` with an `error` text, also on HTTP 200. */
	const call = async (payload: Record<string, unknown>) => {
		const { status, data } = await request(payload);
		if (data.ok !== true) {
			const reason =
				typeof data.error === 'string' && data.error
					? data.error
					: `HTTP ${status}`;
			throw new Error(`Artistfy ${String(payload.action)} failed: ${reason}`);
		}
		return data;
	};

	return {
		gate: async (slug) => {
			const data = await call({ action: 'config', slug });
			const gate = data as unknown as Partial<ArtistfyGate>;
			if (typeof gate.track?.id !== 'string' || !Array.isArray(gate.steps)) {
				throw new Error('Artistfy returned a gate without a track or steps.');
			}
			return { track: gate.track, steps: gate.steps };
		},
		createSession: async (trackId) => {
			const data = await call({ action: 'session', track_id: trackId });
			if (typeof data.session_id !== 'string' || !data.session_id) {
				throw new Error('Artistfy did not start a session.');
			}
			return data.session_id;
		},
		status: async (sessionId) => {
			const data = await call({ action: 'status', session_id: sessionId });
			return { connected: data.connected === true };
		},
		openStep: async (sessionId, stepId) => {
			await call({ action: 'opened', session_id: sessionId, step_id: stepId });
		},
		completeStep: async (sessionId, stepId, value) => {
			await call({
				action: 'step',
				session_id: sessionId,
				step_id: stepId,
				...(value === undefined ? {} : { value }),
			});
		},
		checkSoundcloud: async (sessionId) => {
			const payload = { action: 'verify_all', session_id: sessionId };
			const { status, data } = await request(payload);
			if (status === 429) {
				const retryAfterMs = Number(data.retry_after_ms);
				return {
					retryAfterMs:
						Number.isFinite(retryAfterMs) && retryAfterMs > 0
							? retryAfterMs
							: 120_000,
				};
			}
			if (data.ok !== true) {
				const reason =
					typeof data.error === 'string' && data.error
						? data.error
						: `HTTP ${status}`;
				throw new Error(`Artistfy verify_all failed: ${reason}`);
			}
			const checks = Array.isArray(data.acties)
				? (data.acties as Array<{ type?: unknown; ok?: unknown }>)
				: [];
			return {
				done: data.klaar === true,
				missing: checks
					.filter((check) => check.ok !== true)
					.map((check) => String(check.type)),
			};
		},
		downloadLink: async (sessionId) => {
			const data = await call({ action: 'download', session_id: sessionId });
			if (typeof data.download_url !== 'string' || !data.download_url) {
				throw new Error('Artistfy did not return a download link.');
			}
			return new URL(data.download_url, ORIGIN).toString();
		},
	};
}

function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.reject(new Error('Download cancelled'));
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error('Download cancelled'));
		};
		signal.addEventListener('abort', onAbort, { once: true });
	});
}

export class ArtistfyDownloader {
	private browser!: Browser;
	private readonly browserLaunch = new CancellableBrowserLaunch();
	private readonly abortController = new AbortController();
	private fileDownloader: DirectDownloader | null = null;
	private progressCallback: ProgressCallback | null = null;
	private firefoxRun: Promise<void> | null = null;
	private _usedSoundcloudAccount = false;

	constructor(private readonly config: GateConfig) {}

	/** False for gates without SoundCloud steps. */
	get usedSoundcloudAccount(): boolean {
		return this._usedSoundcloudAccount;
	}

	setProgressCallback(callback: ProgressCallback): void {
		this.progressCallback = callback;
	}

	private emitProgress(
		stage: Parameters<ProgressCallback>[0],
		message: string,
		percent: number,
		extra?: Parameters<ProgressCallback>[3],
	): void {
		this.progressCallback?.(stage, message, percent, extra);
	}

	private throwIfCancelled(): void {
		if (this.abortController.signal.aborted) {
			throw new Error('Download cancelled');
		}
	}

	private wait(ms: number): Promise<void> {
		return abortableWait(ms, this.abortController.signal);
	}

	async initialize() {
		this.browser = await this.browserLaunch.launchConfigured(this.config);
		const soundCloudCookies = await loadSoundcloudCookies();
		await this.browser.defaultBrowserContext().setCookie(...soundCloudCookies);
	}

	/** `signInCookies`: a session from `soundcloudSessionFromFirefox`. */
	async prepareLogins(signInCookies?: CookieData[]) {
		await signInToSoundcloud(this.browser, { signInCookies });
	}

	async close() {
		this.abortController.abort();
		// Firefox stops at its next step; wait until it has closed.
		await this.firefoxRun?.catch(() => {});
		await this.fileDownloader?.close();
		await this.browserLaunch.close();
	}

	async downloadAudio(url: string): Promise<string | null> {
		const slug = gateSlugFromUrl(url);
		if (!slug) throw new Error(`Not an Artistfy gate URL: ${url}`);
		console.log('Opening Artistfy gate...');
		this.emitProgress('handling_gates', 'Opening Artistfy gate...', 25);

		const api = createArtistfyApi(this.abortController.signal);
		const link = await runArtistfySession(api, slug, {
			email: this.config.email,
			comment: this.config.comment,
			connectSoundcloud: (sessionId) => this.connectSoundcloud(api, sessionId),
			engage: (missing, trackUrl) => this.engage(missing, trackUrl),
			wait: (ms) => this.wait(ms),
			onStep: (step, action) => {
				const name = step?.label || step?.type || action;
				console.log(`Artistfy: completing ${name}`);
				this.emitProgress(
					'handling_gates',
					action === 'email' ? 'Submitting email...' : `Completing ${name}...`,
					40,
					{ currentGate: action === 'email' ? 'email' : step?.type },
				);
			},
		});
		this.throwIfCancelled();

		const direct = new DirectDownloader();
		this.fileDownloader = direct;
		// Cleanup only for gates that used the SoundCloud account.
		const usedSoundcloud = this._usedSoundcloudAccount;
		direct.setProgressCallback((stage, message, percent, extra) =>
			this.emitProgress(stage, message, percent, {
				...extra,
				browserless: !usedSoundcloud,
			}),
		);
		return direct.downloadAudio(link);
	}

	/**
	 * Connects the account through Artistfy's own OAuth start, which ties the
	 * login to the session server-side, then waits until Artistfy reports it.
	 */
	private async connectSoundcloud(api: ArtistfyApi, sessionId: string) {
		this._usedSoundcloudAccount = true;
		const browserActive = this.config.browserMode === 'headed';
		this.emitProgress('handling_gates', 'Connecting SoundCloud...', 50, {
			currentGate: 'soundcloud',
			browserActive,
		});
		const page = await this.browser.newPage();
		try {
			await page.setViewport({ width: 1920, height: 1080 });
			await page.goto(
				`${ORIGIN}/api/gate-oauth.php?do=connect&session_id=${encodeURIComponent(sessionId)}&provider=soundcloud`,
				{ waitUntil: 'domcontentloaded', timeout: 60_000 },
			);

			let deadline = Date.now() + OAUTH_TIMEOUT_MS;
			let lastAllowAt = 0;
			while (Date.now() < deadline) {
				this.throwIfCancelled();
				if ((await api.status(sessionId)).connected) {
					await saveSoundcloudLogin(this.browser.defaultBrowserContext());
					console.log('Artistfy: SoundCloud connected.');
					return;
				}
				const loggedIn = await waitForSoundcloudLogin(page, {
					interactive: browserActive,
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
				if (loggedIn) {
					deadline = Date.now() + OAUTH_TIMEOUT_MS;
					continue;
				}
				// Retry Allow only when the form is still up a while later.
				if (
					Date.now() - lastAllowAt > 4_000 &&
					(await clickSoundcloudAllow(page))
				) {
					console.log('Artistfy: clicked SoundCloud Allow');
					lastAllowAt = Date.now();
				}
				await this.wait(1_000);
			}
			throw new Error(
				'Timed out waiting for Artistfy to confirm the SoundCloud login.',
			);
		} finally {
			await page.close().catch(() => {});
		}
	}

	/**
	 * Does the SoundCloud steps Artistfy found missing on the account: over
	 * the API first, and in plain Firefox once SoundCloud's bot protection
	 * (DataDome) refuses the API, as it does for most connections.
	 */
	private async engage(missing: ArtistfySoundcloudStep[], trackUrl: string) {
		const soundcloud = new SoundcloudClient();
		const track = await soundcloud.getTrack(trackUrl);
		const comment = this.config.comment.trim();
		const left: ArtistfySoundcloudStep[] = [];
		let apiError: string | null = null;
		for (const type of missing) {
			this.throwIfCancelled();
			// One refusal means the rest would be refused too.
			if (apiError) {
				left.push(type);
				continue;
			}
			const name = STEP_NAMES[type];
			console.log(`Artistfy: SoundCloud ${name}`);
			this.emitProgress(
				'handling_gates',
				`SoundCloud: ${name} on the track...`,
				60,
				{ currentGate: 'soundcloud' },
			);
			try {
				if (type === 'soundcloud_follow') {
					await soundcloud.followUser(track.user.id);
				} else if (type === 'soundcloud_like') {
					await soundcloud.likeTrack(track.id);
				} else if (type === 'soundcloud_repost') {
					await soundcloud.repostTrack(trackUrl);
				} else if (await soundcloud.hasCommentedOn(track.id)) {
					// An earlier attempt's comment Artistfy has not seen yet.
					console.log('Artistfy: the track already has a comment.');
				} else {
					// The lookup above may have outlasted a cancel.
					this.throwIfCancelled();
					await soundcloud.commentOnTrack(
						track.id,
						comment,
						Math.floor((track.duration || 0) * 0.3),
					);
				}
			} catch (error) {
				apiError = error instanceof Error ? error.message : String(error);
				console.warn(`Artistfy: the SoundCloud API refused the ${name}.`);
				left.push(type);
			}
		}
		if (left.length === 0) return;

		const names = left.map((type) => STEP_NAMES[type]);
		const firefox = firefoxRepostAvailable();
		if (!firefox) {
			throw new Error(
				`Artistfy needs a SoundCloud ${names.join(', ')}: ${apiError} Plain Firefox usually gets through, but it is not available here: it needs Windows, or Linux with AT-SPI and an X11 session or Xvfb.`,
			);
		}
		this.throwIfCancelled();
		this.emitProgress(
			'handling_gates',
			`SoundCloud: ${names.join(', ')} in Firefox...`,
			65,
			{ currentGate: 'soundcloud', browserActive: true },
		);
		// SoundCloud's session from the gate browser; DataDome's cookie belongs to it.
		const cookies = (
			await this.browser.defaultBrowserContext().cookies()
		).filter(
			(cookie) =>
				/(^|\.)soundcloud\.com$/i.test(cookie.domain.replace(/^\./, '')) &&
				cookie.name !== 'datadome',
		);
		// close() only waits for a Firefox run that has started.
		this.throwIfCancelled();
		const checks: Record<FirefoxEngagement, () => Promise<boolean>> = {
			follow: () => soundcloud.isFollowing(track.user.id),
			like: () => soundcloud.isTrackLiked(track.id),
			repost: () => soundcloud.isTrackReposted(trackUrl),
			comment: () => soundcloud.hasCommentedOn(track.id),
		};
		try {
			this.firefoxRun = engageInFirefox(firefox, trackUrl, cookies, names, {
				comment,
				isDone: (action) => checks[action](),
				log: (line) => console.log(`Artistfy: ${line}`),
				signal: this.abortController.signal,
			});
			await this.firefoxRun;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(
				`Artistfy needs a SoundCloud ${names.join(', ')}: ${message}`,
			);
		}
	}
}
