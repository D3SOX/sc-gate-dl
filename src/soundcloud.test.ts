import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as chromeCurlModule from './chromeCurl';
import { SoundcloudClient } from './soundcloud';
import { SoundcloudReadQueue } from './soundcloudReadQueue';
import * as utils from './utils';

/** What the client logged, one entry per line. */
let output: string[];
let consoleSpies: { mockRestore: () => void }[];
beforeEach(() => {
	output = [];
	consoleSpies = (['log', 'warn', 'error'] as const).map((method) =>
		spyOn(console, method).mockImplementation((...args) => {
			output.push(args.join(' '));
		}),
	);
});
afterEach(() => {
	for (const spy of consoleSpies) spy.mockRestore();
});

function mockFetch(respond: (url: URL) => Response | Promise<Response>) {
	const requests: Request[] = [];
	const fetch = spyOn(globalThis, 'fetch').mockImplementation(
		Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				const request = new Request(input, init);
				requests.push(request);
				return respond(new URL(request.url));
			},
			{ preconnect: globalThis.fetch.preconnect },
		),
	);
	return { requests, restore: () => fetch.mockRestore() };
}

type Page = { collection: unknown[]; next_href?: string | null };
type Answer = { status: number; body: string };

const DATADOME_BODY =
	'{"url":"https://geo.captcha-delivery.com/captcha/?initialCid=x"}';

/**
 * A client of account 1 that reads its lists from `pages`, by path and
 * cursor. `bun` and `chrome` answer the writes, which land in `sent`.
 */
function fakeClient(
	pages: Record<string, Page>,
	{
		bun = () => 200,
		chrome,
	}: {
		bun?: (endpoint: string) => number;
		chrome?: (endpoint: string) => Answer;
	} = {},
) {
	const sent: string[] = [];
	const page = (path: string) => pages[path] ?? { collection: [] };
	const client = new SoundcloudClient({
		credentials: { clientId: 'id', oauthToken: 'token' },
		readQueue: new SoundcloudReadQueue({ sleep: async () => {} }),
	});
	Object.assign(client, {
		soundcloud: {
			api: {
				getV2: async (endpoint: string) =>
					endpoint === 'me' ? { id: 1 } : page(endpoint),
				getURL: async (url: string, params: Record<string, string>) =>
					page(`${new URL(url).pathname.slice(1)}?${params.cursor}`),
			},
			tracks: {
				get: async () => ({ id: 20, title: 'Song', user: { id: 7 } }),
			},
		},
		bunMutate: async (method: string, endpoint: string, json?: unknown) => {
			sent.push(
				`${method} ${endpoint}${json ? ` ${JSON.stringify(json)}` : ''}`,
			);
			return { status: bun(endpoint), body: '' };
		},
		chromeTlsMutate: async (method: string, endpoint: string) => {
			sent.push(`chrome ${method} ${endpoint}`);
			return chrome?.(endpoint);
		},
	});
	return { client, sent };
}

