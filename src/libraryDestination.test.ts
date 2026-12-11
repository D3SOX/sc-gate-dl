import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
	copyFile,
	link,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
	type LibraryFs,
	libraryDirFromEnv,
	moveIntoLibrary,
} from './libraryDestination';

describe('libraryDirFromEnv', () => {
	test('is null when unset or blank', () => {
		expect(libraryDirFromEnv(undefined)).toBeNull();
		expect(libraryDirFromEnv('  ')).toBeNull();
	});

	test('resolves to an absolute path', () => {
		expect(libraryDirFromEnv('music')).toBe(resolve('music'));
	});
});

describe('moveIntoLibrary', () => {
	let root: string;
	let downloads: string;
	let library: string;

	const fsError = (code: string) =>
		Object.assign(new Error(code), { code }) as NodeJS.ErrnoException;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'sc-gate-library-'));
		downloads = join(root, 'downloads');
		library = join(root, 'Music', 'SoundCloud');
		await Bun.write(join(downloads, '.keep'), '');
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	test('creates the folder and moves the file', async () => {
		const source = join(downloads, 'Artist - Title.mp3');
		await writeFile(source, 'audio');

		expect(await moveIntoLibrary(source, library)).toBe('Artist - Title.mp3');
		expect(existsSync(source)).toBe(false);
		expect(await readFile(join(library, 'Artist - Title.mp3'), 'utf8')).toBe(
			'audio',
		);
	});

	test('never replaces an existing library file', async () => {
		await Bun.write(join(library, 'Artist - Title.mp3'), 'first');
		await Bun.write(join(library, 'Artist - Title (2).mp3'), 'second');
		const source = join(downloads, 'Artist - Title.mp3');
		await writeFile(source, 'third');

		expect(await moveIntoLibrary(source, library)).toBe(
			'Artist - Title (3).mp3',
		);
		expect(await readFile(join(library, 'Artist - Title.mp3'), 'utf8')).toBe(
			'first',
		);
		expect(
			await readFile(join(library, 'Artist - Title (3).mp3'), 'utf8'),
		).toBe('third');
	});

	test('keeps no library copy when the source cannot be removed', async () => {
		const source = join(downloads, 'Artist - Title.mp3');
		await writeFile(source, 'audio');

		// A read-only folder cannot stand in here: Windows ignores the mode, and
		// root may delete anyway.
		await expect(
			moveIntoLibrary(source, library, undefined, {
				link,
				copyFile,
				rename,
				rm: async (path, options) => {
					if (path === source) throw fsError('EACCES');
					return rm(path, options);
				},
			}),
		).rejects.toThrow('EACCES');
		expect(existsSync(join(library, 'Artist - Title.mp3'))).toBe(false);
		expect(existsSync(source)).toBe(true);
	});

	/** A library on another device: links from downloads/ fail with EXDEV. */
	const otherDevice = (overrides: Partial<LibraryFs> = {}): LibraryFs => ({
		link: async (from, to) => {
			if (String(from).startsWith(downloads)) throw fsError('EXDEV');
			return link(from, to);
		},
		copyFile,
		rename,
		...overrides,
	});

	test('copies from another device next to the target, then moves it', async () => {
		await Bun.write(join(library, 'Artist - Title.mp3'), 'first');
		const source = join(downloads, 'Artist - Title.mp3');
		await writeFile(source, 'audio');

		expect(
			await moveIntoLibrary(source, library, undefined, otherDevice()),
		).toBe('Artist - Title (2).mp3');
		expect(
			await readFile(join(library, 'Artist - Title (2).mp3'), 'utf8'),
		).toBe('audio');
		expect((await readdir(library)).sort()).toEqual([
			'Artist - Title (2).mp3',
			'Artist - Title.mp3',
		]);
		expect(existsSync(source)).toBe(false);
	});

	test('renames the copy on a library without hard links', async () => {
		const source = join(downloads, 'Artist - Title.mp3');
		await writeFile(source, 'audio');
		const noLinks = otherDevice({
			link: async () => {
				throw fsError('EPERM');
			},
		});

		expect(await moveIntoLibrary(source, library, undefined, noLinks)).toBe(
			'Artist - Title.mp3',
		);
		expect(await readdir(library)).toEqual(['Artist - Title.mp3']);
		expect(existsSync(source)).toBe(false);
	});

	test('never replaces a file when deliveries without hard links race', async () => {
		const noLinks = otherDevice({
			link: async () => {
				throw fsError('EPERM');
			},
		});
		const first = join(downloads, 'a', 'Artist - Title.mp3');
		const second = join(downloads, 'b', 'Artist - Title.mp3');
		await Bun.write(first, 'first');
		await Bun.write(second, 'second');

		const names = await Promise.all([
			moveIntoLibrary(first, library, undefined, noLinks),
			moveIntoLibrary(second, library, undefined, noLinks),
		]);
		expect(names.sort()).toEqual([
			'Artist - Title (2).mp3',
			'Artist - Title.mp3',
		]);
		const contents = await Promise.all(
			names.map((name) => readFile(join(library, name), 'utf8')),
		);
		expect(contents.sort()).toEqual(['first', 'second']);
	});

	test('leaves no partial file when the copy fails', async () => {
		const source = join(downloads, 'Artist - Title.mp3');
		await writeFile(source, 'audio');
		const failingCopy = otherDevice({
			copyFile: async (_from, to) => {
				await writeFile(to, 'aud');
				throw fsError('ENOSPC');
			},
		});

		await expect(
			moveIntoLibrary(source, library, undefined, failingCopy),
		).rejects.toThrow('ENOSPC');
		expect(await readdir(library)).toEqual([]);
		expect(existsSync(source)).toBe(true);
	});
});
