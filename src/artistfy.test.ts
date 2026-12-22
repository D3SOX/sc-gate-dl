import { afterEach, describe, expect, test } from 'bun:test';
import {
	type ArtistfyApi,
	type ArtistfyCheck,
	type ArtistfyGate,
	createArtistfyApi,
	gateSlugFromUrl,
	runArtistfySession,
} from './artistfy';

// Steps of artistfy.io/gate/divasi-no-comment-frtas, as its config returned them.
const RECORDED_GATE: ArtistfyGate = {
	track: {
		id: '2d76fde9-a8fe-4d84-a273-073224ce4073',
		title: 'Divasi - No Comment',
		permalink: 'https://soundcloud.com/divasi/no-comment',
	},
	steps: [
		{ id: 'email', position: 0, type: 'email', target_url: null },
		{ id: 'follow', position: 1, type: 'soundcloud_follow', target_url: null },
		{ id: 'like', position: 2, type: 'soundcloud_like', target_url: null },
		{ id: 'repost', position: 3, type: 'soundcloud_repost', target_url: null },
		{
			id: 'comment',
			position: 4,
			type: 'soundcloud_comment',
			target_url: null,
		},
		{
			id: 'spotify',
			position: 5,
			type: 'spotify_follow',
			target_url: 'https://open.spotify.com/artist/5UuDK1Ur9PtuTelWdTGevY',
		},
		{
			id: 'instagram',
			position: 6,
			type: 'instagram_follow',
			target_url: 'https://www.instagram.com/divasi.music',
		},
		// Social steps without a link are not shown and not counted.
		{ id: 'tiktok', position: 7, type: 'tiktok_follow', target_url: null },
	],
};

/** A fake gate API that logs each call and answers checks from `checks`. */
function fakeApi(gate: ArtistfyGate, checks: ArtistfyCheck[]) {
	const calls: string[] = [];
	const api: ArtistfyApi = {
		gate: async (slug) => {
			calls.push(`gate ${slug}`);
			return gate;
		},
		createSession: async (trackId) => {
			calls.push(`session ${trackId}`);
			return 'sid';
		},
		status: async () => ({ connected: true }),
		openStep: async (_sid, stepId) => {
			calls.push(`open ${stepId}`);
		},
		completeStep: async (_sid, stepId, value) => {
			calls.push(
				value === undefined ? `step ${stepId}` : `step ${stepId}=${value}`,
			);
		},
		checkSoundcloud: async () => {
			calls.push('check');
			const next = checks.shift();
			if (!next) throw new Error('unexpected check');
			return next;
		},
		downloadLink: async () => {
			calls.push('download');
			return 'https://files.example/track.wav';
		},
	};
	return { api, calls };
}

describe('Artistfy gate URLs', () => {
	test('extracts the slug from artistfy.io/gate/{slug}', () => {
		expect(
			gateSlugFromUrl('https://artistfy.io/gate/divasi-no-comment-frtas'),
		).toBe('divasi-no-comment-frtas');
		expect(gateSlugFromUrl('https://www.artistfy.io/gate/a.b_c-1/')).toBe(
			'a.b_c-1',
		);
	});

	test('rejects other pages and lookalike hosts', () => {
		expect(gateSlugFromUrl('https://artistfy.io/gate/')).toBeNull();
		expect(gateSlugFromUrl('https://artistfy.io/divasi')).toBeNull();
		expect(
			gateSlugFromUrl('https://artistfy.io.example.com/gate/x'),
		).toBeNull();
	});
});

