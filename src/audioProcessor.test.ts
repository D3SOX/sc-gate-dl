import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AudioProcessor, outputBitrateFromEnv } from './audioProcessor';

// FFmpeg is slow on a busy machine.
setDefaultTimeout(60_000);

describe('AudioProcessor.processAudio', () => {
	test('never touches the path named by an uploaded artwork file', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'sc-gate-dl-artwork-'));
		const previousCwd = process.cwd();
		try {
			process.chdir(dir);
			await mkdir('downloads');
			await Bun.write('victim.txt', 'keep me');
			await Bun.write('downloads/song.xyz', 'audio');

			await new AudioProcessor('ffmpeg', 'ffprobe').processAudio(
				'song.xyz',
				{},
				{
					artwork: { buffer: new ArrayBuffer(4), fileName: '../victim.txt' },
					losslessHandling: 'never',
				},
			);

			expect(await Bun.file(join(dir, 'victim.txt')).text()).toBe('keep me');
			expect(await readdir(join(dir, 'downloads'))).toEqual(['song.xyz']);
		} finally {
			process.chdir(previousCwd);
			await rm(dir, { recursive: true, force: true });
		}
	});
});

async function ffmpeg(...args: string[]): Promise<void> {
	const proc = Bun.spawn(['ffmpeg', '-v', 'error', '-y', ...args]);
	if ((await proc.exited) !== 0) throw new Error(`ffmpeg ${args.join(' ')}`);
}

async function probe(path: string): Promise<{
	tags: Record<string, string>;
	covers: number;
	coverWidth?: number;
	codec?: string;
	kbps: number;
	seconds: number;
}> {
	const proc = Bun.spawn([
		'ffprobe',
		'-v',
		'quiet',
		'-print_format',
		'json',
		'-show_format',
		'-show_streams',
		path,
	]);
	const data = JSON.parse(await new Response(proc.stdout).text()) as {
		format: { tags?: Record<string, string>; duration?: string };
		streams: {
			codec_type: string;
			codec_name: string;
			bit_rate?: string;
			width?: number;
		}[];
	};
	const tags = Object.fromEntries(
		Object.entries(data.format.tags ?? {}).map(([k, v]) => [
			k.toLowerCase(),
			v,
		]),
	);
	const audio = data.streams.find((s) => s.codec_type === 'audio');
	const covers = data.streams.filter((s) => s.codec_type === 'video');
	return {
		tags,
		covers: covers.length,
		coverWidth: covers[0]?.width,
		codec: audio?.codec_name,
		seconds: Math.round(Number(data.format.duration)),
		kbps: Math.round(Number(audio?.bit_rate) / 1000),
	};
}

/** MD5 of every audio packet, to prove a retag copied the audio unchanged. */
async function audioPacketHashes(path: string): Promise<string[]> {
	const proc = Bun.spawn([
		'ffprobe',
		'-v',
		'quiet',
		'-select_streams',
		'a',
		'-show_packets',
		'-show_data_hash',
		'md5',
		'-of',
		'csv=p=0',
		'-show_entries',
		'packet=data_hash',
		path,
	]);
	return (await new Response(proc.stdout).text()).trim().split('\n');
}

