import { describe, expect, test } from 'bun:test';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	decodeBsdtarName,
	findZipExtractor,
	hasZipSignature,
	resolveDownloadedAudio,
	selectArchiveAudioMember,
} from './archiveAudio';

describe('ZIP audio resolution', () => {
	test('recognizes ZIP signatures instead of relying on the extension', () => {
		expect(
			hasZipSignature(new Uint8Array([0x50, 0x4b, 0x03, 0x04])),
		).toBeTrue();
		expect(
			hasZipSignature(new Uint8Array([0x50, 0x4b, 0x05, 0x06])),
		).toBeTrue();
		expect(
			hasZipSignature(new Uint8Array([0x49, 0x44, 0x33, 0x04])),
		).toBeFalse();
	});

	test.each([
		[
			'a lossless file over its lossy copy',
			['cover.jpg', 'Track.mp3', '__MACOSX/._Track.flac', 'Track.flac'],
			{ member: 'Track.flac', matched: true, others: [] },
		],
		[
			'supported lossy audio when there is no lossless file',
			['notes.txt', 'audio/song.m4a'],
			{ member: 'audio/song.m4a', matched: false, others: [] },
		],
		[
			'the wanted track, whatever the format of the others',
			['01 Other.wav', '02 Track.mp3'],
			{ member: '02 Track.mp3', matched: true, others: ['01 Other.wav'] },
		],
		[
			'any track when none has the title, and says so',
			['01 Other.wav', '02 Another.wav'],
			{
				member: '01 Other.wav',
				matched: false,
				others: ['02 Another.wav'],
			},
		],
		[
			'the most similar name when only another version is there, and says so',
			['01 Other.wav', '02 Track (Extended).mp3'],
			{
				member: '02 Track (Extended).mp3',
				matched: false,
				others: ['01 Other.wav'],
			},
		],
		[
			'one of two files that only share their name',
			['CD1/Track.wav', 'CD2/Track.wav'],
			{ member: 'CD1/Track.wav', matched: true, others: ['CD2/Track.wav'] },
		],
		[
			'a format only listed as convertible',
			['b.tta'],
			{ member: 'b.tta', matched: false, others: [] },
		],
	])('picks %s', (_, members, expected) => {
		expect(selectArchiveAudioMember(members, 'Artist - Track')).toEqual(
			expected,
		);
	});

	test('finds a title in another script', () => {
		expect(
			selectArchiveAudioMember(
				['01 群青.wav', '02 夜に駆ける.mp3'],
				'YOASOBI - 夜に駆ける',
			),
		).toMatchObject({ member: '02 夜に駆ける.mp3', matched: true });
	});

	test('returns null when the archive has no supported audio', () => {
		expect(selectArchiveAudioMember(['cover.png', 'README.txt'])).toBeNull();
	});

	test('falls back to bsdtar, and to tar only when tar is bsdtar', () => {
		const which = (found: string[]) => (name: string) =>
			found.includes(name) ? `/bin/${name}` : null;
		const gnuTar = () => false;
		expect(findZipExtractor(which(['unzip', 'bsdtar']), gnuTar)).toEqual({
			kind: 'unzip',
			bin: '/bin/unzip',
		});
		expect(findZipExtractor(which(['bsdtar', 'tar']), gnuTar)).toEqual({
			kind: 'bsdtar',
			bin: '/bin/bsdtar',
		});
		expect(findZipExtractor(which(['tar']), gnuTar)).toBeNull();
		expect(findZipExtractor(which(['tar']), () => true)).toEqual({
			kind: 'bsdtar',
			bin: '/bin/tar',
		});
	});

	test('decodes the escapes in bsdtar listings', () => {
		expect(decodeBsdtarName('Ca khúc.flac')).toBe('Ca khúc.flac');
		expect(decodeBsdtarName('tab\\there.wav')).toBe('tab\there.wav');
		expect(decodeBsdtarName('a\\\\b \\001.wav')).toBe('a\\b \u0001.wav');
		expect(decodeBsdtarName('caf\\303\\251.wav')).toBe('café.wav');
	});

	const extractors = [
		['unzip', () => findZipExtractor()],
		[
			'bsdtar',
			() =>
				findZipExtractor((name) => (name === 'unzip' ? null : Bun.which(name))),
		],
	] as const;
	const zipBin = Bun.which('zip');
	describe.each(extractors)('with %s', (name, extractor) => {
		const available = zipBin !== null && extractor()?.kind === name;

		/** Zips `files` as `archive` and resolves it. */
		async function resolveZip(
			files: Record<string, string>,
			archive = 'download.zip',
			title?: string,
		) {
			await using folder = await mkdtempDisposable(
				join(tmpdir(), 'sc-gate-dl-archive-test-'),
			);
			const source = join(folder.path, 'source');
			for (const [member, content] of Object.entries(files)) {
				await Bun.write(join(source, member), content);
			}
			const zip = Bun.spawnSync(
				[
					zipBin as string,
					'-q',
					join(folder.path, archive),
					...Object.keys(files),
				],
				{ cwd: source },
			);
			expect(zip.exitCode).toBe(0);
			const audio = await resolveDownloadedAudio(
				archive,
				title,
				folder.path,
				extractor(),
			);
			return {
				audio,
				content: await Bun.file(join(folder.path, audio)).text(),
				archiveKept: await Bun.file(join(folder.path, archive)).exists(),
			};
		}

		test.skipIf(!available)(
			'extracts the preferred audio from an extensionless ZIP',
			async () => {
				expect(
					await resolveZip(
						{ 'song.mp3': 'lossy', 'song.flac': 'lossless' },
						'download.bin',
					),
				).toEqual({
					audio: 'song.flac',
					content: 'lossless',
					archiveKept: false,
				});
			},
		);

		test.skipIf(!available)(
			'extracts the wanted track, and keeps a ZIP only when it had to guess',
			async () => {
				const files = { '01 Other.wav': 'other', '02 Wanted.wav': 'wanted' };
				expect(await resolveZip(files, 'ep.zip', 'Artist - Wanted')).toEqual({
					audio: '02 Wanted.wav',
					content: 'wanted',
					archiveKept: false,
				});
				expect(
					await resolveZip(files, 'ep.zip', 'Artist - Third'),
				).toMatchObject({
					archiveKept: true,
				});
			},
		);

		test.skipIf(!available)(
			'does not overwrite a ZIP named like its audio member',
			async () => {
				const { audio, ...rest } = await resolveZip(
					{ 'track.flac': 'lossless' },
					'track.flac',
				);
				expect(audio).not.toBe('track.flac');
				expect(rest).toEqual({ content: 'lossless', archiveKept: false });
			},
		);

		// Windows has no file names with these characters.
		test.skipIf(!available || process.platform === 'win32')(
			'extracts a member whose name contains wildcard characters',
			async () => {
				const { content } = await resolveZip({
					'Track [Free DL] *?.wav': 'lossless',
				});
				expect(content).toBe('lossless');
			},
		);

		test.skipIf(!available)(
			'extracts a deflated member with a Unicode name from a folder',
			async () => {
				const content = 'lossless audio '.repeat(20_000);
				expect(await resolveZip({ 'Bài hát/Ca khúc.wav': content })).toEqual({
					audio: 'Ca khúc.wav',
					content,
					archiveKept: false,
				});
			},
		);
	});
});
