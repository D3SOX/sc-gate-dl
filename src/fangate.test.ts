import { describe, expect, spyOn, test } from 'bun:test';
import {
	createFangateApi,
	type FangateApi,
	type FangateOauthPlatform,
	type FangateSession,
	type FangateStep,
	fangateStepAction,
	runFangateSession,
} from './fangate';

const SOUNDCLOUD_OAUTH: FangateStep = {
	key: 'soundcloud_oauth',
	type: 'oauth',
	platform: 'soundcloud',
	skippable: false,
	completed: false,
};

const SPOTIFY_OAUTH: FangateStep = {
	key: 'spotify_oauth',
	type: 'oauth',
	platform: 'spotify',
	skippable: false,
	completed: false,
};

// The steps api.fangate.eu listed for a gate with an Instagram visit and SoundCloud OAuth.
const session: FangateSession = {
	uid: 'fixture-session',
	completed: false,
	steps: [
		{
			key: 'instagram_visit:28827',
			type: 'visit',
			platform: 'instagram',
			url: 'https://www.instagram.com/example/',
			skippable: true,
			completed: false,
		},
		SOUNDCLOUD_OAUTH,
	],
};

// Fangate lists this after the OAuth step when the gate asks for a comment.
const SOUNDCLOUD_COMMENT: FangateStep = {
	key: 'soundcloud_comment',
	type: 'comment',
	platform: 'soundcloud',
	skippable: false,
	completed: false,
};

describe('fangateStepAction', () => {
	test('skips the recorded Instagram visit and runs SoundCloud OAuth', () => {
		expect(session.steps.map(fangateStepAction)).toEqual(['skip', 'oauth']);
	});

	test('an unsupported step fails naming the step', () => {
		expect(() =>
			fangateStepAction({ ...SOUNDCLOUD_OAUTH, platform: 'youtube' }),
		).toThrow('youtube');
		expect(() =>
			fangateStepAction({ ...SOUNDCLOUD_COMMENT, platform: 'youtube' }),
		).toThrow('youtube');
		expect(() =>
			fangateStepAction({
				key: 'quiz',
				type: 'quiz',
				platform: 'other',
				skippable: true,
				completed: false,
			}),
		).toThrow('"quiz"');
	});
});

function fakeApi(
	options: {
		completeOnOauth?: string[];
		addAfterOauth?: FangateStep[];
		steps?: FangateStep[];
		completeOnComment?: boolean;
	} = {},
) {
	const calls: string[] = [];
	let current: FangateSession = structuredClone(session);
	if (options.steps) current.steps = structuredClone(options.steps);
	const complete = (key: string) => {
		current = {
			...current,
			steps: current.steps.map((step) =>
				step.key === key ? { ...step, completed: true } : step,
			),
		};
	};
	const api: FangateApi = {
		createSession: async (slug) => {
			calls.push(`create:${slug}`);
			return current;
		},
		getSession: async () => current,
		logAction: async (_uid, key) => {
			calls.push(`log:${key}`);
			complete(key);
		},
		comment: async (_uid, comment) => {
			calls.push(`comment:${comment}`);
			if (options.completeOnComment ?? true) complete('soundcloud_comment');
		},
		downloadLink: async () => {
			calls.push('link');
			return 'https://files.example/song.mp3';
		},
	};
	const oauth = async (uid: string, platform: FangateOauthPlatform) => {
		calls.push(`oauth:${platform}:${uid}`);
		for (const key of options.completeOnOauth ?? [`${platform}_oauth`]) {
			complete(key);
		}
		current = {
			...current,
			steps: [...current.steps, ...(options.addAfterOauth ?? [])],
		};
	};
	return { api, oauth, calls };
}

