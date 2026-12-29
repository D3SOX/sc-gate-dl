import { basename } from 'node:path';
import { ApiGateDownloader } from './gateDownloader';
import {
	completeSpotifyAuthorization,
	findSpotifyAuthorizePage,
	missingSpotifyCookiesError,
} from './spotifyAuth';
import { CHROME_USER_AGENT } from './utils';

export interface FangateStep {
	key: string;
	type: string;
	platform: string;
	url?: string;
	skippable: boolean;
	completed: boolean;
}

export interface FangateSession {
	uid: string;
	completed: boolean;
	steps: FangateStep[];
}

export interface FangateApi {
	createSession(slug: string): Promise<FangateSession>;
	getSession(uid: string): Promise<FangateSession>;
	logAction(uid: string, stepKey: string): Promise<void>;
	/** Fangate posts `comment` on the track from the connected SoundCloud account. */
	comment(uid: string, comment: string): Promise<void>;
	downloadLink(uid: string): Promise<string>;
}

export type FangateStepAction = 'skip' | 'oauth' | 'comment';
export type FangateOauthPlatform = 'soundcloud' | 'spotify';

const API = 'https://api.fangate.eu/api';
const SPOTIFY_TIMEOUT_MS = 120_000;

/**
 * A visit step the gate lets us skip is skipped; SoundCloud and Spotify OAuth
 * run in the browser, and Fangate posts a SoundCloud comment itself. Anything
 * else stops the download with the step named, so no step is passed over
 * silently.
 */
export function fangateStepAction(step: FangateStep): FangateStepAction {
	if (step.type === 'visit' && step.skippable) return 'skip';
	if (
		step.type === 'oauth' &&
		(step.platform === 'soundcloud' || step.platform === 'spotify')
	) {
		return 'oauth';
	}
	if (step.type === 'comment' && step.platform === 'soundcloud') {
		return 'comment';
	}
	throw new Error(
		`Fangate step "${step.key}" (${step.type} on ${step.platform}) is not supported yet.`,
	);
}

/**
 * Walk a gate session to its download link. The session is read again after
 * every step, so steps that only appear after a login are handled too.
 */
export async function runFangateSession(
	api: FangateApi,
	slug: string,
	handlers: {
		oauth: (uid: string, platform: FangateOauthPlatform) => Promise<void>;
		comment: string;
		onStep?: (step: FangateStep, action: FangateStepAction) => void;
	},
): Promise<string> {
	let session = await api.createSession(slug);
	const handled = new Set<string>();
	while (true) {
		const step = session.completed
			? undefined
			: session.steps.find((s) => !s.completed && !handled.has(s.key));
		if (!step) return api.downloadLink(session.uid);

		const action = fangateStepAction(step);
		handled.add(step.key);
		handlers.onStep?.(step, action);
		if (action === 'skip') {
			await api.logAction(session.uid, step.key);
		} else if (action === 'oauth') {
			await handlers.oauth(session.uid, step.platform as FangateOauthPlatform);
		} else {
			const comment = handlers.comment.trim();
			if (!comment) {
				throw new Error(
					'This Fangate gate requires SC_COMMENT before commenting on SoundCloud.',
				);
			}
			await api.comment(session.uid, comment);
		}

		session = await api.getSession(session.uid);
		if (
			action !== 'skip' &&
			!session.steps.find((s) => s.key === step.key)?.completed
		) {
			const platformName =
				step.platform === 'spotify' ? 'Spotify' : 'SoundCloud';
			throw new Error(
				action === 'oauth'
					? `Fangate step "${step.key}" did not complete after the ${platformName} login.`
					: `Fangate step "${step.key}" did not complete after posting the comment.`,
			);
		}
	}
}

