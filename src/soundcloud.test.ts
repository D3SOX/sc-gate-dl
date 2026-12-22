import { describe, expect, spyOn, test } from 'bun:test';
import { SoundcloudClient } from './soundcloud';

type Page = { collection: unknown[]; next_href?: string | null };

describe('SoundcloudClient.cleanup', () => {
	test('removes activity from every page, not just the first', async () => {
		const firstPages: Record<string, Page> = {
			'users/1/followings': {
				collection: [{ id: 10, username: 'a' }],
				next_href: 'https://api-v2.soundcloud.com/users/1/followings?cursor=2',
			},
			'users/1/likes': {
				collection: [{ track: { id: 20, title: 'a' } }],
				next_href: 'https://api-v2.soundcloud.com/users/1/likes?cursor=2',
			},
			'users/1/comments': {
				collection: [{ id: 30 }],
				next_href: 'https://api-v2.soundcloud.com/users/1/comments?cursor=2',
			},
			'me/track_reposts/ids': {
				collection: [40],
				next_href:
					'https://api-v2.soundcloud.com/me/track_reposts/ids?cursor=2',
			},
		};
		const secondPages: Record<string, Page> = {
			'/users/1/followings': { collection: [{ id: 11, username: 'b' }] },
			'/users/1/likes': { collection: [{ track: { id: 21, title: 'b' } }] },
			'/users/1/comments': { collection: [{ id: 31 }] },
			'/me/track_reposts/ids': { collection: [41] },
		};
		const deleted: string[] = [];
		const api = {
			getV2: async (endpoint: string) =>
				endpoint === 'me' ? { id: 1 } : firstPages[endpoint],
			getURL: async (url: string, params: Record<string, string>) =>
				params.cursor === '2' ? secondPages[new URL(url).pathname] : undefined,
			deleteV2: async (endpoint: string) => {
				deleted.push(endpoint);
				return {};
			},
		};
		const client = new SoundcloudClient({
			credentials: { clientId: 'id', oauthToken: 'token' },
		});
		(client as unknown as { soundcloud: { api: typeof api } }).soundcloud = {
			api,
		};

		const originalLog = console.log;
		console.log = () => {};
		try {
			expect(await client.cleanup(false)).toEqual({
				unfollowed: 2,
				unliked: 2,
				deletedComments: 2,
				deletedReposts: 2,
				failed: 0,
				firstError: null,
			});
		} finally {
			console.log = originalLog;
		}
		expect(deleted).toEqual([
			'me/followings/10',
			'me/followings/11',
			'users/1/track_likes/20',
			'users/1/track_likes/21',
			'comments/30',
			'comments/31',
			'me/track_reposts/40',
			'me/track_reposts/41',
		]);
	});
});

describe('SoundcloudClient.cleanup errors', () => {
	test('counts an item that is already gone, and reports a real failure in one line', async () => {
		const pages: Record<string, Page> = {
			'users/1/followings': { collection: [] },
			'users/1/likes': { collection: [] },
			'users/1/comments': { collection: [] },
			'me/track_reposts/ids': { collection: [40, 41, 42] },
		};
		const api = {
			getV2: async (endpoint: string) =>
				endpoint === 'me' ? { id: 1 } : pages[endpoint],
			getURL: async () => undefined,
			deleteV2: async (endpoint: string) => {
				// How soundcloud.ts reports HTTP errors.
				if (endpoint.endsWith('/41')) throw new Error('Status code 404');
				if (endpoint.endsWith('/42')) throw new Error('Status code 500');
				return '';
			},
		};
		const client = new SoundcloudClient({
			credentials: { clientId: 'id', oauthToken: 'token' },
		});
		(client as unknown as { soundcloud: { api: typeof api } }).soundcloud = {
			api,
		};

		const lines: string[] = [];
		const originalLog = console.log;
		const originalError = console.error;
		console.log = (...args: unknown[]) => lines.push(args.join(' '));
		console.error = (...args: unknown[]) => lines.push(args.join(' '));
		try {
			expect(await client.cleanup(false)).toMatchObject({
				deletedReposts: 2,
				failed: 1,
				firstError: 'Status code 500',
			});
		} finally {
			console.log = originalLog;
			console.error = originalError;
		}
		expect(lines).toContain('✓ Deleted repost 40');
		expect(lines).toContain('✓ Deleted repost 41 (already gone)');
		expect(lines).toContain('✗ Failed to delete repost 42: Status code 500');
	});
});

