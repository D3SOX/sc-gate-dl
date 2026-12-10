import type { Browser, CookieData, Page } from 'puppeteer';
import { CancellableBrowserLaunch } from './browserLaunch';
import { DirectDownloader } from './directDownload';
import Selectors from './selectors';
import { loadSoundcloudCookies } from './soundcloudAuth';
import {
	saveSoundcloudLogin,
	signInToSoundcloud,
	waitForSoundcloudLogin,
} from './soundcloudLogin';
import type { GateConfig, ProgressCallback } from './types';
import { timeout } from './utils';

export interface BackyardmixStep {
	key: string;
	type: string;
	kind: string;
	label: string;
	required: boolean;
	min_dwell?: number;
	status?: string;
	done: boolean;
}

export interface BackyardmixState {
	slug: string;
	title?: string;
	artist?: string;
	steps: BackyardmixStep[];
	done_required?: number;
	total_required?: number;
	unlocked: boolean;
	sc_connected: boolean;
	sc_username?: string | null;
	oauth_mode?: string;
	oauth_available: boolean;
	listen_seconds?: number;
}

export interface BackyardmixOpenResult {
	ok?: boolean;
	url?: string;
	min_dwell?: number;
}

export interface BackyardmixApi {
	getState(slug: string): Promise<BackyardmixState>;
	openStep(slug: string, stepKey: string): Promise<BackyardmixOpenResult>;
	confirmStep(
		slug: string,
		stepKey: string,
		payload?: Record<string, unknown>,
	): Promise<void>;
	reportListen(slug: string, seconds: number): Promise<void>;
	unlock(slug: string): Promise<string>;
	sessionCookies(): Array<{ name: string; value: string }>;
}

export type BackyardmixStepAction =
	| 'oauth'
	| 'email'
	| 'listen'
	| 'open_confirm';

const ORIGIN = 'https://gate.backyardmix.club';
const HOST = 'gate.backyardmix.club';
const USER_AGENT =
	'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
/** Stop a gate session that never reaches `unlocked: true`. */
const MAX_STEPS = 20;
const OAUTH_TIMEOUT_MS = 120_000;

/** The gate slug from a `gate.backyardmix.club/g/{slug}` URL. */
export function gateSlugFromUrl(value: string): string | null {
	try {
		const url = new URL(value);
		if (url.hostname.toLowerCase() !== HOST) return null;
		return url.pathname.match(/^\/g\/([A-Za-z0-9_-]+)\/?$/)?.[1] ?? null;
	} catch {
		return null;
	}
}

function hasPendingNonCommentSoundcloudSteps(state: BackyardmixState): boolean {
	return state.steps.some(
		(step) =>
			step.required &&
			!step.done &&
			step.kind === 'soundcloud' &&
			step.type !== 'sc_comment',
	);
}

function needsSoundcloudOauth(state: BackyardmixState): boolean {
	if (!state.oauth_available || state.sc_connected) return false;
	return state.steps.some(
		(step) => step.required && !step.done && step.kind === 'soundcloud',
	);
}

/**
 * Decide how a required Backyard Mix step should be completed.
 * Anything unrecognized fails loudly so no required step is skipped silently.
 */
export function backyardmixStepAction(
	step: BackyardmixStep,
	state: Pick<BackyardmixState, 'oauth_available' | 'sc_connected'>,
): BackyardmixStepAction {
	if (step.kind === 'email') return 'email';
	if (step.kind === 'listen') return 'listen';
	if (step.kind === 'soundcloud') {
		if (step.type === 'sc_comment') return 'open_confirm';
		if (state.oauth_available) return 'oauth';
		return 'open_confirm';
	}
	if (step.kind === 'flow') return 'open_confirm';
	throw new Error(
		`Backyard Mix step "${step.key}" (${step.type} / ${step.kind}) is not supported yet.`,
	);
}

/**
 * Walk a Backyard Mix gate session to its one-time download URL.
 * Optional steps (`required: false`) are skipped; required steps are completed
 * via SoundCloud OAuth or the gate's JSON step endpoints.
 */
