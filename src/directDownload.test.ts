import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DirectDownloader, normalizeDirectDownloadUrl } from './directDownload';
import * as outbound from './safeOutboundUrl';
import { resolveGateProviderUrl } from './utils';

const cwd = process.cwd();
let dir: string;
let requests: { url: string; cookie: string | null; referer: string | null }[];
let restore: () => void;

/** Answers for both hosts; `safeFetch` refuses local addresses itself. */
function answer(url: URL): Response {
	switch (url.pathname) {
		case '/start':
			return Response.redirect(
				"https://cdn.test/files/Don't%20Stop%20(Remix)?sig=secret",
				302,
			);
		case "/files/Don't%20Stop%20(Remix)":
			return new Response('audio', {
				headers: { 'content-type': 'audio/wav' },
			});
		case '/named':
			return new Response('named', {
				headers: { 'content-disposition': 'attachment; filename="../a.mp3"' },
			});
		case '/page':
			return new Response('<title>File</title>', {
				headers: { 'content-type': 'text/html; charset=utf-8' },
			});
		case '/loop':
			return Response.redirect('https://gate.test/loop?token=secret', 302);
		default:
			return new Response('gone', { status: 410 });
	}
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'sc-gate-direct-test-'));
	process.chdir(dir);
	requests = [];
	const server = Bun.serve({
		port: 0,
		fetch(request) {
			const url = new URL(request.headers.get('x-url') ?? '');
			requests.push({
				url: url.href,
				cookie: request.headers.get('cookie'),
				referer: request.headers.get('referer'),
			});
			return answer(url);
		},
	});
	const fetchSpy = spyOn(outbound, 'safeFetch').mockImplementation(
		async (url, init) => ({
			url,
			response: await fetch(server.url, {
				...init,
				headers: { ...init?.headers, 'x-url': url },
				redirect: 'manual',
			}),
		}),
	);
	restore = () => {
		fetchSpy.mockRestore();
		void server.stop(true);
	};
});
afterEach(async () => {
	restore();
	process.chdir(cwd);
	await rm(dir, { recursive: true, force: true });
});

const saved = () => readdir(join(dir, 'downloads'));

test('follows redirects, keeps the whole URL and sends the cookie only to its origin', async () => {
	const filename = await new DirectDownloader().downloadAudio(
		'https://gate.test/start',
		{ cookie: 'sid=1', referer: 'https://gate.test/g/x' },
	);
	expect(filename).toBe("Don't Stop (Remix).wav");
	expect(await readFile(join(dir, 'downloads', filename), 'utf8')).toBe(
		'audio',
	);
	expect(requests).toEqual([
		{
			url: 'https://gate.test/start',
			cookie: 'sid=1',
			referer: 'https://gate.test/g/x',
		},
		{
			url: "https://cdn.test/files/Don't%20Stop%20(Remix)?sig=secret",
			cookie: null,
			referer: null,
		},
	]);
});

test('takes the name the server gives, without its folders, and never overwrites', async () => {
	const first = await new DirectDownloader().downloadAudio(
		'https://cdn.test/named',
	);
	const second = await new DirectDownloader().downloadAudio(
		'https://cdn.test/named',
	);
	expect(first).toBe('a.mp3');
	expect(second).toMatch(/^a \[\w+\]\.mp3$/);
	expect((await saved()).sort()).toEqual([second, first].sort());
});

test('refuses web pages, errors and endless redirects without leaking the query', async () => {
	for (const [path, message] of [
		['page', 'returned HTML instead of a file'],
		['gone', 'HTTP 410 for https://gate.test/gone'],
		['loop', 'Too many redirects from https://gate.test/loop'],
	]) {
		const error = await new DirectDownloader()
			.downloadAudio(`https://gate.test/${path}?token=secret`)
			.catch((error: Error) => error);
		expect(String(error)).toContain(message ?? '');
		expect(String(error)).not.toContain('secret');
	}
	expect(await saved()).toEqual([]);
});

test('complete links keep apostrophes and closing brackets', () => {
	const url = "https://cdn.test/files/Don't%20Stop%20(Remix).wav?sig=abc";
	expect(normalizeDirectDownloadUrl(url)).toBe(url);
	expect(normalizeDirectDownloadUrl('https://cdn.test/Song%20(Remix)')).toBe(
		'https://cdn.test/Song%20(Remix)',
	);
	expect(resolveGateProviderUrl(url)).toEqual({ url, provider: 'direct' });
	// In prose they still end the link.
	expect(
		resolveGateProviderUrl("Get it ('https://cdn.test/a.wav')!")?.url,
	).toBe('https://cdn.test/a.wav');
});