describe('SoundcloudClient.cleanup', () => {
	test('removes activity from every page, not just the first', async () => {
		const next = (path: string) =>
			`https://api-v2.soundcloud.com/${path}?cursor=2`;
		const { client, sent } = fakeClient({
			'users/1/followings': {
				collection: [{ id: 10, username: 'a' }],
				next_href: next('users/1/followings'),
			},
			'users/1/followings?2': { collection: [{ id: 11, username: 'b' }] },
			'users/1/likes': {
				collection: [{ track: { id: 20, title: 'a' } }],
				next_href: next('users/1/likes'),
			},
			'users/1/likes?2': { collection: [{ track: { id: 21, title: 'b' } }] },
			'users/1/comments': {
				collection: [{ id: 30 }],
				next_href: next('users/1/comments'),
			},
			'users/1/comments?2': { collection: [{ id: 31 }] },
			'me/track_reposts/ids': {
				collection: [40],
				next_href: next('me/track_reposts/ids'),
			},
			'me/track_reposts/ids?2': { collection: [41] },
		});

		expect(await client.cleanup()).toEqual({
			unfollowed: 2,
			unliked: 2,
			deletedComments: 2,
			deletedReposts: 2,
			failed: 0,
			firstError: null,
		});
		expect(sent).toEqual([
			'DELETE me/followings/10',
			'DELETE me/followings/11',
			'DELETE users/1/track_likes/20',
			'DELETE users/1/track_likes/21',
			'DELETE comments/30',
			'DELETE comments/31',
			'DELETE me/track_reposts/40',
			'DELETE me/track_reposts/41',
		]);
	});

	test('counts an item that is already gone, and reports a real failure in one line', async () => {
		const { client } = fakeClient(
			{ 'me/track_reposts/ids': { collection: [40, 41, 42] } },
			{
				bun: (endpoint) =>
					endpoint.endsWith('/41') ? 404 : endpoint.endsWith('/42') ? 500 : 200,
			},
		);
		expect(await client.cleanup()).toMatchObject({
			deletedReposts: 2,
			failed: 1,
			firstError: 'SoundCloud refused it (HTTP 500)',
		});
		expect(output).toContain('✓ Deleted repost 40');
		expect(output).toContain('✓ Deleted repost 41 (already gone)');
		expect(output).toContain(
			'✗ Failed to delete repost 42: SoundCloud refused it (HTTP 500)',
		);
	});

	test('sends a refused delete again the way Chrome does, and reports what still fails', async () => {
		const { client, sent } = fakeClient(
			{
				'users/1/followings': { collection: [{ id: 10, username: 'a' }] },
				'users/1/likes': { collection: [{ track: { id: 20, title: 't' } }] },
				'users/1/comments': { collection: [{ id: 30 }] },
				'me/track_reposts/ids': { collection: [40] },
			},
			{
				bun: () => 403,
				chrome: (endpoint) => {
					if (endpoint.startsWith('me/followings')) {
						return { status: 204, body: '' };
					}
					if (endpoint.startsWith('comments')) return { status: 404, body: '' };
					if (endpoint.startsWith('me/track_reposts')) {
						return {
							status: 0,
							body: 'curl: (28) Operation timed out after 30001 milliseconds',
						};
					}
					return { status: 403, body: DATADOME_BODY };
				},
			},
		);

		const result = await client.cleanup();
		expect(result).toMatchObject({
			unfollowed: 1,
			unliked: 0,
			deletedComments: 1,
			deletedReposts: 0,
			failed: 2,
		});
		expect(result.firstError).toContain('DataDome');
		expect(output.at(-1)).toBe(
			'✗ Failed to delete repost 40: SoundCloud did not answer: curl: (28) Operation timed out after 30001 milliseconds',
		);
		expect(sent.filter((line) => line.startsWith('chrome'))).toEqual([
			'chrome DELETE me/followings/10',
			'chrome DELETE users/1/track_likes/20',
			'chrome DELETE comments/30',
			'chrome DELETE me/track_reposts/40',
		]);
	});

	test('waits out a rate limit, and stops instead of sending the rest into it', async () => {
		const reposts = { 'me/track_reposts/ids': { collection: [40, 41] } };
		let answers = 0;
		const short = fakeClient(reposts, {
			bun: () => (++answers <= 2 ? 429 : 200),
		});
		expect(await short.client.cleanup()).toMatchObject({
			deletedReposts: 2,
			failed: 0,
		});

		const long = fakeClient(reposts, { bun: () => 429 });
		expect(await long.client.cleanup()).toMatchObject({
			deletedReposts: 0,
			failed: 2,
			firstError: expect.stringContaining('limits requests'),
		});
		expect(long.sent).not.toContain('DELETE me/track_reposts/41');
	});
});

describe('SoundcloudClient engagement writes', () => {
	test('send follow, like and comment, again the way Chrome does when Bun is refused', async () => {
		const { client, sent } = fakeClient(
			{},
			{
				bun: (endpoint) => (endpoint.startsWith('me/followings') ? 200 : 403),
				chrome: (endpoint) =>
					endpoint.startsWith('users/')
						? { status: 201, body: '' }
						: { status: 403, body: DATADOME_BODY },
			},
		);
		await client.followUser(10);
		await client.likeTrack(20);
		await expect(client.commentOnTrack(20, 'nice', 1_500)).rejects.toThrow(
			'DataDome',
		);
		expect(sent).toEqual([
			'POST me/followings/10',
			'PUT users/1/track_likes/20',
			'chrome PUT users/1/track_likes/20',
			'POST tracks/20/comments {"comment":{"body":"nice","timestamp":1500}}',
			'chrome POST tracks/20/comments',
		]);
	});
});