describe('AudioProcessor.processAudio with FFmpeg', () => {
	const sourceUrl = 'https://soundcloud.com/artist/track';
	let dir: string;
	let previousCwd: string;

	async function inTempDir(run: () => Promise<void>): Promise<void> {
		dir = await mkdtemp(join(tmpdir(), 'sc-gate-dl-tags-'));
		previousCwd = process.cwd();
		try {
			process.chdir(dir);
			await mkdir('downloads');
			await ffmpeg('-f', 'lavfi', '-i', 'sine=d=1', 'downloads/song.wav');
			await ffmpeg(
				'-f',
				'lavfi',
				'-i',
				'color=c=red:s=16x16',
				'-frames:v',
				'1',
				'cover.png',
			);
			await run();
		} finally {
			process.chdir(previousCwd);
			await rm(dir, { recursive: true, force: true });
		}
	}

	async function encodeSource(codec: string, name: string): Promise<void> {
		await ffmpeg(
			'-i',
			'downloads/song.wav',
			'-c:a',
			codec,
			`downloads/${name}`,
		);
		await rm('downloads/song.wav');
	}

	/** A 32 pixel wide image, while the embedded covers here have 16 pixels. */
	async function newArtwork(format = 'png') {
		const fileName = `new.${format}`;
		await ffmpeg(
			'-f',
			'lavfi',
			'-i',
			'color=c=blue:s=32x32',
			'-frames:v',
			'1',
			fileName,
		);
		return { buffer: await Bun.file(fileName).arrayBuffer(), fileName };
	}

	async function taggedMp3WithCover(): Promise<void> {
		await ffmpeg(
			'-i',
			'downloads/song.wav',
			'-i',
			'cover.png',
			'-map',
			'0:a',
			'-map',
			'1:v',
			'-c:v',
			'copy',
			'-id3v2_version',
			'3',
			'-metadata',
			'title=Old title',
			'-metadata',
			'composer=Someone',
			'downloads/song.mp3',
		);
		await rm('downloads/song.wav');
	}

	const processor = () => new AudioProcessor('ffmpeg', 'ffprobe');

	test('a retag keeps unrelated tags and the existing cover', () =>
		inTempDir(async () => {
			await taggedMp3WithCover();
			await processor().processAudio(
				'song.mp3',
				{ title: 'New title' },
				{ artwork: null, sourceUrl },
			);
			const { tags, covers, seconds } = await probe('downloads/song.mp3');
			expect(seconds).toBe(1);
			expect(tags.title).toBe('New title');
			expect(tags.composer).toBe('Someone');
			expect(tags.comment).toBe(sourceUrl);
			expect(covers).toBe(1);
			expect(await readdir('downloads')).toEqual(['song.mp3']);
		}));

	test('an empty tag is removed and a missing one is kept', () =>
		inTempDir(async () => {
			await taggedMp3WithCover();
			const file = 'downloads/song.mp3';
			await processor().processAudio('song.mp3', {
				album: 'Promo Pack',
				genre: 'House',
			});
			await processor().processAudio('song.mp3', { album: '' });
			const { tags } = await probe(file);
			expect(tags.album).toBeUndefined();
			expect(tags.genre).toBe('House');
			expect(tags.title).toBe('Old title');
		}));

	test(
		'a retag keeps an embedded cover larger than 10 MiB',
		() =>
			inTempDir(async () => {
				// Noise, because PNG would shrink anything else.
				const noise = new Uint8Array(2200 * 2200 * 3);
				for (let at = 0; at < noise.length; at += 65_536) {
					crypto.getRandomValues(noise.subarray(at, at + 65_536));
				}
				await Bun.write('noise.rgb', noise);
				await ffmpeg(
					'-f',
					'rawvideo',
					'-pix_fmt',
					'rgb24',
					'-s',
					'2200x2200',
					'-i',
					'noise.rgb',
					'cover.png',
				);
				expect(Bun.file('cover.png').size).toBeGreaterThan(10 * 1024 * 1024);
				await taggedMp3WithCover();
				await processor().processAudio(
					'song.mp3',
					{ title: 'New title' },
					{ artwork: null },
				);
				expect((await probe('downloads/song.mp3')).covers).toBe(1);
			}),
		30_000,
	);

	test.each([{ title: 'New title' }, {}])(
		'a retag to %p with new artwork replaces the old cover',
		(metadata) =>
			inTempDir(async () => {
				await taggedMp3WithCover();
				await processor().processAudio('song.mp3', metadata, {
					artwork: await newArtwork(),
				});
				expect(await probe('downloads/song.mp3')).toMatchObject({
					covers: 1,
					coverWidth: 32,
				});
			}),
	);

	test.each([
		['webp', 'm4a-aac'],
		['gif', 'flac'],
		['gif', 'm4a-aac'],
		['bmp', 'mp3-320'],
	] as const)('a %s cover works in %s output', (format, outputFormat) =>
		inTempDir(async () => {
			const output = await processor().processAudio(
				'song.wav',
				{ title: 'Song' },
				{
					artwork: await newArtwork(format),
					outputFormat,
					losslessHandling: 'always',
				},
			);
			expect(await probe(output)).toMatchObject({
				covers: 1,
				coverWidth: 32,
				seconds: 1,
			});
		}),
	);

	for (const outputFormat of ['mp3-320', 'flac'] as const) {
		test(`a ${outputFormat} conversion without artwork finishes coverless`, () =>
			inTempDir(async () => {
				const output = await processor().processAudio(
					'song.wav',
					{ title: 'Song' },
					{ artwork: null, outputFormat, losslessHandling: 'never', sourceUrl },
				);
				const { tags, covers } = await probe(output);
				expect(tags.title).toBe('Song');
				expect(tags.comment).toBe(sourceUrl);
				expect(covers).toBe(0);
			}));
	}

	test('M4A/AAC output encodes a lossless source at the configured bitrate', () =>
		inTempDir(async () => {
			// A pure tone needs less than the target bitrate, so use noise.
			await ffmpeg(
				'-f',
				'lavfi',
				'-i',
				'anoisesrc=d=1:c=pink',
				'-ac',
				'2',
				'downloads/song.wav',
			);
			const output = await new AudioProcessor(
				'ffmpeg',
				'ffprobe',
				192,
			).processAudio(
				'song.wav',
				{ title: 'Song' },
				{
					artwork: {
						buffer: await Bun.file('cover.png').arrayBuffer(),
						fileName: 'cover.png',
					},
					outputFormat: 'm4a-aac',
					losslessHandling: 'always',
					sourceUrl,
				},
			);
			expect(output).toBe(join('downloads', 'song.m4a'));
			const { tags, covers, codec, kbps } = await probe(output);
			expect(codec).toBe('aac');
			expect(kbps).toBeLessThanOrEqual(200);
			expect(kbps).toBeGreaterThan(150);
			expect(tags.title).toBe('Song');
			expect(tags.comment).toBe(sourceUrl);
			expect(covers).toBe(1);
			expect(await readdir('downloads')).toEqual(['song.m4a']);
		}));

	test('an AAC download is retagged, not re-encoded, for MP3 output', () =>
		inTempDir(async () => {
			await encodeSource('aac', 'song.m4a');
			const before = await audioPacketHashes('downloads/song.m4a');
			const output = await processor().processAudio(
				'song.m4a',
				{ title: 'Song' },
				{ artwork: null, losslessHandling: 'always', sourceUrl },
			);
			expect(output).toBe(join('downloads', 'song.m4a'));
			const { tags, codec } = await probe(output);
			expect(codec).toBe('aac');
			expect(tags.title).toBe('Song');
			expect(await audioPacketHashes(output)).toEqual(before);
		}));

	test('an untagged AAC .m4a with a cover stays byte-identical', () =>
		inTempDir(async () => {
			await ffmpeg(
				'-i',
				'downloads/song.wav',
				'-i',
				'cover.png',
				'-map',
				'0:a',
				'-map',
				'1:v',
				'-c:a',
				'aac',
				'-c:v',
				'copy',
				'-disposition:v',
				'attached_pic',
				'downloads/song.m4a',
			);
			await rm('downloads/song.wav');
			const before = await Bun.file('downloads/song.m4a').arrayBuffer();
			const output = await processor().processAudio(
				'song.m4a',
				{},
				{ artwork: null, losslessHandling: 'never', sourceUrl },
			);
			expect(output).toBe(join('downloads', 'song.m4a'));
			expect(await Bun.file(output).arrayBuffer()).toEqual(before);
			expect((await probe(output)).covers).toBe(1);
		}));

	test.each([{}, { title: 'Song' }])(
		'a raw .aac download with the tags %p moves into an .m4a',
		(metadata) =>
			inTempDir(async () => {
				await encodeSource('aac', 'song.aac');
				const output = await processor().processAudio('song.aac', metadata, {
					artwork: null,
					losslessHandling: 'never',
				});
				expect(output).toBe(join('downloads', 'song.m4a'));
				expect((await probe(output)).tags).toMatchObject(metadata);
				expect(await readdir('downloads')).toEqual(['song.m4a']);
			}),
	);

	test('an Ogg download is converted to MP3', () =>
		inTempDir(async () => {
			await encodeSource('libvorbis', 'song.ogg');
			const output = await processor().processAudio(
				'song.ogg',
				{ title: 'Song' },
				{ artwork: null, losslessHandling: 'always' },
			);
			expect(output).toBe(join('downloads', 'song.mp3'));
			expect((await probe(output)).codec).toBe('mp3');
		}));

	test('an ALAC source with the same name is kept unless it is removed', () =>
		inTempDir(async () => {
			await encodeSource('alac', 'song.m4a');
			const kept = await processor().processAudio(
				'song.m4a',
				{ title: 'Song' },
				{ artwork: null, outputFormat: 'm4a-aac', losslessHandling: 'never' },
			);
			expect(kept).not.toBe('downloads/song.m4a');
			expect((await probe('downloads/song.m4a')).codec).toBe('alac');
			expect((await probe(kept)).codec).toBe('aac');
			await rm(kept);

			const replaced = await processor().processAudio(
				'song.m4a',
				{ title: 'Song' },
				{ artwork: null, outputFormat: 'm4a-aac', losslessHandling: 'always' },
			);
			expect(replaced).toBe(join('downloads', 'song.m4a'));
			expect((await probe(replaced)).codec).toBe('aac');
			expect(await readdir('downloads')).toEqual(['song.m4a']);
		}));
});

describe('outputBitrateFromEnv', () => {
	test('defaults to 320 when unset or blank', () => {
		expect(outputBitrateFromEnv(undefined)).toBe(320);
		expect(outputBitrateFromEnv('')).toBe(320);
	});

	test('accepts 64 to 320 kbps', () => {
		expect(outputBitrateFromEnv('64')).toBe(64);
		expect(outputBitrateFromEnv(' 256 ')).toBe(256);
	});

	test.each(['63', '321', '128k', 'abc'])('rejects %p', (value) => {
		expect(() => outputBitrateFromEnv(value)).toThrow('SC_GATE_DL_BITRATE');
	});
});
