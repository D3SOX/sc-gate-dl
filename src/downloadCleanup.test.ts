import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	cleanupCancelledDownloadArtifacts,
	removeStaleTemporaryFiles,
} from './downloadCleanup';

let downloadsDir: string;
beforeEach(async () => {
	downloadsDir = await mkdtemp(join(tmpdir(), 'sc-gate-dl-cleanup-'));
});
afterEach(() => rm(downloadsDir, { recursive: true, force: true }));

describe('cleanupCancelledDownloadArtifacts', () => {
	test('removes known job files and matching incomplete temps', async () => {
		await Bun.write(join(downloadsDir, 'track.mp3'), 'done');
		await Bun.write(join(downloadsDir, 'track.mp3.crdownload'), 'partial');
		await Bun.write(join(downloadsDir, 'keep.mp3'), 'keep');

		const removed = await cleanupCancelledDownloadArtifacts({
			downloadsDir,
			filenames: ['track.mp3'],
		});

		expect(removed).toContain('track.mp3');
		expect(removed).toContain('track.mp3.crdownload');
		expect((await readdir(downloadsDir)).sort()).toEqual(['keep.mp3']);
	});

	test('sweeps orphan .crdownload and .part files', async () => {
		await Bun.write(join(downloadsDir, 'Unconfirmed 123.crdownload'), 'chrome');
		await Bun.write(join(downloadsDir, 'song.flac.part'), 'ytdlp');
		await Bun.write(join(downloadsDir, 'finished.wav'), 'ok');

		await cleanupCancelledDownloadArtifacts({ downloadsDir });

		expect((await readdir(downloadsDir)).sort()).toEqual(['finished.wav']);
	});

	test('ignores path traversal in filenames', async () => {
		await Bun.write(join(downloadsDir, 'safe.mp3'), 'ok');

		const removed = await cleanupCancelledDownloadArtifacts({
			downloadsDir,
			filenames: ['../safe.mp3', '..', '', 'nested/safe.mp3'],
		});

		expect(removed).toEqual([]);
		expect(await Bun.file(join(downloadsDir, 'safe.mp3')).exists()).toBeTrue();
	});

	test('can preserve unrelated incomplete files outside an active queue slot', async () => {
		await Bun.write(join(downloadsDir, 'cancelled.wav'), 'done');
		await Bun.write(join(downloadsDir, 'other.crdownload'), 'active');

		await cleanupCancelledDownloadArtifacts({
			downloadsDir,
			filenames: ['cancelled.wav'],
			sweepIncomplete: false,
		});

		expect((await readdir(downloadsDir)).sort()).toEqual(['other.crdownload']);
	});
});

test('removes temporary files of a killed run once they are a day old', async () => {
	const old = [
		`.converting-${crypto.randomUUID()}.mp3`,
		`.artwork-${crypto.randomUUID()}`,
		`.existing-cover-${crypto.randomUUID()}.jpg`,
		`.${crypto.randomUUID()}.mp3.partial`,
	];
	const recent = `.converting-${crypto.randomUUID()}.mp3`;
	const users = [
		'.artwork-mine',
		'.converting-foo.flac',
		'.gitkeep',
		'song.mp3',
	];
	for (const name of [...old, recent, ...users]) {
		await Bun.write(join(downloadsDir, name), 'x');
	}
	const run = `.yt-dlp-${crypto.randomUUID()}`;
	await mkdir(join(downloadsDir, run));
	await Bun.write(join(downloadsDir, run, 'song.part'), 'x');
	const lastWeek = new Date(Date.now() - 7 * 24 * 60 * 60_000);
	for (const name of [...old, run, ...users]) {
		await utimes(join(downloadsDir, name), lastWeek, lastWeek);
	}

	await removeStaleTemporaryFiles(downloadsDir);
	expect((await readdir(downloadsDir)).sort()).toEqual(
		[recent, ...users].sort(),
	);
});
