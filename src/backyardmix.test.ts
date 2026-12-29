import { describe, expect, spyOn, test } from 'bun:test';
import {
	type BackyardmixApi,
	BackyardmixDownloader,
	type BackyardmixState,
	type BackyardmixStep,
	backyardmixStepAction,
	createBackyardmixApi,
	runBackyardmixSession,
} from './backyardmix';
import { DirectDownloader, directRequestHeaders } from './directDownload';

function step(
	key: string,
	kind: string,
	label: string,
	extra: Partial<BackyardmixStep> = {},
): BackyardmixStep {
	return { key, type: key, kind, label, required: true, done: false, ...extra };
}

const EMAIL_STEP = step('email', 'email', 'Email');
const LISTEN_STEP = step('listen', 'listen', 'Listen');
const COMMENT_STEP = step('sc_comment', 'soundcloud', 'Comment on track', {
	min_dwell: 0,
});

const RECORDED_STATE: BackyardmixState = {
	slug: 'we-rock-the-body',
	steps: [
		step('sc_follow', 'soundcloud', 'Follow ĀFRAME', { min_dwell: 4 }),
		step('sc_like', 'soundcloud', 'Like the track', { min_dwell: 4 }),
		step('sc_repost', 'soundcloud', 'Repost the track', { min_dwell: 4 }),
		step('spotify_follow', 'flow', 'Follow on Spotify', {
			required: false,
			min_dwell: 0,
		}),
		step('ra_follow', 'flow', 'Follow on Resident Advisor', {
			required: false,
			min_dwell: 0,
		}),
		step('instagram_follow', 'flow', 'Follow on Instagram', {
			required: false,
			min_dwell: 0,
		}),
	],
	unlocked: false,
	sc_connected: false,
	oauth_available: true,
	listen_seconds: 30,
};

/** A fake gate API on `state` that logs each call and unlocks once all is done. */
function fakeApi(
	state: BackyardmixState,
	overrides: Partial<BackyardmixApi> = {},
) {
	const calls: string[] = [];
	const complete = (key: string) => {
		const target = state.steps.find((s) => s.key === key);
		if (target) target.done = true;
		state.unlocked = state.steps.every((s) => !s.required || s.done);
	};
	const api: BackyardmixApi = {
		getState: async () => structuredClone(state),
		openStep: async (_slug, key) => {
			calls.push(`open:${key}`);
			return {};
		},
		confirmStep: async (_slug, key, payload) => {
			calls.push(`confirm:${key}:${JSON.stringify(payload)}`);
			complete(key);
		},
		reportListen: async (_slug, seconds) => {
			calls.push(`listen:${seconds}`);
			complete('listen');
		},
		unlock: async (slug) => {
			calls.push(`unlock:${slug}`);
			return 'https://gate.backyardmix.club/d/one-time-token';
		},
		cookies: new Map(),
		...overrides,
	};
	return { api, calls };
}

describe('backyardmixStepAction', () => {
	test('classifies email, listen, SoundCloud and flow steps', () => {
		expect(
			[EMAIL_STEP, LISTEN_STEP, COMMENT_STEP, ...RECORDED_STATE.steps].map(
				backyardmixStepAction,
			),
		).toEqual([
			'email',
			'listen',
			...Array<'open_confirm'>(7).fill('open_confirm'),
		]);
	});

	test('throws on unrecognized step kinds', () => {
		expect(() =>
			backyardmixStepAction(step('turnstile', 'captcha', 'Captcha')),
		).toThrow(/captcha/i);
	});
});