export async function runBackyardmixSession(
	api: BackyardmixApi,
	slug: string,
	handlers: {
		oauth: (slug: string) => Promise<void>;
		email?: string;
		wait?: (ms: number) => Promise<void>;
		onStep?: (
			step: BackyardmixStep | null,
			action: BackyardmixStepAction,
		) => void;
	},
): Promise<string> {
	const wait = handlers.wait ?? timeout;
	let state = await api.getState(slug);
	const handled = new Set<string>();
	let oauthAttempted = false;

	for (let round = 0; ; round++) {
		if (state.unlocked) return api.unlock(slug);

		if (needsSoundcloudOauth(state)) {
			if (oauthAttempted) {
				throw new Error(
					'Backyard Mix SoundCloud steps did not complete after SoundCloud OAuth.',
				);
			}
			oauthAttempted = true;
			handlers.onStep?.(null, 'oauth');
			await handlers.oauth(slug);
			state = await api.getState(slug);
			if (state.unlocked) return api.unlock(slug);
			if (needsSoundcloudOauth(state)) {
				throw new Error(
					'Backyard Mix SoundCloud steps did not complete after SoundCloud OAuth.',
				);
			}
			continue;
		}

		const step = state.steps.find(
			(candidate) =>
				candidate.required && !candidate.done && !handled.has(candidate.key),
		);
		if (!step) {
			const remaining = state.steps
				.filter((candidate) => candidate.required && !candidate.done)
				.map((candidate) => candidate.key);
			throw new Error(
				remaining.length > 0
					? `Backyard Mix gate stayed locked with unfinished steps: ${remaining.join(', ')}.`
					: 'Backyard Mix gate did not unlock after completing all required steps.',
			);
		}
		if (round === MAX_STEPS) {
			throw new Error(
				`Backyard Mix session still had open steps after ${MAX_STEPS} rounds.`,
			);
		}

		const action = backyardmixStepAction(step, state);
		handled.add(step.key);
		handlers.onStep?.(step, action);

		if (action === 'oauth') {
			throw new Error(
				`Backyard Mix step "${step.key}" still requires SoundCloud OAuth.`,
			);
		}
		if (action === 'email') {
			const email = handlers.email?.trim();
			if (!email) {
				throw new Error(
					'This Backyard Mix gate requires GATE_EMAIL to complete the email step.',
				);
			}
			await api.confirmStep(slug, step.key, { email });
		} else if (action === 'listen') {
			const seconds = Math.max(1, state.listen_seconds || 30);
			await api.reportListen(slug, seconds);
		} else if (step.type === 'sc_comment') {
			await api.openStep(slug, step.key);
			await api.confirmStep(slug, step.key, {});
		} else {
			const opened = await api.openStep(slug, step.key);
			const dwellSeconds = Math.max(
				6,
				step.min_dwell || 0,
				opened.min_dwell || 0,
			);
			await wait((dwellSeconds + 0.5) * 1_000);
			await api.confirmStep(slug, step.key, { away_ms: dwellSeconds * 1_000 });
		}

		state = await api.getState(slug);
		if (!state.steps.find((candidate) => candidate.key === step.key)?.done) {
			throw new Error(
				`Backyard Mix step "${step.key}" did not complete after confirmation.`,
			);
		}
	}
}

