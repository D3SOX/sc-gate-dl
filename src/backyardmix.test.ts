import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import {
	type BackyardmixApi,
	BackyardmixDownloader,
	type BackyardmixState,
	type BackyardmixStep,
	backyardmixStepAction,
	createBackyardmixApi,
	gateSlugFromUrl,
	runBackyardmixSession,
} from './backyardmix';
import { DirectDownloader, directRequestHeaders } from './directDownload';

const RECORDED_STATE: BackyardmixState = {
	slug: 'we-rock-the-body',
	title: 'WE ROCK THE BODY',
	artist: 'ĀFRAME',
	steps: [
		{
			key: 'sc_follow',
			type: 'sc_follow',
			kind: 'soundcloud',
			label: 'Follow ĀFRAME',
			required: true,
			min_dwell: 4,
			status: 'pending',
			done: false,
		},
		{
			key: 'sc_like',
			type: 'sc_like',
			kind: 'soundcloud',
			label: 'Like the track',
			required: true,
			min_dwell: 4,
			status: 'pending',
			done: false,
		},
		{
			key: 'sc_repost',
			type: 'sc_repost',
			kind: 'soundcloud',
			label: 'Repost the track',
			required: true,
			min_dwell: 4,
			status: 'pending',
			done: false,
		},
		{
			key: 'spotify_follow',
			type: 'spotify_follow',
			kind: 'flow',
			label: 'Follow on Spotify',
			required: false,
			min_dwell: 0,
			status: 'pending',
			done: false,
		},
		{
			key: 'ra_follow',
			type: 'ra_follow',
			kind: 'flow',
			label: 'Follow on Resident Advisor',
			required: false,
			min_dwell: 0,
			status: 'pending',
			done: false,
		},
		{
			key: 'instagram_follow',
			type: 'instagram_follow',
			kind: 'flow',
			label: 'Follow on Instagram',
			required: false,
			min_dwell: 0,
			status: 'pending',
			done: false,
		},
	],
	done_required: 0,
	total_required: 3,
	unlocked: false,
	sc_connected: false,
	sc_username: null,
	oauth_mode: 'perform',
	oauth_available: true,
	listen_seconds: 30,
};

function cloneState(
	state: BackyardmixState = RECORDED_STATE,
): BackyardmixState {
	return structuredClone(state);
}

describe('gateSlugFromUrl', () => {
	test('extracts the slug from gate.backyardmix.club/g/{slug}', () => {
		expect(
			gateSlugFromUrl('https://gate.backyardmix.club/g/we-rock-the-body'),
		).toBe('we-rock-the-body');
		expect(
			gateSlugFromUrl('https://gate.backyardmix.club/g/we-rock-the-body/'),
		).toBe('we-rock-the-body');
	});

	test('rejects other paths and lookalike hosts', () => {
		expect(gateSlugFromUrl('https://gate.backyardmix.club/')).toBeNull();
		expect(gateSlugFromUrl('https://backyardmix.club/g/song')).toBeNull();
		expect(
			gateSlugFromUrl('https://gate.backyardmix.club.example.com/g/song'),
		).toBeNull();
		expect(gateSlugFromUrl('not a url')).toBeNull();
	});
});

describe('backyardmixStepAction', () => {
	test('classifies SoundCloud OAuth, comment, email, listen, and flow steps', () => {
		const oauthState = { oauth_available: true, sc_connected: false };
		const noOauthState = { oauth_available: false, sc_connected: false };
		const scFollowStep = RECORDED_STATE.steps[0];
		const spotifyFollowStep = RECORDED_STATE.steps[3];
		if (!scFollowStep || !spotifyFollowStep) {
			throw new Error('Missing expected fixture steps');
		}

		expect(backyardmixStepAction(scFollowStep, oauthState)).toBe('oauth');
		expect(backyardmixStepAction(scFollowStep, noOauthState)).toBe(
			'open_confirm',
		);
		expect(
			backyardmixStepAction(
				{
					key: 'sc_comment',
					type: 'sc_comment',
					kind: 'soundcloud',
					label: 'Comment',
					required: true,
					done: false,
				},
				oauthState,
			),
		).toBe('open_confirm');
		expect(
			backyardmixStepAction(
				{
					key: 'email',
					type: 'email',
					kind: 'email',
					label: 'Email',
					required: true,
					done: false,
				},
				oauthState,
			),
		).toBe('email');
		expect(
			backyardmixStepAction(
				{
					key: 'listen',
					type: 'listen',
					kind: 'listen',
					label: 'Listen',
					required: true,
					done: false,
				},
				oauthState,
			),
		).toBe('listen');
		expect(backyardmixStepAction(spotifyFollowStep, oauthState)).toBe(
			'open_confirm',
		);
	});

	test('throws on unrecognized step kinds', () => {
		expect(() =>
			backyardmixStepAction(
				{
					key: 'captcha',
					type: 'turnstile',
					kind: 'captcha',
					label: 'Captcha',
					required: true,
					done: false,
				},
				{ oauth_available: true, sc_connected: false },
			),
		).toThrow(/captcha/i);
	});
});