describe('runBackyardmixSession', () => {
	test('connects SoundCloud OAuth, skips optional steps, and unlocks', async () => {
		const state = structuredClone(RECORDED_STATE);
		const { api, calls } = fakeApi(state);

		const url = await runBackyardmixSession(api, 'we-rock-the-body', {
			oauth: async (slug) => {
				calls.push(`oauth:${slug}`);
				state.sc_connected = true;
				for (const step of state.steps) {
					if (step.kind === 'soundcloud') step.done = true;
				}
				state.unlocked = true;
			},
		});

		expect(url).toBe('https://gate.backyardmix.club/d/one-time-token');
		expect(calls).toEqual([
			'oauth:we-rock-the-body',
			'unlock:we-rock-the-body',
		]);
	});

	test('completes email, listen, required flow, and sc_comment steps', async () => {
		const { api, calls } = fakeApi(
			{
				slug: 'combo-gate',
				steps: [
					{ ...EMAIL_STEP },
					{ ...LISTEN_STEP },
					step('instagram_follow', 'flow', 'Follow on Instagram', {
						min_dwell: 4,
					}),
					step('ra_follow', 'flow', 'Follow on RA', { min_dwell: 0 }),
					{ ...COMMENT_STEP },
				],
				unlocked: false,
				sc_connected: true,
				oauth_available: true,
				listen_seconds: 25,
			},
			{
				openStep: async (_slug, key) => {
					calls.push(`open:${key}`);
					return { min_dwell: key === 'instagram_follow' ? 8 : 0 };
				},
			},
		);
		const waits: number[] = [];

		await runBackyardmixSession(api, 'combo-gate', {
			oauth: async () => {
				throw new Error('should not run OAuth when sc_connected is true');
			},
			email: 'fan@example.com',
			wait: async (ms) => {
				waits.push(ms);
			},
		});

		expect(waits).toEqual([8_500, 6_500]);
		expect(calls).toEqual([
			'confirm:email:{"email":"fan@example.com"}',
			'listen:25',
			'open:instagram_follow',
			'confirm:instagram_follow:{"away_ms":8000}',
			'open:ra_follow',
			'confirm:ra_follow:{"away_ms":6000}',
			'open:sc_comment',
			'confirm:sc_comment:{}',
			'unlock:combo-gate',
		]);
	});

	test('connects SoundCloud OAuth before confirming a comment-only gate', async () => {
		const state: BackyardmixState = {
			slug: 'comment-only',
			steps: [{ ...COMMENT_STEP }],
			unlocked: false,
			sc_connected: false,
			oauth_available: true,
		};
		const { api, calls } = fakeApi(state);

		await runBackyardmixSession(api, 'comment-only', {
			oauth: async (slug) => {
				calls.push(`oauth:${slug}`);
				state.sc_connected = true;
			},
		});

		expect(calls).toEqual([
			'oauth:comment-only',
			'open:sc_comment',
			'confirm:sc_comment:{}',
			'unlock:comment-only',
		]);
	});

	test('fails when an email step is required without GATE_EMAIL', async () => {
		const { api } = fakeApi({
			slug: 'email-only',
			steps: [{ ...EMAIL_STEP }],
			unlocked: false,
			sc_connected: false,
			oauth_available: false,
		});

		await expect(
			runBackyardmixSession(api, 'email-only', {
				oauth: async () => {},
				email: '   ',
			}),
		).rejects.toThrow(/GATE_EMAIL/);
	});
});

describe('createBackyardmixApi', () => {
	test('persists session cookies across calls and resolves relative download_url', async () => {
		const seenCookies: Array<string | null> = [];
		const seenRequests: string[] = [];
		spyOn(globalThis, 'fetch').mockImplementation((async (input, init) => {
			const url = typeof input === 'string' ? input : input.toString();
			const method = init?.method ?? 'GET';
			seenRequests.push(`${method} ${url}`);
			const headers = new Headers(init?.headers);
			seenCookies.push(headers.get('Cookie'));

			if (url.endsWith('/state')) {
				return new Response(JSON.stringify(RECORDED_STATE), {
					status: 200,
					headers: {
						'Content-Type': 'application/json',
						'Set-Cookie': 'bym_gate_sid=abc123; HttpOnly; Path=/; Secure',
					},
				});
			}
			if (url.endsWith('/unlock')) {
				return new Response(
					JSON.stringify({ download_url: '/d/signed-token' }),
					{
						status: 200,
						headers: { 'Content-Type': 'application/json' },
					},
				);
			}
			throw new Error(`Unexpected request: ${method} ${url}`);
		}) as typeof fetch);

		const api = createBackyardmixApi();
		await api.getState('we-rock-the-body');
		expect([...api.cookies]).toEqual([['bym_gate_sid', 'abc123']]);

		const downloadUrl = await api.unlock('we-rock-the-body');
		expect(downloadUrl).toBe('https://gate.backyardmix.club/d/signed-token');
		expect(seenRequests).toEqual([
			'GET https://gate.backyardmix.club/api/g/we-rock-the-body/state',
			'POST https://gate.backyardmix.club/api/g/we-rock-the-body/unlock',
		]);
		expect(seenCookies).toEqual([null, 'bym_gate_sid=abc123']);
	});
});