describe('SoundcloudClient.cleanup when DataDome refuses Bun', () => {
	test('sends a refused delete again the way Chrome does, and reports what still fails', async () => {
		const pages: Record<string, Page> = {
			'users/1/followings': { collection: [{ id: 10, username: 'a' }] },
			'users/1/likes': { collection: [{ track: { id: 20, title: 't' } }] },
			'users/1/comments': { collection: [{ id: 30 }] },
			'me/track_reposts/ids': { collection: [40] },
		};
		const api = {
			getV2: async (endpoint: string) =>
				endpoint === 'me' ? { id: 1 } : pages[endpoint],
			getURL: async () => undefined,
			deleteV2: async () => {
				throw new Error('Status code 403');
			},
		};
		const client = new SoundcloudClient({
			credentials: { clientId: 'id', oauthToken: 'token' },
		});
		const resent: string[] = [];
		Object.assign(client as unknown as Record<string, unknown>, {
			soundcloud: { api },
			chromeTlsMutate: async (method: string, endpoint: string) => {
				resent.push(`${method} ${endpoint}`);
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
				return {
					status: 403,
					body: '{"url":"https://geo.captcha-delivery.com/captcha/?initialCid=x"}',
				};
			},
		});

		const originalLog = console.log;
		const originalError = console.error;
		console.log = () => {};
		const errors: string[] = [];
		console.error = (...args: unknown[]) => errors.push(args.join(' '));
		try {
			const result = await client.cleanup(false);
			expect(result).toMatchObject({
				unfollowed: 1,
				unliked: 0,
				deletedComments: 1,
				deletedReposts: 0,
				failed: 2,
			});
			expect(result?.firstError).toContain('DataDome');
			expect(errors.at(-1)).toBe(
				'✗ Failed to delete repost 40: SoundCloud did not answer: curl: (28) Operation timed out after 30001 milliseconds',
			);
		} finally {
			console.log = originalLog;
			console.error = originalError;
		}
		expect(resent).toEqual([
			'DELETE me/followings/10',
			'DELETE users/1/track_likes/20',
			'DELETE comments/30',
			'DELETE me/track_reposts/40',
		]);
	});
});

describe('SoundcloudClient engagement writes', () => {
	test('send follow, like and comment, again the way Chrome does when Bun is refused', async () => {
		const client = new SoundcloudClient({
			credentials: { clientId: 'id', oauthToken: 'token' },
		});
		const sent: string[] = [];
		Object.assign(client as unknown as Record<string, unknown>, {
			soundcloud: { api: { getV2: async () => ({ id: 7 }) } },
			bunMutate: async (method: string, endpoint: string, json?: unknown) => {
				sent.push(`bun ${method} ${endpoint} ${JSON.stringify(json ?? null)}`);
				return endpoint.startsWith('me/followings')
					? { status: 200, body: '' }
					: { status: 403, body: '' };
			},
			chromeTlsMutate: async (method: string, endpoint: string) => {
				sent.push(`chrome ${method} ${endpoint}`);
				return endpoint.startsWith('users/')
					? { status: 201, body: '' }
					: {
							status: 403,
							body: '{"url":"https://geo.captcha-delivery.com/captcha/?initialCid=x"}',
						};
			},
		});

		await client.followUser(10);
		await client.likeTrack(20);
		await expect(client.commentOnTrack(20, 'nice', 1_500)).rejects.toThrow(
			'DataDome',
		);
		expect(sent).toEqual([
			'bun POST me/followings/10 null',
			'bun PUT users/7/track_likes/20 null',
			'chrome PUT users/7/track_likes/20',
			'bun POST tracks/20/comments {"comment":{"body":"nice","timestamp":1500}}',
			'chrome POST tracks/20/comments',
		]);
	});
});

