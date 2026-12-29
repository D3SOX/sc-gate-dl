import { basename } from 'node:path';
import {
	engageInFirefox,
	FIREFOX_UNAVAILABLE,
	type FirefoxEngagement,
	firefoxRepostAvailable,
} from './firefoxRepost';
import { ApiGateDownloader } from './gateDownloader';
import { SoundcloudClient } from './soundcloud';
import { soundcloudCookiesForFirefox } from './soundcloudLogin';
import { CHROME_USER_AGENT, errorMessage, timeout } from './utils';

export interface ArtistfyStep {
	id: string;
	position: number;
	type: string;
	label?: string;
	target_url: string | null;
}

export interface ArtistfyGate {
	track: { id: string; permalink?: string | null };
	steps: ArtistfyStep[];
}

/** Artistfy's check of the SoundCloud steps on the connected account. */
export type ArtistfyCheck =
	{ done: boolean; missing: string[] } | { retryAfterMs: number };

export interface ArtistfyApi {
	gate(slug: string): Promise<ArtistfyGate>;
	createSession(trackId: string): Promise<string>;
	/** Whether a SoundCloud account is connected to the session. */
	isConnected(sessionId: string): Promise<boolean>;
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

const ORIGIN = 'https://artistfy.io';
/** The gate page checks a fresh comment again after these pauses. */
const RECHECK_DELAYS_MS = [5_000, 9_000, 15_000];
/** Artistfy refuses to confirm a link step the instant it was opened. */
const LINK_DWELL_MS = 3_000;
/** Wait out Artistfy's check cooldown only when it is this short. */
const MAX_COOLDOWN_MS = 150_000;

const STEP_NAMES = {
	soundcloud_follow: 'follow',
	soundcloud_like: 'like',
	soundcloud_repost: 'repost',
	soundcloud_comment: 'comment',
} satisfies Record<string, FirefoxEngagement>;
export type ArtistfySoundcloudStep = keyof typeof STEP_NAMES;

function isSoundcloudStep(type: string): type is ArtistfySoundcloudStep {
	return Object.hasOwn(STEP_NAMES, type);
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
		onStep?: (step: ArtistfyStep, action: 'email' | 'link') => void;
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
				'User-Agent': CHROME_USER_AGENT,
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
	const ensureOk = (
		action: string,
		status: number,
		data: Record<string, unknown>,
	) => {
		if (data.ok === true) return;
		const reason =
			typeof data.error === 'string' && data.error
				? data.error
				: `HTTP ${status}`;
		throw new Error(`Artistfy ${action} failed: ${reason}`);
	};
	const call = async (payload: { action: string; [key: string]: unknown }) => {
		const { status, data } = await request(payload);
		ensureOk(payload.action, status, data);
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
		isConnected: async (sessionId) => {
			const data = await call({ action: 'status', session_id: sessionId });
			return data.connected === true;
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
			const action = 'verify_all';
			const { status, data } = await request({ action, session_id: sessionId });
			if (status === 429) {
				const retryAfterMs = Number(data.retry_after_ms);
				return {
					retryAfterMs:
						Number.isFinite(retryAfterMs) && retryAfterMs > 0
							? retryAfterMs
							: 120_000,
				};
			}
			ensureOk(action, status, data);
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

export class ArtistfyDownloader extends ApiGateDownloader {
	private firefoxRun: Promise<void> | null = null;

	override async close(): Promise<void> {
		await super.close();
		// Firefox stops at its next step; wait until it has closed.
		await this.firefoxRun?.catch(() => {});
	}

	async downloadAudio(url: string): Promise<string | null> {
		console.log('Opening Artistfy gate...');
		this.emitProgress('handling_gates', 'Opening Artistfy gate...', 25);

		const api = createArtistfyApi(this.signal);
		const link = await runArtistfySession(api, basename(url), {
			email: this.config.email,
			comment: this.config.comment,
			connectSoundcloud: (sessionId) => this.connectSoundcloud(api, sessionId),
			engage: (missing, trackUrl) => this.engage(missing, trackUrl),
			wait: (ms) => this.wait(ms),
			onStep: (step, action) => {
				const name = step.label || step.type;
				console.log(`Artistfy: completing ${name}`);
				this.emitProgress(
					'handling_gates',
					action === 'email' ? 'Submitting email...' : `Completing ${name}...`,
					40,
					{ currentGate: action === 'email' ? 'email' : step.type },
				);
			},
		});
		return this.downloadFile(link);
	}

	/**
	 * Connects the account through Artistfy's own OAuth start, which ties the
	 * login to the session server-side, then waits until Artistfy reports it.
	 */
	private async connectSoundcloud(api: ArtistfyApi, sessionId: string) {
		await this.startBrowser('SoundCloud');
		await this.withPage(
			`${ORIGIN}/api/gate-oauth.php?do=connect&session_id=${encodeURIComponent(sessionId)}&provider=soundcloud`,
			() =>
				this.approveSoundcloudOauth('Artistfy', () =>
					api.isConnected(sessionId),
				),
		);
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
			this.signal.throwIfAborted();
			// One failure means the rest would most likely fail too.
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
					this.signal.throwIfAborted();
					await soundcloud.commentOnTrack(
						track.id,
						comment,
						Math.floor((track.duration || 0) * 0.3),
					);
				}
			} catch (error) {
				this.signal.throwIfAborted();
				apiError = errorMessage(error);
				console.warn(
					`Artistfy: the ${name} over the SoundCloud API failed: ${apiError}`,
				);
				left.push(type);
			}
		}
		if (left.length === 0) return;

		const names = left.map((type) => STEP_NAMES[type]);
		const firefox = firefoxRepostAvailable();
		if (!firefox) {
			throw new Error(
				`Artistfy needs a SoundCloud ${names.join(', ')}: ${apiError} ${FIREFOX_UNAVAILABLE}`,
			);
		}
		this.signal.throwIfAborted();
		this.emitProgress(
			'handling_gates',
			`SoundCloud: ${names.join(', ')} in Firefox...`,
			65,
			{ currentGate: 'soundcloud', browserActive: true },
		);
		const cookies = await soundcloudCookiesForFirefox(this.browser);
		// close() only waits for a Firefox run that has started.
		this.signal.throwIfAborted();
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
				signal: this.signal,
			});
			await this.firefoxRun;
		} catch (error) {
			const message = errorMessage(error);
			throw new Error(
				`Artistfy needs a SoundCloud ${names.join(', ')}: ${message}`,
			);
		}
	}
}
