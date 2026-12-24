import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DownloadHistory, historyEnabledFromEnv } from './downloadHistory';
import type { HistoryEntry, SearchResult } from './types';

let dir: string;
let file: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'sc-gate-history-'));
	file = join(dir, 'data', 'history.json');
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

function entry(id: string, status: HistoryEntry['status'] = 'ready') {
	return {
		id,
		soundcloudUrl: `https://soundcloud.com/a/${id}`,
		title: id,
		artist: 'a',
		artworkUrl: null,
		status,
		error: null,
		finishedAt: '2026-12-13T10:00:00.000Z',
	} satisfies HistoryEntry;
}

describe('DownloadHistory', () => {
	test('keeps the newest first, replaces a job that finished again, and caps the list', async () => {
		const history = new DownloadHistory(file, 2);
		await Promise.all([history.add(entry('a')), history.add(entry('b'))]);
		await history.add(entry('a', 'error'));
		await history.add(entry('c'));

		const saved = await new DownloadHistory(file).list();
		expect(saved.map((e) => [e.id, e.status])).toEqual([
			['c', 'ready'],
			['a', 'error'],
		]);
	});

	test('marks tracks that were downloaded, however their link was written', async () => {
		const history = new DownloadHistory(file);
		await history.add(entry('done'));
		await history.add(entry('failed', 'error'));
		const results = [
			{ url: 'https://soundcloud.com/A/Done/?in=a/sets/b' },
			{ url: 'https://soundcloud.com/a/failed' },
			{ url: 'https://soundcloud.com/a/new' },
		] as SearchResult[];
		const marked = await history.markDownloaded(results);
		expect(marked.map((result) => result.downloaded)).toEqual([
			true,
			undefined,
			undefined,
		]);
		// A broken file must not break a search.
		await writeFile(file, '{');
		expect(await new DownloadHistory(file).markDownloaded(results)).toEqual(
			results,
		);
	});

	test('removes one entry or all of them', async () => {
		const history = new DownloadHistory(file);
		await history.add(entry('a'));
		await history.add(entry('b'));
		await history.remove('a');
		expect((await history.list()).map((e) => e.id)).toEqual(['b']);
		await history.remove();
		expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([]);
	});

	test('never replaces a file it could not read', async () => {
		// Root reads any file, and Windows has no Unix permission bits.
		if (process.getuid?.() === 0 || process.platform === 'win32') return;
		await new DownloadHistory(file).add(entry('a'));
		await chmod(file, 0o000);
		try {
			await expect(new DownloadHistory(file).add(entry('b'))).rejects.toThrow();
		} finally {
			await chmod(file, 0o600);
		}
		expect((await new DownloadHistory(file).list()).map((e) => e.id)).toEqual([
			'a',
		]);
	});

	test('skips entries it cannot read', async () => {
		await writeFile(
			join(dir, 'h.json'),
			JSON.stringify([{ id: 1 }, entry('a')]),
		);
		const history = new DownloadHistory(join(dir, 'h.json'));
		expect((await history.list()).map((e) => e.id)).toEqual(['a']);
	});
});

test('history is on unless turned off', () => {
	expect(historyEnabledFromEnv('')).toBe(true);
	expect(historyEnabledFromEnv('false')).toBe(false);
	expect(historyEnabledFromEnv('0')).toBe(false);
});