describe('runFangateSession', () => {
	test('skips the visit, runs OAuth, then asks for the link', async () => {
		const fake = fakeApi();
		const url = await runFangateSession(
			fake.api,
			'user-2628-we-found-love-trance-edit',
			{ oauth: fake.oauth, comment: 'nice' },
		);
		expect(url).toBe('https://files.example/song.mp3');
		expect(fake.calls).toEqual([
			'create:user-2628-we-found-love-trance-edit',
			'log:instagram_visit:28827',
			'oauth:soundcloud:fixture-session',
			'link',
		]);
	});

	test('runs both SoundCloud and Spotify OAuth before posting the comment', async () => {
		const fake = fakeApi({
			steps: [...session.steps, SPOTIFY_OAUTH, SOUNDCLOUD_COMMENT],
		});
		await runFangateSession(fake.api, 'slug', {
			oauth: fake.oauth,
			comment: '  fire  ',
		});
		expect(fake.calls.slice(-4)).toEqual([
			'oauth:soundcloud:fixture-session',
			'oauth:spotify:fixture-session',
			'comment:fire',
			'link',
		]);
	});

	test('fails naming Spotify when Spotify OAuth does not complete', async () => {
		const fake = fakeApi({
			steps: [SPOTIFY_OAUTH],
			completeOnOauth: [],
		});
		await expect(
			runFangateSession(fake.api, 'slug', {
				oauth: fake.oauth,
				comment: 'nice',
			}),
		).rejects.toThrow(
			'Fangate step "spotify_oauth" did not complete after the Spotify login.',
		);
		expect(fake.calls).not.toContain('link');
	});

	test('fails when the comment does not complete its step, or is empty', async () => {
		const steps = [...session.steps, SOUNDCLOUD_COMMENT];
		const unconfirmed = fakeApi({ steps, completeOnComment: false });
		await expect(
			runFangateSession(unconfirmed.api, 'slug', {
				oauth: unconfirmed.oauth,
				comment: 'nice',
			}),
		).rejects.toThrow('"soundcloud_comment" did not complete');
		expect(unconfirmed.calls).not.toContain('link');

		const empty = fakeApi({ steps });
		await expect(
			runFangateSession(empty.api, 'slug', {
				oauth: empty.oauth,
				comment: ' ',
			}),
		).rejects.toThrow('SC_COMMENT');
		expect(empty.calls.some((call) => call.startsWith('comment:'))).toBe(false);
	});

	test('handles a step that only appears after the SoundCloud login', async () => {
		const fake = fakeApi({
			addAfterOauth: [
				{
					key: 'spotify_visit:1',
					type: 'visit',
					platform: 'spotify',
					skippable: true,
					completed: false,
				},
			],
		});
		await runFangateSession(fake.api, 'slug', {
			oauth: fake.oauth,
			comment: 'nice',
		});
		expect(fake.calls.slice(-2)).toEqual(['log:spotify_visit:1', 'link']);
	});

	test('stops at an unsupported step added after the login, naming it', async () => {
		const fake = fakeApi({
			addAfterOauth: [
				{ ...SOUNDCLOUD_OAUTH, key: 'youtube_oauth', platform: 'youtube' },
			],
		});
		await expect(
			runFangateSession(fake.api, 'slug', {
				oauth: fake.oauth,
				comment: 'nice',
			}),
		).rejects.toThrow('youtube_oauth');
		expect(fake.calls).not.toContain('link');
	});

	test('does not log a skipped visit twice when the API keeps it open', async () => {
		const fake = fakeApi();
		fake.api.logAction = async (_uid, key) => {
			fake.calls.push(`log:${key}`);
		};
		await runFangateSession(fake.api, 'slug', {
			oauth: fake.oauth,
			comment: 'nice',
		});
		expect(fake.calls.filter((call) => call.startsWith('log:')).length).toBe(1);
		expect(fake.calls.at(-1)).toBe('link');
	});
});

describe('createFangateApi', () => {
	test('creates a session for the slug and logs actions on it', async () => {
		const requests: { url: string; method?: string; body?: unknown }[] = [];
		spyOn(globalThis, 'fetch').mockImplementation((async (
			input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			requests.push({
				url: String(input),
				method: init?.method,
				body: init?.body ? JSON.parse(String(init.body)) : undefined,
			});
			return Response.json(
				String(input).endsWith('download_link/')
					? { url: 'https://files.example/a.wav' }
					: session,
			);
		}) as typeof fetch);

		const api = createFangateApi();
		await api.createSession('slug');
		await api.logAction('uid', 'instagram_visit:28827');
		await api.comment('uid', 'fire');
		expect(await api.downloadLink('uid')).toBe('https://files.example/a.wav');
		expect(requests.map(({ url, method }) => `${method} ${url}`)).toEqual([
			'POST https://api.fangate.eu/api/download_sessions/',
			'POST https://api.fangate.eu/api/download_sessions/uid/log_action/',
			'POST https://api.fangate.eu/api/download_sessions/uid/soundcloud_comment/',
			'GET https://api.fangate.eu/api/download_sessions/uid/download_link/',
		]);
		expect(requests[0]?.body).toMatchObject({ download_gate_slug: 'slug' });
		expect(requests[1]?.body).toEqual({ action: 'instagram_visit:28827' });
		expect(requests[2]?.body).toEqual({ comment: 'fire' });
	});

	test('an error answer names the endpoint and status', async () => {
		spyOn(globalThis, 'fetch').mockImplementation((async () =>
			Response.json(
				{ detail: 'Cannot download. Session is not completed.' },
				{ status: 400 },
			)) as unknown as typeof fetch);
		await expect(createFangateApi().downloadLink('uid')).rejects.toThrow(
			'HTTP 400: {"detail":"Cannot download. Session is not completed."}',
		);
	});

	test('a cancelled downloader aborts its requests', async () => {
		const controller = new AbortController();
		spyOn(globalThis, 'fetch').mockImplementation(
			((_input: RequestInfo | URL, init?: RequestInit) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () =>
						reject(new Error('aborted')),
					);
				})) as typeof fetch,
		);
		const pending = createFangateApi(controller.signal).getSession('uid');
		controller.abort();
		await expect(pending).rejects.toThrow('aborted');
	});
});