describe('SoundcloudClient.repostTrack', () => {
	const GRAPHQL = 'https://graph.soundcloud.com/graphql';
	const REPOSTED = '{"data":{"repostTrack":{"__typename":"Repost"}}}';

	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'sc-repost-'));
	});
	afterEach(() => rm(dir, { recursive: true, force: true }));

	/** Reposts track 20 against stubbed answers; returns the requests in order. */
	async function repost(answers: {
		bunGraphql: [status: number, body: string];
		bunPut?: [status: number, body: string];
		curlGraphql?: [status: number, body: string];
		curlPut?: [status: number, body: string];
	}) {
		const log = join(dir, 'requests');
		await writeFile(log, '');
		// Stands in for curl-impersonate: takes its config on stdin.
		const curl = join(dir, 'curl.ts');
		await writeFile(
			curl,
			`import { appendFileSync } from 'node:fs';
const config = await Bun.stdin.text();
const graphql = config.includes('${GRAPHQL}');
appendFileSync(${JSON.stringify(log)}, graphql ? 'curl graphql\\n' : 'curl put\\n');
const [status, body] = graphql
	? ${JSON.stringify(answers.curlGraphql ?? [0, ''])}
	: ${JSON.stringify(answers.curlPut ?? [0, ''])};
process.stdout.write(body + '\\n__STATUS__:' + status);
`,
		);
		const chromeCurl = spyOn(chromeCurlModule, 'chromeCurl').mockResolvedValue([
			process.execPath,
			curl,
		]);
		const fetch = mockFetch(async ({ href }) => {
			const graphql = href.startsWith(GRAPHQL);
			await appendFile(log, graphql ? 'bun graphql\n' : 'bun put\n');
			const [status, body] = (graphql
				? answers.bunGraphql
				: answers.bunPut) ?? [500, ''];
			return new Response(body, { status });
		});
		const client = new SoundcloudClient({
			credentials: { clientId: 'id', oauthToken: 'token' },
		});
		Object.assign(client, { getTrack: async () => ({ id: 20 }) });
		const error = await client.repostTrack('https://soundcloud.com/a/b').then(
			() => null,
			(error: Error) => error,
		);
		fetch.restore();
		chromeCurl.mockRestore();
		const requests = (await readFile(log, 'utf8')).trim().split('\n');
		return { error, requests };
	}

	test('sends what Bun is refused again the way Chrome does, GraphQL first', async () => {
		expect(
			await repost({ bunGraphql: [403, ''], curlGraphql: [200, REPOSTED] }),
		).toEqual({ error: null, requests: ['bun graphql', 'curl graphql'] });

		expect(
			await repost({
				bunGraphql: [403, ''],
				curlGraphql: [403, ''],
				bunPut: [403, ''],
				curlPut: [201, ''],
			}),
		).toEqual({
			error: null,
			requests: ['bun graphql', 'curl graphql', 'bun put', 'curl put'],
		});
	});

	test('a request that got no answer is not a saved repost', async () => {
		const { error, requests } = await repost({
			bunGraphql: [403, ''],
			curlGraphql: [0, ''],
			bunPut: [500, ''],
		});
		expect(requests).toEqual(['bun graphql', 'curl graphql', 'bun put']);
		expect(error?.message).toContain('HTTP 500');
	});

	test('counts 409 and 422 as already reposted, and reports a refusal', async () => {
		for (const status of [409, 422]) {
			const { error } = await repost({
				bunGraphql: [500, ''],
				bunPut: [status, ''],
			});
			expect(error).toBeNull();
		}
		const { error } = await repost({
			bunGraphql: [403, ''],
			curlGraphql: [403, ''],
			bunPut: [403, ''],
			curlPut: [403, DATADOME_BODY],
		});
		expect(error?.message).toContain('DataDome');
	});
});