describe('runBackyardmixSession', () => {
	test('connects SoundCloud OAuth, skips optional steps, and unlocks', async () => {
		const state = cloneState();
		const calls: string[] = [];
		const api: BackyardmixApi = {
			getState: async (slug) => {
				calls.push(`state:${slug}`);
				return cloneState(state);
			},
			openStep: async (_slug, key) => {
				calls.push(`open:${key}`);
				return { ok: true };
			},
			confirmStep: async (_slug, key) => {
				calls.push(`confirm:${key}`);
			},
			reportListen: async (_slug, seconds) => {
				calls.push(`listen:${seconds}`);
			},
			unlock: async (slug) => {
				calls.push(`unlock:${slug}`);
				return 'https://gate.backyardmix.club/d/one-time-token';
			},
			sessionCookies: () => [],
		};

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
			'state:we-rock-the-body',
			'oauth:we-rock-the-body',
			'state:we-rock-the-body',
			'unlock:we-rock-the-body',
		]);
	});

	test('completes email, listen, required flow, and sc_comment steps', async () => {
		const steps: BackyardmixStep[] = [
			{
				key: 'email',
				type: 'email',
				kind: 'email',
				label: 'Email',
				required: true,
				done: false,
			},
			{
				key: 'listen',
				type: 'listen',
				kind: 'listen',
				label: 'Listen',
				required: true,
				done: false,
			},
			{
				key: 'instagram_follow',
				type: 'instagram_follow',
				kind: 'flow',
				label: 'Follow on Instagram',
				required: true,
				min_dwell: 4,
				done: false,
			},
			{
				key: 'ra_follow',
				type: 'ra_follow',
				kind: 'flow',
				label: 'Follow on RA',
				required: true,
				min_dwell: 0,
				done: false,
			},
			{
				key: 'sc_comment',
				type: 'sc_comment',
				kind: 'soundcloud',
				label: 'Comment on track',
				required: true,
				min_dwell: 0,
				done: false,
			},
		];
		const state: BackyardmixState = {
			slug: 'combo-gate',
			steps,
			unlocked: false,
			sc_connected: true,
			oauth_available: true,
			listen_seconds: 25,
		};
		const calls: Array<string> = [];
		const waits: number[] = [];
		const markDone = (key: string) => {
			const target = state.steps.find((s) => s.key === key);
			if (target) target.done = true;
			state.unlocked = state.steps.every((s) => !s.required || s.done);
		};

		const api: BackyardmixApi = {
			getState: async () => cloneState(state),
			openStep: async (_slug, key) => {
				calls.push(`open:${key}`);
				return { ok: true, min_dwell: key === 'instagram_follow' ? 8 : 0 };
			},
			confirmStep: async (_slug, key, payload) => {
				calls.push(`confirm:${key}:${JSON.stringify(payload ?? {})}`);
				markDone(key);
			},
			reportListen: async (_slug, seconds) => {
				calls.push(`listen:${seconds}`);
				markDone('listen');
			},
			unlock: async () => 'https://cdn.example/track.wav',
			sessionCookies: () => [],
		};

		const url = await runBackyardmixSession(api, 'combo-gate', {
			oauth: async () => {
				throw new Error('should not run OAuth when sc_connected is true');
			},
			email: 'fan@example.com',
			wait: async (ms) => {
				waits.push(ms);
			},
		});

		expect(url).toBe('https://cdn.example/track.wav');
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
		]);
	});

	test('connects SoundCloud OAuth before confirming a comment-only gate', async () => {
		const state: BackyardmixState = {
			slug: 'comment-only',
			steps: [
				{
					key: 'sc_comment',
					type: 'sc_comment',
					kind: 'soundcloud',
					label: 'Comment on track',
					required: true,
					min_dwell: 0,
					done: false,
				},
			],
			unlocked: false,
			sc_connected: false,
			oauth_available: true,
		};
		const calls: string[] = [];
		const api: BackyardmixApi = {
			getState: async () => cloneState(state),
			openStep: async (_slug, key) => {
				calls.push(`open:${key}`);
				return { ok: true };
			},
			confirmStep: async (_slug, key) => {
				calls.push(`confirm:${key}`);
				const target = state.steps.find((s) => s.key === key);
				if (target) target.done = true;
				state.unlocked = true;
			},
			reportListen: async () => {},
			unlock: async () => 'https://gate.backyardmix.club/d/tok',
			sessionCookies: () => [],
		};

		const url = await runBackyardmixSession(api, 'comment-only', {
			oauth: async (slug) => {
				calls.push(`oauth:${slug}`);
				state.sc_connected = true;
			},
		});

		expect(url).toBe('https://gate.backyardmix.club/d/tok');
		expect(calls).toEqual([
			'oauth:comment-only',
			'open:sc_comment',
			'confirm:sc_comment',
		]);
	});

	test('fails when an email step is required without GATE_EMAIL', async () => {
		const state: BackyardmixState = {
			slug: 'email-only',
			steps: [
				{
					key: 'email',
					type: 'email',
					kind: 'email',
					label: 'Email',
					required: true,
					done: false,
				},
			],
			unlocked: false,
			sc_connected: false,
			oauth_available: false,
		};
		const api: BackyardmixApi = {
			getState: async () => cloneState(state),
			openStep: async () => ({}),
			confirmStep: async () => {},
			reportListen: async () => {},
			unlock: async () => '',
			sessionCookies: () => [],
		};

		await expect(
			runBackyardmixSession(api, 'email-only', {
				oauth: async () => {},
				email: '   ',
			}),
		).rejects.toThrow(/GATE_EMAIL/);
	});
});