describe('SoundcloudClient.searchTracks', () => {
	test('sends only the client ID, so an expired login cannot break search', async () => {
		let request: Request | undefined;
		const fetch = spyOn(globalThis, 'fetch').mockImplementation(
			Object.assign(
				async (input: string | URL | Request, init?: RequestInit) => {
					request = new Request(input, init);
					return Response.json({ collection: [], next_href: null });
				},
				{ preconnect: globalThis.fetch.preconnect },
			),
		);
		try {
			const client = new SoundcloudClient({
				credentials: { clientId: 'client', oauthToken: 'expired' },
			});
			await client.searchTracks('flickermood', 5, 10);
		} finally {
			fetch.mockRestore();
		}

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
	function clientWith(followings: { id: number; username: string }[]) {
		const deleted: string[] = [];
		const api = {
			getV2: async (endpoint: string) => {
				if (endpoint === 'me') return { id: 1 };
				if (endpoint === 'users/1/followings')
					return { collection: followings };
				if (endpoint === 'users/1/comments') {
					return {
						collection: [
							{ id: 30, track_id: 20 },
							{ id: 31, track_id: 99 },
						],
					};
				}
				return { collection: [] };
			},
			getURL: async () => undefined,
			deleteV2: async (endpoint: string) => {
				// This account never reposted the track.
				if (endpoint === 'me/track_reposts/20') {
					throw new Error('Status code 404');
				}
				deleted.push(endpoint);
				return '';
			},
		};
		const tracks = {
			get: async () => ({ id: 20, title: 'Song', user: { id: 7 } }),
		};
		const client = new SoundcloudClient({
			credentials: { clientId: 'id', oauthToken: 'token' },
		});
		(
			client as unknown as {
				soundcloud: { api: typeof api; tracks: typeof tracks };
			}
		).soundcloud = { api, tracks };
		return { client, deleted };
	}

	test('unfollows only whom the gate followed, and undoes this track', async () => {
		const { client, deleted } = clientWith([
			{ id: 5, username: 'followed before' },
			{ id: 7, username: 'uploader' },
			{ id: 8, username: 'gate extra' },
			{ id: 9, username: 'followed after the gate' },
		]);
		const log = spyOn(console, 'log').mockImplementation(() => {});
		try {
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
		} finally {
			log.mockRestore();
		}
		expect(deleted).toEqual([
			'me/followings/7',
			'me/followings/8',
			'users/1/track_likes/20',
			'comments/30',
		]);
	});

	test('unfollows nobody when whom the gate followed is unknown', async () => {
		const { client, deleted } = clientWith([{ id: 7, username: 'uploader' }]);
		const log = spyOn(console, 'log').mockImplementation(() => {});
		try {
			expect(
				await client.cleanupTrack('https://soundcloud.com/a/song', {
					accountId: null,
					followed: null,
				}),
			).toMatchObject({ unfollowed: 0, unliked: 1, unfollowsSkipped: true });
		} finally {
			log.mockRestore();
		}
		expect(deleted.some((e) => e.startsWith('me/followings'))).toBe(false);
	});

	test('touches nothing when the gate ran on another account', async () => {
		const { client, deleted } = clientWith([{ id: 7, username: 'uploader' }]);
		await expect(
			client.cleanupTrack('https://soundcloud.com/a/song', {
				accountId: '2',
				followed: new Set([7]),
			}),
		).rejects.toThrow('another SoundCloud account');
		expect(deleted).toEqual([]);
	});
});