/** The Fangate session JSON API; `signal` aborts every request. */
export function createFangateApi(signal?: AbortSignal): FangateApi {
	const request = async <T>(path: string, body?: unknown): Promise<T> => {
		const response = await fetch(`${API}${path}`, {
			method: body === undefined ? 'GET' : 'POST',
			headers: {
				Accept: 'application/json',
				'Content-Type': 'application/json',
				'User-Agent': CHROME_USER_AGENT,
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			redirect: 'error',
			signal: AbortSignal.any([
				...(signal ? [signal] : []),
				AbortSignal.timeout(30_000),
			]),
		});
		if (!response.ok) {
			const detail = (await response.text().catch(() => '')).slice(0, 200);
			throw new Error(
				`Fangate API ${path} answered HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
			);
		}
		return (await response.json()) as T;
	};
	const session = (uid: string) =>
		`/download_sessions/${encodeURIComponent(uid)}/`;

	return {
		createSession: (slug) =>
			request('/download_sessions/', {
				download_gate_slug: slug,
				user_agent: CHROME_USER_AGENT,
			}),
		getSession: (uid) => request(session(uid)),
		logAction: async (uid, stepKey) => {
			await request(`${session(uid)}log_action/`, { action: stepKey });
		},
		comment: async (uid, comment) => {
			await request(`${session(uid)}soundcloud_comment/`, { comment });
		},
		downloadLink: async (uid) => {
			const { url } = await request<{ url?: unknown }>(
				`${session(uid)}download_link/`,
			);
			if (typeof url !== 'string' || !url) {
				throw new Error('Fangate did not return a download link.');
			}
			return url;
		},
	};
}

export class FangateDownloader extends ApiGateDownloader {
	async downloadAudio(url: string): Promise<string | null> {
		console.log('Opening Fangate gate...');
		this.emitProgress('handling_gates', 'Opening Fangate gate...', 25);

		const api = createFangateApi(this.signal);
		const link = await runFangateSession(api, basename(url), {
			oauth: (uid, platform) => this.connect(api, uid, platform),
			comment: this.config.comment,
			onStep: (step, action) => {
				if (action === 'skip') {
					console.log(`Fangate: skipping ${step.key}`);
					this.emitProgress(
						'handling_gates',
						`Skipping the ${step.platform} step...`,
						40,
						{ currentGate: step.platform },
					);
				} else if (action === 'comment') {
					console.log('Fangate: posting the SoundCloud comment');
					this.emitProgress(
						'handling_gates',
						'Posting the SoundCloud comment...',
						60,
						{ currentGate: 'soundcloud' },
					);
				}
			},
		});
		return this.downloadFile(link);
	}

	/**
	 * The gate's return page only accepts a login that its own download page
	 * started, so the login starts from the step's button there rather than
	 * from the authorize URL.
	 */
	private async connect(
		api: FangateApi,
		uid: string,
		platform: FangateOauthPlatform,
	) {
		await this.startBrowser(platform === 'spotify' ? 'Spotify' : 'SoundCloud');
		if (platform === 'spotify' && !this.hasSpotifyCookies) {
			throw missingSpotifyCookiesError('Fangate');
		}
		const isDone = async () =>
			(await api.getSession(uid)).steps.some(
				(step) =>
					step.type === 'oauth' && step.platform === platform && step.completed,
			);
		await this.withPage(
			`https://www.fangate.eu/download/${encodeURIComponent(uid)}`,
			async (page) => {
				// One DOM click: page.click() can double-fire under CloakBrowser humanize.
				await page.waitForFunction(
					(label) => {
						const button = Array.from(document.querySelectorAll('button')).find(
							(candidate) =>
								!candidate.disabled &&
								candidate.textContent?.toLowerCase().includes(label),
						);
						button?.click();
						return !!button;
					},
					{ timeout: 30_000 },
					`log in on ${platform}`,
				);
				await (platform === 'spotify'
					? this.completeSpotifyOauth(isDone)
					: this.approveSoundcloudOauth('Fangate', isDone));
			},
		);
	}

	private async completeSpotifyOauth(isDone: () => Promise<boolean>) {
		const deadline = Date.now() + SPOTIFY_TIMEOUT_MS;
		while (Date.now() < deadline) {
			if (await isDone()) {
				console.log('Fangate: Spotify step completed.');
				return;
			}
			if (await findSpotifyAuthorizePage(this.browser)) {
				const result = await completeSpotifyAuthorization(
					this.browser,
					this.signal,
				);
				console.log(`Fangate: Spotify authorization ${result}`);
				continue;
			}
			await this.wait(500);
		}
		throw new Error(
			'Timed out waiting for Fangate to confirm the Spotify login.',
		);
	}
}