describe('runArtistfySession', () => {
	test('confirms email and link steps, then does only the SoundCloud steps Artistfy misses', async () => {
		const { api, calls } = fakeApi(RECORDED_GATE, [
			{ done: false, missing: ['soundcloud_like', 'soundcloud_comment'] },
			{ done: false, missing: ['soundcloud_comment'] },
			{ done: true, missing: [] },
		]);
		const waits: number[] = [];
		const engaged: string[][] = [];

		const link = await runArtistfySession(api, 'divasi-no-comment-frtas', {
			email: ' fan@example.com ',
			comment: 'nice',
			connectSoundcloud: async (sid) => {
				calls.push(`connect ${sid}`);
			},
			engage: async (missing, trackUrl) => {
				engaged.push(missing);
				expect(trackUrl).toBe('https://soundcloud.com/divasi/no-comment');
			},
			wait: async (ms) => {
				waits.push(ms);
			},
		});

		expect(link).toBe('https://files.example/track.wav');
		expect(engaged).toEqual([['soundcloud_like', 'soundcloud_comment']]);
		// A pause on each link step; the fresh comment shows up on the second check.
		expect(waits).toEqual([3_000, 3_000, 5_000]);
		expect(calls).toEqual([
			'gate divasi-no-comment-frtas',
			'session 2d76fde9-a8fe-4d84-a273-073224ce4073',
			'step email=fan@example.com',
			'open spotify',
			'step spotify',
			'open instagram',
			'step instagram',
			'connect sid',
			'check',
			'check',
			'check',
			'download',
		]);
	});

	test('skips SoundCloud entirely on gates without SoundCloud steps', async () => {
		const { api, calls } = fakeApi(
			{
				...RECORDED_GATE,
				steps: RECORDED_GATE.steps.filter(
					(step) => !step.type.startsWith('soundcloud_'),
				),
			},
			[],
		);
		await runArtistfySession(api, 'email-only', {
			email: 'fan@example.com',
			comment: '',
			connectSoundcloud: async () => {
				throw new Error('should not connect');
			},
			engage: async () => {
				throw new Error('should not engage');
			},
			wait: async () => {},
		});
		expect(calls.at(-1)).toBe('download');
		expect(calls).not.toContain('check');
	});

	test('stops before starting a session when GATE_EMAIL or SC_COMMENT is missing', async () => {
		const handlers = {
			connectSoundcloud: async () => {},
			engage: async () => {},
		};
		const noEmail = fakeApi(RECORDED_GATE, []);
		await expect(
			runArtistfySession(noEmail.api, 'g', { ...handlers, comment: 'nice' }),
		).rejects.toThrow('GATE_EMAIL');
		const noComment = fakeApi(RECORDED_GATE, []);
		await expect(
			runArtistfySession(noComment.api, 'g', {
				...handlers,
				email: 'fan@example.com',
				comment: ' ',
			}),
		).rejects.toThrow('SC_COMMENT');
		expect([...noEmail.calls, ...noComment.calls]).toEqual([
			'gate g',
			'gate g',
		]);
	});

	test('names the SoundCloud steps Artistfy still misses after every recheck', async () => {
		const missing: ArtistfyCheck = {
			done: false,
			missing: ['soundcloud_comment'],
		};
		const { api } = fakeApi(RECORDED_GATE, [
			missing,
			missing,
			missing,
			missing,
			missing,
		]);
		const waits: number[] = [];
		await expect(
			runArtistfySession(api, 'g', {
				email: 'fan@example.com',
				comment: 'nice',
				connectSoundcloud: async () => {},
				engage: async () => {},
				wait: async (ms) => {
					waits.push(ms);
				},
			}),
		).rejects.toThrow('did not see the SoundCloud comment');
		expect(waits).toEqual([3_000, 3_000, 5_000, 9_000, 15_000]);
	});

	test('waits out one short check cooldown', async () => {
		const { api } = fakeApi(RECORDED_GATE, [
			{ retryAfterMs: 30_000 },
			{ done: true, missing: [] },
		]);
		const waits: number[] = [];
		await runArtistfySession(api, 'g', {
			email: 'fan@example.com',
			comment: 'nice',
			connectSoundcloud: async () => {},
			engage: async () => {
				throw new Error('nothing is missing');
			},
			wait: async (ms) => {
				waits.push(ms);
			},
		});
		expect(waits).toEqual([3_000, 3_000, 30_000]);
	});
});

describe('createArtistfyApi', () => {
	const originalFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	function answer(responses: Record<string, [number, unknown]>) {
		const bodies: unknown[] = [];
		globalThis.fetch = (async (input, init) => {
			expect(String(input)).toBe('https://artistfy.io/api/gate.php');
			expect(init?.method).toBe('POST');
			const body = JSON.parse(String(init?.body)) as { action: string };
			bodies.push(body);
			const response = responses[body.action];
			if (!response) throw new Error(`Unexpected action ${body.action}`);
			return Response.json(response[1], { status: response[0] });
		}) as typeof fetch;
		return bodies;
	}

	test('posts each action to gate.php and reads the check and download link', async () => {
		const bodies = answer({
			step: [200, { ok: true, state: 'claimed' }],
			verify_all: [
				200,
				{
					ok: true,
					acties: [
						{ step_id: 'a', type: 'soundcloud_follow', ok: true },
						{ step_id: 'b', type: 'soundcloud_repost', ok: false },
					],
					klaar: false,
				},
			],
			download: [200, { ok: true, download_url: '/files/x.wav', type: 'file' }],
		});
		const api = createArtistfyApi();

		await api.completeStep('sid', 'email', 'fan@example.com');
		await api.completeStep('sid', 'spotify');
		expect(await api.checkSoundcloud('sid')).toEqual({
			done: false,
			missing: ['soundcloud_repost'],
		});
		expect(await api.downloadLink('sid')).toBe(
			'https://artistfy.io/files/x.wav',
		);
		expect(bodies).toEqual([
			{
				action: 'step',
				session_id: 'sid',
				step_id: 'email',
				value: 'fan@example.com',
			},
			{ action: 'step', session_id: 'sid', step_id: 'spotify' },
			{ action: 'verify_all', session_id: 'sid' },
			{ action: 'download', session_id: 'sid' },
		]);
	});

	test('reports the check cooldown and Artistfy’s own error text', async () => {
		answer({
			verify_all: [429, { ok: false, retry_after_ms: 42_000 }],
			opened: [200, { ok: false, error: 'Open eerst de link.' }],
		});
		const api = createArtistfyApi();

		expect(await api.checkSoundcloud('sid')).toEqual({ retryAfterMs: 42_000 });
		await expect(api.openStep('sid', 'x')).rejects.toThrow(
			'Artistfy opened failed: Open eerst de link.',
		);
	});
});