describe('SoundcloudClient writes without a stub', () => {
	const saved = process.env.SC_API_PROXY;
	afterEach(() => {
		if (saved === undefined) delete process.env.SC_API_PROXY;
		else process.env.SC_API_PROXY = saved;
	});

	test('curl gets the proxy login and only the cookies for the API on stdin', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'sc-curl-'));
		const log = join(dir, 'log.json');
		const curl = join(dir, 'curl.ts');
		await writeFile(
			curl,
			`await Bun.write(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.join(' '), config: await Bun.stdin.text() }));
process.stdout.write('\\n__STATUS__:201');`,
		);
		process.env.SC_API_PROXY = 'http://user:s3cret@127.0.0.1:9';
		const chromeCurl = spyOn(chromeCurlModule, 'chromeCurl').mockResolvedValue([
			process.execPath,
			curl,
		]);
		const cookies = spyOn(utils, 'loadCookies').mockResolvedValue([
			{ name: 'datadome', value: 'dd', domain: '.soundcloud.com' },
			{ name: 'old', value: 'x', domain: '.soundcloud.com', expires: 1 },
			{ name: 'session', value: 'x', domain: 'api-auth.soundcloud.com' },
			{ name: 'other', value: 'x', domain: '.evilsoundcloud.com' },
		]);
		const fetch = mockFetch(() => new Response('', { status: 403 }));
		try {
			await new SoundcloudClient({
				credentials: { clientId: 'id', oauthToken: 'token' },
			}).commentOnTrack(20, 'say "hi"\n', 0);
			const { argv, config } = JSON.parse(await readFile(log, 'utf8'));
			expect(argv).not.toMatch(/s3cret|token/);
			expect(config).toContain('proxy = "http://user:s3cret@127.0.0.1:9"');
			expect(config).toContain('header = "Cookie: datadome=dd"');
			expect(config).toContain(
				String.raw`data-binary = "{\"comment\":{\"body\":\"say \\\"hi\\\"\\n\",\"timestamp\":0}}"`,
			);
		} finally {
			for (const spy of [chromeCurl, cookies]) spy.mockRestore();
			fetch.restore();
			await rm(dir, { recursive: true, force: true });
		}
	});

	test('a refused write is not sent twice without curl-impersonate and a proxy', async () => {
		delete process.env.SC_API_PROXY;
		const chromeCurl = spyOn(chromeCurlModule, 'chromeCurl').mockResolvedValue(
			undefined,
		);
		const fetch = mockFetch(
			() => new Response('You have been blocked', { status: 403 }),
		);
		try {
			await expect(
				new SoundcloudClient({
					credentials: { clientId: 'id', oauthToken: 'token' },
				}).followUser(5),
			).rejects.toThrow('Install curl-impersonate');
			expect(fetch.requests).toHaveLength(1);
		} finally {
			chromeCurl.mockRestore();
			fetch.restore();
		}
	});
});

describe('SoundcloudClient.searchTracks', () => {
	test('sends only the client ID, so an expired login cannot break search', async () => {
		const fetch = mockFetch(() =>
			Response.json({ collection: [], next_href: null }),
		);
		try {
			const client = new SoundcloudClient({
				credentials: { clientId: 'client', oauthToken: 'expired' },
			});
			await client.searchTracks('flickermood', 5, 10);
		} finally {
			fetch.restore();
		}

		const request = fetch.requests[0];
		const url = new URL(request?.url ?? '');
		expect(url.pathname).toBe('/search/tracks');
		expect(Object.fromEntries(url.searchParams)).toEqual({
			q: 'flickermood',
			limit: '5',
			offset: '10',
			client_id: 'client',
		});
		expect(request?.headers.get('Authorization')).toBeNull();
	});
});

