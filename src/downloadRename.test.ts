import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	renameToFreeDownloadName,
	reserveDownloadFilename,
} from './downloadRename';

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'sc-gate-dl-rename-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test('gives concurrent downloads with the same name separate files', async () => {
	const names = await Promise.all([
		reserveDownloadFilename(dir, 'track.mp3'),
		reserveDownloadFilename(dir, 'track.mp3'),
		reserveDownloadFilename(dir, 'track.mp3'),
	]);

	expect(new Set(names).size).toBe(3);
	expect(names).toContain('track.mp3');
	expect((await readdir(dir)).sort()).toEqual(names.sort());
});

test('renames without replacing another file', async () => {
	const read = (name: string) => Bun.file(join(dir, name)).text();
	await Bun.write(join(dir, 'a.mp3'), 'a');
	await Bun.write(join(dir, 'b.mp3'), 'b');
	const id = '11111111-1111-1111-1111-111111111111';

	const names = await Promise.all([
		renameToFreeDownloadName(dir, 'a.mp3', 'Artist - Title.mp3', { id }),
		renameToFreeDownloadName(dir, 'b.mp3', 'Artist - Title.mp3', { id }),
	]);
	expect(names).toEqual([
		'Artist - Title.mp3',
		'Artist - Title [11111111].mp3',
	]);
	expect(await Promise.all(names.map(read))).toEqual(['a', 'b']);

	expect(
		await renameToFreeDownloadName(
			dir,
			'Artist - Title [11111111].mp3',
			'Artist - Title.mp3',
			{ mayReplace: 'Artist - Title.mp3' },
		),
	).toBe('Artist - Title.mp3');
	expect(await read('Artist - Title.mp3')).toBe('b');
	expect(await readdir(dir)).toEqual(['Artist - Title.mp3']);
});