describe('Backyard Mix download headers and cleanup eligibility', () => {
	test('binds cookie and referer to gate.backyardmix.club for foreign initial URLs and redirects', () => {
		const options = {
			cookie: 'bym_gate_sid=secret',
			referer: 'https://gate.backyardmix.club/g/we-rock-the-body',
		};
		const gateOrigin = 'https://gate.backyardmix.club';

		expect(
			directRequestHeaders(
				'https://gate.backyardmix.club/d/one-time',
				gateOrigin,
				options,
			),
		).toMatchObject(options);

		const foreignInitial = directRequestHeaders(
			'https://cdn.example.com/track.wav',
			gateOrigin,
			options,
		);
		expect(foreignInitial.cookie).toBeUndefined();
		expect(foreignInitial.referer).toBeUndefined();

		const foreignRedirect = directRequestHeaders(
			'https://r2.cloudflarestorage.com/bucket/track.wav',
			gateOrigin,
			options,
		);
		expect(foreignRedirect.cookie).toBeUndefined();
		expect(foreignRedirect.referer).toBeUndefined();
	});

	test('email-only gates start no browser and do not mark the SoundCloud account as used', async () => {
		let emailDone = false;
		spyOn(globalThis, 'fetch').mockImplementation((async (input) => {
			const url = typeof input === 'string' ? input : input.toString();
			if (url.endsWith('/state')) {
				return new Response(
					JSON.stringify({
						slug: 'email-only',
						steps: [{ ...EMAIL_STEP, done: emailDone }],
						unlocked: emailDone,
						sc_connected: false,
						oauth_available: false,
					}),
					{
						status: 200,
						headers: {
							'Content-Type': 'application/json',
							'Set-Cookie': 'bym_gate_sid=sid1; HttpOnly; Path=/; Secure',
						},
					},
				);
			}
			if (url.endsWith('/confirm')) {
				emailDone = true;
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (url.endsWith('/unlock')) {
				return new Response(
					JSON.stringify({ download_url: 'https://cdn.example/track.wav' }),
					{ status: 200 },
				);
			}
			throw new Error(`Unexpected fetch: ${url}`);
		}) as typeof fetch);

		spyOn(DirectDownloader.prototype, 'downloadAudio').mockImplementation(
			async function (this: DirectDownloader, link, opts) {
				expect(link).toBe('https://cdn.example/track.wav');
				expect(opts?.origin).toBe('https://gate.backyardmix.club');
				const cb = (
					this as unknown as {
						progressCallback: ((...args: unknown[]) => void) | null;
					}
				).progressCallback;
				cb?.('downloading', 'Downloading...', 50, { browserless: true });
				return 'track.wav';
			},
		);

		const downloader = new BackyardmixDownloader({
			comment: '',
			email: 'fan@example.com',
			browserMode: 'headless',
		});
		const seenBrowserless: Array<boolean | undefined> = [];
		downloader.setProgressCallback((_stage, _msg, _pct, extra) => {
			if (extra && 'browserless' in extra) {
				seenBrowserless.push(extra.browserless);
			}
		});

		await downloader.initialize();
		const filename = await downloader.downloadAudio(
			'https://gate.backyardmix.club/g/email-only',
		);
		expect(filename).toBe('track.wav');
		expect(downloader).not.toHaveProperty('browser', expect.anything());
		expect(downloader.usedSoundcloudAccount).toBe(false);
		expect(seenBrowserless).toEqual([true]);
	});
});
