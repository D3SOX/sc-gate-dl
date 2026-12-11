import { afterEach, expect, test } from 'bun:test';
import Soundcloud from 'soundcloud.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

function answer(body: string, status = 200) {
	globalThis.fetch = (async () =>
		new Response(body, {
			status,
			headers: { 'content-type': 'application/json; charset=utf-8' },
		})) as unknown as typeof fetch;
}

test('a DELETE answered with an empty JSON body counts as done', async () => {
	// SoundCloud answers unfollows and unlikes this way.
	answer('');
	const api = new Soundcloud('client', 'token').api;
	expect(await api.deleteV2('me/followings/1')).toBe('');
});

test('a GET answered with an empty JSON body still fails', async () => {
	answer('');
	const api = new Soundcloud('client', 'token').api;
	await expect(api.getV2('users/1/followings')).rejects.toThrow();
});

test('a JSON body is still parsed', async () => {
	answer('{"id":1}');
	const api = new Soundcloud('client', 'token').api;
	expect(await api.putV2('me/followings/1')).toEqual({ id: 1 });
});

test('a failed request still throws', async () => {
	answer('', 404);
	const api = new Soundcloud('client', 'token').api;
	await expect(api.deleteV2('me/followings/1')).rejects.toThrow(
		'Status code 404',
	);
});