describe('SoundcloudClient.checkLogin', () => {
	async function check(respond: (url: URL) => Response | Promise<Response>) {
		const fetch = mockFetch(respond);
		try {
			const state = await new SoundcloudClient({
				credentials: { clientId: 'client', oauthToken: 'token' },
			}).checkLogin();
			return { state, requests: fetch.requests };
		} finally {
			fetch.restore();
		}
	}

	test('reads /me once with the account token', async () => {
		const { state, requests } = await check(() => Response.json({ id: 1 }));
		expect(state).toBe('valid');
		expect(requests).toHaveLength(1);
		expect(requests[0]?.url).toBe(
			'https://api-v2.soundcloud.com/me?client_id=client',
		);
		expect(requests[0]?.headers.get('Authorization')).toBe('OAuth token');
	});

	test('only a rejection makes the login invalid', async () => {
		for (const [status, expected] of [
			[401, 'invalid'],
			[403, 'invalid'],
			[429, 'unverifiable'],
			[500, 'unverifiable'],
			[503, 'unverifiable'],
		] as const) {
			expect((await check(() => new Response('{}', { status }))).state).toBe(
				expected,
			);
		}
		expect(
			(
				await check(() => {
					throw new TypeError('fetch failed');
				})
			).state,
		).toBe('unverifiable');
	});

	test('a rejected refresh token is invalid, a failing token server is not', async () => {
		const saved = {
			SC_CLIENT_ID: process.env.SC_CLIENT_ID,
			SC_OAUTH_TOKEN: process.env.SC_OAUTH_TOKEN,
			SC_REFRESH_TOKEN: process.env.SC_REFRESH_TOKEN,
		};
		try {
			for (const [status, expected] of [
				[400, 'invalid'],
				[401, 'invalid'],
				[429, 'unverifiable'],
				[502, 'unverifiable'],
			] as const) {
				Object.assign(process.env, {
					SC_CLIENT_ID: 'client',
					SC_OAUTH_TOKEN: '',
					// A new seed per case, so each one gets a fresh refresher.
					SC_REFRESH_TOKEN: `check-login-${status}`,
				});
				const fetch = mockFetch(() => new Response('{}', { status }));
				try {
					expect(await new SoundcloudClient().checkLogin()).toBe(expected);
					expect(fetch.requests.map((r) => new URL(r.url).host)).toEqual([
						'secure.soundcloud.com',
					]);
				} finally {
					fetch.restore();
				}
			}
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});
});

describe('SoundcloudClient.cleanupTrack', () => {
	const clientWith = (followings: { id: number; username: string }[]) =>
		fakeClient(
			{
				'users/1/followings': { collection: followings },
				'users/1/comments': {
					collection: [
						{ id: 30, track_id: 20 },
						{ id: 31, track_id: 99 },
					],
				},
			},
			// This account never reposted the track.
			{ bun: (endpoint) => (endpoint === 'me/track_reposts/20' ? 404 : 200) },
		);

	test('unfollows only whom the gate followed, and undoes this track', async () => {
		const { client, sent } = clientWith([
			{ id: 5, username: 'followed before' },
			{ id: 7, username: 'uploader' },
			{ id: 8, username: 'gate extra' },
			{ id: 9, username: 'followed after the gate' },
		]);
		expect(
			await client.cleanupTrack('https://soundcloud.com/a/song', {
				accountId: '1',
				followed: new Set([7, 8]),
			}),
		).toEqual({
			unfollowed: 2,
			unliked: 1,
			deletedComments: 1,
			deletedReposts: 0,
			failed: 0,
			firstError: null,
			unfollowsSkipped: false,
		});
		expect(sent).toEqual([
			'DELETE me/followings/7',
			'DELETE me/followings/8',
			'DELETE users/1/track_likes/20',
			'DELETE comments/30',
			'DELETE me/track_reposts/20',
		]);
	});

	test('unfollows nobody when whom the gate followed is unknown', async () => {
		const { client, sent } = clientWith([{ id: 7, username: 'uploader' }]);
		expect(
			await client.cleanupTrack('https://soundcloud.com/a/song', {
				accountId: null,
				followed: null,
			}),
		).toMatchObject({ unfollowed: 0, unliked: 1, unfollowsSkipped: true });
		expect(sent.some((line) => line.includes('me/followings'))).toBe(false);
	});

	test('touches nothing when the gate ran on another account', async () => {
		const { client, sent } = clientWith([{ id: 7, username: 'uploader' }]);
		await expect(
			client.cleanupTrack('https://soundcloud.com/a/song', {
				accountId: '2',
				followed: new Set([7]),
			}),
		).rejects.toThrow('another SoundCloud account');
		expect(sent).toEqual([]);
	});
});