describe('createBackyardmixApi', () => {
	const originalFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	test('persists session cookies across calls and resolves relative download_url', async () => {
		const seenCookies: Array<string | null> = [];
		const seenRequests: string[] = [];
		globalThis.fetch = (async (input, init) => {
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
		}) as typeof fetch;

		const api = createBackyardmixApi();
		await api.getState('we-rock-the-body');
		expect(api.sessionCookies()).toEqual([
			{ name: 'bym_gate_sid', value: 'abc123' },
		]);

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
	const originalFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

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

	test('email-only gates do not mark the SoundCloud account as used', async () => {
		let emailDone = false;
		globalThis.fetch = (async (input) => {
			const url = typeof input === 'string' ? input : input.toString();
			if (url.endsWith('/state')) {
				return new Response(
					JSON.stringify({
						slug: 'email-only',
						steps: [
							{
								key: 'email',
								type: 'email',
								kind: 'email',
								label: 'Email',
								required: true,
								done: emailDone,
							},
						],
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
		}) as typeof fetch;

		const directSpy = spyOn(
			DirectDownloader.prototype,
			'downloadAudio',
		).mockImplementation(async function (this: DirectDownloader, link, opts) {
			expect(link).toBe('https://cdn.example/track.wav');
			expect(opts?.origin).toBe('https://gate.backyardmix.club');
			const cb = (
				this as unknown as {
					progressCallback: ((...args: unknown[]) => void) | null;
				}
			).progressCallback;
			cb?.('downloading', 'Downloading...', 50, { browserless: true });
			return 'track.wav';
		});

		try {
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

			const filename = await downloader.downloadAudio(
				'https://gate.backyardmix.club/g/email-only',
			);
			expect(filename).toBe('track.wav');
			expect(downloader.usedSoundcloudAccount).toBe(false);
			expect(seenBrowserless).toEqual([true]);
		} finally {
			directSpy.mockRestore();
		}
	});
});