/** Cookie-backed JSON client for `gate.backyardmix.club`; `signal` aborts every request. */
export function createBackyardmixApi(signal?: AbortSignal): BackyardmixApi {
	const cookies = new Map<string, string>();

	const captureCookies = (response: Response) => {
		for (const header of response.headers.getSetCookie()) {
			const pair = header.split(';', 1)[0];
			if (!pair) continue;
			const eq = pair.indexOf('=');
			if (eq <= 0) continue;
			const name = pair.slice(0, eq).trim();
			const value = pair.slice(eq + 1).trim();
			if (name) cookies.set(name, value);
		}
	};

	const cookieHeader = () =>
		Array.from(cookies.entries())
			.map(([name, value]) => `${name}=${value}`)
			.join('; ');

	const request = async <T>(path: string, body?: unknown): Promise<T> => {
		const headers: Record<string, string> = {
			Accept: 'application/json',
			'User-Agent': USER_AGENT,
		};
		if (body !== undefined) {
			headers['Content-Type'] = 'application/json';
		}
		const cookie = cookieHeader();
		if (cookie) headers.Cookie = cookie;

		const response = await fetch(`${ORIGIN}${path}`, {
			method: body === undefined ? 'GET' : 'POST',
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
			redirect: 'error',
			signal: AbortSignal.any([
				...(signal ? [signal] : []),
				AbortSignal.timeout(30_000),
			]),
		});
		captureCookies(response);
		if (!response.ok) {
			const detail = (await response.text().catch(() => '')).slice(0, 200);
			throw new Error(
				`Backyard Mix API ${path} answered HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
			);
		}
		return (await response.json()) as T;
	};

	const gatePath = (slug: string) => `/api/g/${encodeURIComponent(slug)}`;

	return {
		getState: (slug) => request(`${gatePath(slug)}/state`),
		openStep: (slug, stepKey) =>
			request(`${gatePath(slug)}/step/${encodeURIComponent(stepKey)}/open`, {}),
		confirmStep: async (slug, stepKey, payload = {}) => {
			await request(
				`${gatePath(slug)}/step/${encodeURIComponent(stepKey)}/confirm`,
				payload,
			);
		},
		reportListen: async (slug, seconds) => {
			await request(`${gatePath(slug)}/listen`, { seconds });
		},
		unlock: async (slug) => {
			const { download_url } = await request<{ download_url?: unknown }>(
				`${gatePath(slug)}/unlock`,
				{},
			);
			if (typeof download_url !== 'string' || !download_url) {
				throw new Error('Backyard Mix did not return a download link.');
			}
			return new URL(download_url, ORIGIN).toString();
		},
		sessionCookies: () =>
			Array.from(cookies.entries()).map(([name, value]) => ({ name, value })),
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

export class BackyardmixDownloader {
	private browser!: Browser;
	private readonly browserLaunch = new CancellableBrowserLaunch();
	private readonly abortController = new AbortController();
	private fileDownloader: DirectDownloader | null = null;
	private progressCallback: ProgressCallback | null = null;
	private _usedSoundcloudAccount = false;

	constructor(private readonly config: GateConfig) {}

	/** True when this gate connected the SoundCloud account via OAuth. */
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
		await this.fileDownloader?.close();
		await this.browserLaunch.close();
	}

	async downloadAudio(url: string): Promise<string | null> {
		this._usedSoundcloudAccount = false;
		const slug = gateSlugFromUrl(url);
		if (!slug) throw new Error(`Not a Backyard Mix gate URL: ${url}`);
		console.log('Opening Backyard Mix gate...');
		this.emitProgress('handling_gates', 'Opening Backyard Mix gate...', 25);

		const api = createBackyardmixApi(this.abortController.signal);
		const link = await runBackyardmixSession(api, slug, {
			oauth: (gateSlug) => this.connectSoundcloud(api, gateSlug),
			email: this.config.email,
			wait: (ms) => abortableWait(ms, this.abortController.signal),
			onStep: (step, action) => {
				if (action === 'email') {
					console.log(`Backyard Mix: submitting email for ${step?.key}`);
					this.emitProgress('handling_gates', 'Submitting email...', 45, {
						currentGate: 'email',
					});
				} else if (action === 'listen') {
					console.log('Backyard Mix: verifying listen step');
					this.emitProgress('handling_gates', 'Completing listen step...', 45, {
						currentGate: 'listen',
					});
				} else if (action === 'open_confirm' && step) {
					console.log(`Backyard Mix: completing ${step.key}`);
					this.emitProgress(
						'handling_gates',
						`Completing ${step.label || step.key}...`,
						55,
						{ currentGate: step.kind },
					);
				}
			},
		});
		this.throwIfCancelled();

		const direct = new DirectDownloader();
		this.fileDownloader = direct;
		const usedSoundcloud = this._usedSoundcloudAccount;
		direct.setProgressCallback((stage, message, percent, extra) =>
			this.emitProgress(stage, message, percent, {
				...extra,
				browserless: !usedSoundcloud,
			}),
		);
		const cookie = api
			.sessionCookies()
			.map(({ name, value }) => `${name}=${value}`)
			.join('; ');
		return direct.downloadAudio(link, {
			cookie: cookie || undefined,
			referer: `${ORIGIN}/g/${encodeURIComponent(slug)}`,
			origin: ORIGIN,
		});
	}

	/**
	 * Copy the gate session cookie into Chromium and start the SoundCloud OAuth
	 * flow from `/oauth/soundcloud/start?slug=...`, then wait until the gate
	 * reports `sc_connected: true`.
	 */
	private async connectSoundcloud(api: BackyardmixApi, slug: string) {
		this._usedSoundcloudAccount = true;
		const browserActive = this.config.browserMode === 'headed';
		this.emitProgress('handling_gates', 'Connecting SoundCloud...', 50, {
			currentGate: 'soundcloud',
			browserActive,
		});

		const sessionCookies = api.sessionCookies();
		if (sessionCookies.length > 0) {
			await this.browser.defaultBrowserContext().setCookie(
				...sessionCookies.map(({ name, value }) => ({
					name,
					value,
					domain: HOST,
					path: '/',
					secure: true,
					httpOnly: true,
					sameSite: 'Lax' as const,
				})),
			);
		}

		const page = await this.browser.newPage();
		try {
			await page.setViewport({ width: 1920, height: 1080 });
			await page.goto(
				`${ORIGIN}/oauth/soundcloud/start?slug=${encodeURIComponent(slug)}`,
				{ waitUntil: 'domcontentloaded', timeout: 60_000 },
			);
			await this.completeSoundcloudOauth(api, slug);
		} finally {
			await page.close().catch(() => {});
		}
	}

	private async completeSoundcloudOauth(api: BackyardmixApi, slug: string) {
		const browserActive = this.config.browserMode === 'headed';
		let deadline = Date.now() + OAUTH_TIMEOUT_MS;
		let connectedAt: number | null = null;
		let lastAllowAt = 0;
		while (Date.now() < deadline) {
			this.throwIfCancelled();
			const state = await api.getState(slug);
			if (state.sc_connected && !hasPendingNonCommentSoundcloudSteps(state)) {
				await saveSoundcloudLogin(this.browser.defaultBrowserContext());
				console.log('Backyard Mix: SoundCloud step completed.');
				return;
			}
			// The OAuth callback marks sc_connected before finishing follow/like/repost.
			if (state.sc_connected) {
				connectedAt ??= Date.now();
				if (Date.now() - connectedAt > 15_000) {
					break;
				}
				await abortableWait(500, this.abortController.signal);
				continue;
			}

			const pages = (await this.browser.pages(true)).filter(
				(candidate) => !candidate.isClosed(),
			);
			let loggedIn = false;
			for (const candidate of pages) {
				loggedIn = await waitForSoundcloudLogin(candidate, {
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
				if (loggedIn) break;
			}
			if (loggedIn) {
				this.emitProgress('handling_gates', 'Connecting SoundCloud...', 55, {
					currentGate: 'soundcloud',
					browserActive,
				});
				deadline = Date.now() + OAUTH_TIMEOUT_MS;
				continue;
			}

			// Retry Allow only when the form is still up a while later.
			if (Date.now() - lastAllowAt > 4_000) {
				for (const candidate of pages) {
					if (await clickSoundcloudAllow(candidate)) {
						console.log('Backyard Mix: clicked SoundCloud Allow');
						lastAllowAt = Date.now();
						break;
					}
				}
			}
			await abortableWait(1_000, this.abortController.signal);
		}
		throw new Error(
			'Timed out waiting for Backyard Mix to confirm the SoundCloud login.',
		);
	}
}

/** Approve SoundCloud's authorize form when `page` shows it. */
async function clickSoundcloudAllow(page: Page): Promise<boolean> {
	let host: string;
	try {
		host = new URL(page.url()).hostname;
	} catch {
		return false;
	}
	if (!/(^|\.)soundcloud\.com$/i.test(host)) return false;
	for (const frame of page.frames()) {
		try {
			const submit = await frame.$(Selectors.SC_SUBMIT_APPROVAL_BUTTON);
			if (!submit) continue;
			await page.bringToFront().catch(() => {});
			// CloakBrowser can ignore a plain DOM click() on this button.
			await Promise.race([submit.click({ delay: 40 }), timeout(4_000)]);
			await submit.dispose().catch(() => {});
			return true;
		} catch {
			// Frame detached while the authorize page navigated.
		}
	}
	return false;
}
