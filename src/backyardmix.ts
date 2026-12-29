import { basename } from 'node:path';
import { cookieHeader, storeCookies } from './cookieJar';
import { ApiGateDownloader } from './gateDownloader';
import { CHROME_USER_AGENT, timeout } from './utils';

export interface BackyardmixStep {
	key: string;
	type: string;
	kind: string;
	label: string;
	required: boolean;
	min_dwell?: number;
	done: boolean;
}

export interface BackyardmixState {
	slug: string;
	steps: BackyardmixStep[];
	unlocked: boolean;
	sc_connected: boolean;
	oauth_available: boolean;
	listen_seconds?: number;
}

export interface BackyardmixApi {
	getState(slug: string): Promise<BackyardmixState>;
	openStep(slug: string, stepKey: string): Promise<{ min_dwell?: number }>;
	confirmStep(
		slug: string,
		stepKey: string,
		payload?: Record<string, unknown>,
	): Promise<void>;
	reportListen(slug: string, seconds: number): Promise<void>;
	unlock(slug: string): Promise<string>;
	/** The gate session, which the browser and the file download need too. */
	cookies: Map<string, string>;
}

export type BackyardmixStepAction = 'email' | 'listen' | 'open_confirm';

const ORIGIN = 'https://gate.backyardmix.club';
const HOST = 'gate.backyardmix.club';
/** Stop a gate session that never reaches `unlocked: true`. */
const MAX_STEPS = 20;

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
): BackyardmixStepAction {
	if (step.kind === 'email') return 'email';
	if (step.kind === 'listen') return 'listen';
	if (step.kind === 'soundcloud' || step.kind === 'flow') return 'open_confirm';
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
		onStep?: (step: BackyardmixStep, action: BackyardmixStepAction) => void;
	},
): Promise<string> {
	const wait = handlers.wait ?? timeout;
	let state = await api.getState(slug);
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
			await handlers.oauth(slug);
			state = await api.getState(slug);
			continue;
		}

		const step = state.steps.find(
			(candidate) => candidate.required && !candidate.done,
		);
		if (!step) {
			throw new Error(
				'Backyard Mix gate did not unlock after completing all required steps.',
			);
		}
		if (round === MAX_STEPS) {
			throw new Error(
				`Backyard Mix session still had open steps after ${MAX_STEPS} rounds.`,
			);
		}

		const action = backyardmixStepAction(step);
		handlers.onStep?.(step, action);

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

	const request = async <T>(path: string, body?: unknown): Promise<T> => {
		const headers: Record<string, string> = {
			Accept: 'application/json',
			'User-Agent': CHROME_USER_AGENT,
		};
		if (body !== undefined) {
			headers['Content-Type'] = 'application/json';
		}
		const cookie = cookieHeader(cookies);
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
		storeCookies(cookies, response);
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
		cookies,
	};
}

export class BackyardmixDownloader extends ApiGateDownloader {
	async downloadAudio(url: string): Promise<string | null> {
		const slug = basename(url);
		console.log('Opening Backyard Mix gate...');
		this.emitProgress('handling_gates', 'Opening Backyard Mix gate...', 25);

		const api = createBackyardmixApi(this.signal);
		const link = await runBackyardmixSession(api, slug, {
			oauth: (gateSlug) => this.connectSoundcloud(api, gateSlug),
			email: this.config.email,
			wait: (ms) => this.wait(ms),
			onStep: (step, action) => {
				if (action === 'email') {
					console.log(`Backyard Mix: submitting email for ${step.key}`);
					this.emitProgress('handling_gates', 'Submitting email...', 45, {
						currentGate: 'email',
					});
				} else if (action === 'listen') {
					console.log('Backyard Mix: verifying listen step');
					this.emitProgress('handling_gates', 'Completing listen step...', 45, {
						currentGate: 'listen',
					});
				} else if (action === 'open_confirm') {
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
		return this.downloadFile(link, {
			cookie: cookieHeader(api.cookies),
			referer: `${ORIGIN}/g/${encodeURIComponent(slug)}`,
			origin: ORIGIN,
		});
	}

	/**
	 * Copy the gate session cookie into Chromium and start the SoundCloud OAuth
	 * flow from `/oauth/soundcloud/start?slug=...`, then wait until the gate
	 * reports the follow, like and repost it does itself.
	 */
	private async connectSoundcloud(api: BackyardmixApi, slug: string) {
		await this.startBrowser('SoundCloud');
		if (api.cookies.size > 0) {
			await this.browser.defaultBrowserContext().setCookie(
				...Array.from(api.cookies, ([name, value]) => ({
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

		let connectedAt: number | null = null;
		const isDone = async () => {
			const state = await api.getState(slug);
			// The OAuth callback marks sc_connected before finishing follow/like/repost.
			if (!state.sc_connected) return false;
			const open = state.steps.filter(
				(step) =>
					step.required &&
					!step.done &&
					step.kind === 'soundcloud' &&
					step.type !== 'sc_comment',
			);
			if (open.length === 0) return true;
			connectedAt ??= Date.now();
			if (Date.now() - connectedAt > 15_000) {
				throw new Error(
					`Backyard Mix connected SoundCloud but did not finish: ${open.map((step) => step.label || step.key).join(', ')}.`,
				);
			}
			return false;
		};
		await this.withPage(
			`${ORIGIN}/oauth/soundcloud/start?slug=${encodeURIComponent(slug)}`,
			() => this.approveSoundcloudOauth('Backyard Mix', isDone),
		);
	}
}
