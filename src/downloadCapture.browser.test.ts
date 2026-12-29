import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'puppeteer-core';
import { withDownloadRenameLock } from './downloadRename';
import { captureBrowserDownload } from './downloadStream';
import { useTestBrowser } from './testBrowser';
import type { JobProgress } from './types';

const cwd = process.cwd();
const browser = useTestBrowser();
let server: ReturnType<typeof Bun.serve>;
let dir: string;

/** Sends `chunks` 1 KB blocks, one every `delayMs`, then waits when `stall` is set. */
function slowFile(chunks: number, delayMs: number, stall = false) {
	let sent = 0;
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (sent === chunks) {
				if (stall) return new Promise<void>(() => {});
				controller.close();
				return;
			}
			await Bun.sleep(delayMs);
			sent++;
			controller.enqueue(new Uint8Array(1024).fill(65));
		},
	});
}

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		idleTimeout: 0,
		fetch(request) {
			const { pathname, searchParams } = new URL(request.url);
			const headers = {
				'content-type': 'audio/wav',
				'content-disposition': 'attachment; filename="master.wav"',
			};
			if (pathname === '/file')
				return new Response(searchParams.get('job'), { headers });
			if (pathname === '/slow')
				return new Response(slowFile(10, 150), { headers });
			if (pathname === '/stall')
				return new Response(slowFile(2, 10, true), { headers });
			return new Response('<title>Gate</title>', {
				headers: { 'content-type': 'text/html' },
			});
		},
	});
});
afterAll(async () => {
	await server?.stop(true);
	process.chdir(cwd);
	await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
	if (dir) await rm(dir, { recursive: true, force: true });
	dir = await mkdtemp(join(tmpdir(), 'sc-gate-capture-test-'));
	process.chdir(dir);
});

const downloads = () => readdir(join(dir, 'downloads'));

async function capture(
	path: string,
	options: Partial<Parameters<typeof captureBrowserDownload>[1]> = {},
) {
	const page: Page = await browser().newPage();
	try {
		await page.goto(server.url.href);
		return await captureBrowserDownload(page, {
			label: 'Test',
			click: () =>
				page.evaluate((href) => {
					const link = document.createElement('a');
					link.href = href;
					link.click();
				}, path),
			signal: new AbortController().signal,
			onProgress: null,
			...options,
		});
	} finally {
		await page.close();
	}
}

test('two downloads with the same suggested name keep their own file', async () => {
	const first = await capture('/file?job=A');
	const second = await capture('/file?job=B');
	expect(first).toBe('master.wav');
	expect(second).toMatch(/^master \[\w+\]\.wav$/);
	expect((await downloads()).sort()).toEqual([first, second].sort());
	expect(await readFile(join(dir, 'downloads', first), 'utf8')).toBe('A');
	expect(await readFile(join(dir, 'downloads', second), 'utf8')).toBe('B');
}, 30_000);

test('a started download may take longer than both limits', async () => {
	const seen: Partial<JobProgress>[] = [];
	const filename = await capture('/slow', {
		startTimeoutMs: 1_000,
		idleTimeoutMs: 1_000,
		onProgress: (_stage, _message, _percent, extra) => {
			if (extra) seen.push(extra);
		},
	});
	expect((await readFile(join(dir, 'downloads', filename))).byteLength).toBe(
		10 * 1024,
	);
	expect(seen.length).toBeGreaterThan(0);
}, 30_000);

test('a download that stops sending or never starts fails and leaves nothing', async () => {
	await expect(capture('/stall', { idleTimeoutMs: 700 })).rejects.toThrow(
		'Test download stalled',
	);
	await expect(capture('/page', { startTimeoutMs: 300 })).rejects.toThrow(
		'Test download did not start',
	);
	expect(await downloads()).toEqual([]);
}, 30_000);

test('aborting the signal ends a pending download with its reason', async () => {
	const closing = new AbortController();
	setTimeout(() => closing.abort(new Error('Download cancelled')), 300);
	const started = Date.now();
	await expect(capture('/stall', { signal: closing.signal })).rejects.toThrow(
		'Download cancelled',
	);
	expect(Date.now() - started).toBeLessThan(5_000);
	expect(await downloads()).toEqual([]);
	await expect(
		capture('/file?job=C', { signal: closing.signal }),
	).rejects.toThrow('Download cancelled');
}, 30_000);

test('aborting while the finished file waits for its name keeps no file', async () => {
	const closing = new AbortController();
	const unlock = Promise.withResolvers<void>();
	const lock = withDownloadRenameLock(() => unlock.promise);
	const download = capture('/file?job=D', { signal: closing.signal });
	download.catch(() => {});
	const finished = async () => {
		const [folder] = await downloads().catch(() => []);
		if (!folder) return false;
		const [file] = await readdir(join(dir, 'downloads', folder));
		return (
			file !== undefined &&
			(await readFile(join(dir, 'downloads', folder, file), 'utf8')) === 'D'
		);
	};
	while (!(await finished())) await Bun.sleep(20);
	// The browser reports the end just after the file is complete.
	await Bun.sleep(300);
	closing.abort(new Error('Download cancelled'));
	unlock.resolve();
	await lock;
	await expect(download).rejects.toThrow('Download cancelled');
	expect(await downloads()).toEqual([]);
}, 30_000);
