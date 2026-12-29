import { rm } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { confirm, input } from '@inquirer/prompts';
import type { SoundcloudTrack } from 'soundcloud.ts';
import { renameToFreeDownloadName } from './downloadRename';
import { isLosslessFormat, isMp3Format, planAudioOutput } from './outputFormat';
import type { Artwork, Metadata, OutputFormat } from './types';
import {
	errorMessage,
	getDefaultMetadata,
	REPO_URL,
	runForText,
} from './utils';

const TAG_FIELDS = ['title', 'artist', 'album', 'genre'] as const;
/** Larger embedded covers stay out of the job store. */
const MAX_COVER_BYTES = 10 * 1024 * 1024;

type ProbeStream = {
	index: number;
	tags?: Record<string, string>;
	codec_type?: string;
	codec_name?: string;
	bit_rate?: string;
	disposition?: { attached_pic?: number };
};

type FfprobeResult = {
	format?: { tags?: Record<string, string>; bit_rate?: string };
	streams?: ProbeStream[];
};

export type ProcessAudioOptions = {
	/** New cover. Without one, an embedded cover of the source is kept. */
	artwork?: Artwork | null;
	losslessHandling?: 'prompt' | 'always' | 'never';
	outputFormat?: Exclude<OutputFormat, 'original'>;
	/** Written to the comment tag so the file links back to the track. */
	sourceUrl?: string;
	/** Goes into the file name when the plain one is taken. */
	id?: string;
};

type Cover = {
	/** The image file, or null for a picture embedded in the source. */
	path: string | null;
	streamIndex: number;
	codecName: string | undefined;
};

type TagOptions = {
	metadata: Metadata;
	sourceUrl?: string;
	cover: Cover | null;
};

/** FFmpeg inputs, maps and tags shared by every conversion and retag. */
function ffmpegTagArgs(
	inputPath: string,
	audioCodec: string[],
	{ metadata, sourceUrl, cover }: TagOptions,
): string[] {
	const args = ['-i', inputPath];
	if (cover?.path) args.push('-i', cover.path);
	args.push('-map', '0:a', ...audioCodec);
	if (cover) {
		args.push(
			'-map',
			`${cover.path ? 1 : 0}:${cover.streamIndex}`,
			// Other image formats, such as WebP, do not fit into every container.
			// `-frames:v 1` would also end the audio after the first picture.
			...(cover.codecName === 'mjpeg' || cover.codecName === 'png'
				? ['-c:v', 'copy']
				: [
						'-c:v',
						'mjpeg',
						'-pix_fmt',
						'yuvj444p',
						'-q:v',
						'2',
						'-vf',
						'trim=end_frame=1',
					]),
			'-disposition:v',
			'attached_pic',
			'-metadata:s:v',
			'title=Album cover',
			'-metadata:s:v',
			'comment=Cover (front)',
		);
	}
	for (const key of TAG_FIELDS) {
		// An empty value removes the tag; a missing one keeps what the file has.
		if (metadata[key] !== undefined) {
			args.push('-metadata', `${key}=${metadata[key]}`);
		}
	}
	if (sourceUrl) args.push('-metadata', `comment=${sourceUrl}`);
	return args;
}

function findCoverStream(probe: FfprobeResult | null): ProbeStream | undefined {
	return probe?.streams?.find(
		(stream) =>
			stream.codec_type === 'video' &&
			(stream.disposition?.attached_pic === 1 ||
				stream.codec_name === 'mjpeg' ||
				stream.codec_name === 'png'),
	);
}

function printMetadata(heading: string, metadata: Metadata): void {
	console.log(`\n${heading}:`);
	for (const field of TAG_FIELDS) {
		console.log(
			`  ${field[0]?.toUpperCase()}${field.slice(1)}:`,
			metadata[field] || '(not set)',
		);
	}
	console.log();
}

/** Output bitrate in kbps from `SC_GATE_DL_BITRATE`. Unset or blank means 320. */
export function outputBitrateFromEnv(value: string | undefined): number {
	const text = value?.trim();
	if (!text) return 320;
	const kbps = /^\d+$/.test(text) ? Number(text) : Number.NaN;
	if (!(kbps >= 64 && kbps <= 320)) {
		throw new Error(
			`SC_GATE_DL_BITRATE=${text} is not a valid bitrate. Use a number of kbps from 64 to 320, or leave it unset for 320.`,
		);
	}
	return kbps;
}

export function isLosslessCodec(codecName: string | null): boolean {
	const codec = codecName?.toLowerCase() ?? '';
	return (
		['alac', 'flac', 'wavpack', 'ape', 'tta'].includes(codec) ||
		codec.startsWith('pcm_') ||
		codec.startsWith('dsd_')
	);
}

function replaceExtension(filename: string, extension: string): string {
	return `${basename(filename, extname(filename))}${extension}`;
}

export class AudioProcessor {
	constructor(
		private readonly ffmpegBin: string,
		private readonly ffprobeBin: string,
		/** MP3/AAC bitrate for lossless sources, from `SC_GATE_DL_BITRATE`. */
		private bitrateKbps = 320,
	) {}

	/** Bitrate for the next conversions, after Settings changed it. */
	setBitrate(kbps: number): void {
		this.bitrateKbps = kbps;
	}

	async readMp3Metadata(inputPath: string): Promise<Metadata | null> {
		const probeData = await this.runFfprobe(inputPath);
		if (!probeData) {
			return null;
		}

		const tagSources = [
			...(probeData.streams ?? [])
				.filter((stream) => stream.codec_type === 'audio')
				.map((stream) => stream.tags),
			probeData.format?.tags,
		];
		if (!tagSources.some(Boolean)) return null;
		const tags: Record<string, string> = Object.assign({}, ...tagSources);

		// MP3 metadata can be in different cases
		const getTag = (key: string): string | undefined => {
			return tags[key] || tags[key.toUpperCase()];
		};

		return {
			title: getTag('title'),
			artist: getTag('artist'),
			album: getTag('album'),
			genre: getTag('genre'),
		};
	}

	/** Extract embedded cover art (MP3 APIC, FLAC picture, M4A covr). */
	async extractCoverArt(inputPath: string): Promise<Artwork | null> {
		const coverStream = findCoverStream(await this.runFfprobe(inputPath));
		if (!coverStream) {
			return null;
		}

		const extension = coverStream.codec_name === 'png' ? 'png' : 'jpg';
		const outputPath = join(
			'./downloads',
			`.existing-cover-${crypto.randomUUID()}.${extension}`,
		);

		try {
			await this.runFfmpeg([
				'-i',
				inputPath,
				'-map',
				`0:${coverStream.index}`,
				'-c',
				'copy',
				'-y',
				outputPath,
			]);
			const file = Bun.file(outputPath);
			if (!(await file.exists()) || file.size === 0) {
				return null;
			}
			if (file.size > MAX_COVER_BYTES) {
				console.warn(
					`Skipping embedded cover art: ${file.size} bytes exceeds ${MAX_COVER_BYTES}`,
				);
				return null;
			}
			return {
				buffer: await file.arrayBuffer(),
				fileName: `existing-cover.${extension}`,
			};
		} catch (error) {
			console.warn(`Failed to extract cover art: ${errorMessage(error)}`);
			return null;
		} finally {
			await rm(outputPath, { force: true });
		}
	}

	/** Asks for the tags. Null when an MP3 should keep its own. */
	async promptForMetadata(
		track: SoundcloudTrack,
		filename: string,
	): Promise<Metadata | null> {
		if (isMp3Format(filename)) {
			const existing = await this.readMp3Metadata(
				join('./downloads', filename),
			);
			if (existing) {
				printMetadata('Current MP3 metadata', existing);
				const wantToRetag = await confirm({
					message: 'Do you want to retag this MP3 file?',
					default: true,
				});
				if (!wantToRetag) return null;
			}
		}

		const metadata = getDefaultMetadata(track);
		printMetadata('Fetched metadata', metadata);

		console.log(
			'Now you can correct the metadata for the resulting audio file. All fields are optional and will be used if provided.',
		);

		for (const field of TAG_FIELDS) {
			const corrected = await input({
				message: `Check and correct the ${field}`,
				default: metadata[field],
				prefill: 'editable',
			});
			metadata[field] = corrected.trim() || undefined;
		}
		return metadata;
	}

	async processAudio(
		filename: string,
		metadata: Metadata,
		options: ProcessAudioOptions = {},
	): Promise<string> {
		const {
			losslessHandling = 'prompt',
			outputFormat = 'mp3-320',
			sourceUrl,
			id,
		} = options;
		const inputPath = join('./downloads', filename);
		const probe = await this.runFfprobe(inputPath);
		const audioStream = probe?.streams?.find(
			(stream) => stream.codec_type === 'audio',
		);
		const codecName = audioStream?.codec_name ?? null;
		const lossless = codecName
			? isLosslessCodec(codecName)
			: isLosslessFormat(filename) || null;
		const plan = planAudioOutput(filename, lossless, outputFormat, codecName);
		if (plan === 'unsupported') {
			console.warn(
				`Unsupported file type: ${filename}. Leaving as is... If you want support for this file type, please create an issue about this on ${REPO_URL}/issues`,
			);
			return inputPath;
		}
		const newArtwork = options.artwork?.buffer.byteLength
			? options.artwork
			: null;
		// Without new tags, the file stays byte-identical. A raw .aac stream has
		// no tags or cover to lose and still moves into an .m4a, as the Web UI
		// preview shows.
		if (
			plan === 'retag' &&
			!newArtwork &&
			TAG_FIELDS.every((field) => metadata[field] === undefined) &&
			extname(filename).toLowerCase() !== '.aac'
		) {
			return inputPath;
		}

		// The artwork name may come from a client upload, so never use it as a
		// path. Without an extension, FFmpeg goes by the content.
		const artworkPath = join('./downloads', `.artwork-${crypto.randomUUID()}`);
		try {
			let cover: Cover | null = null;
			if (newArtwork) {
				await Bun.write(artworkPath, newArtwork.buffer);
				const image = await this.runFfprobe(artworkPath);
				cover = {
					path: artworkPath,
					streamIndex: 0,
					codecName: image?.streams?.[0]?.codec_name,
				};
			} else {
				// Keep the cover the download already has.
				const embedded = findCoverStream(probe);
				if (embedded) {
					cover = {
						path: null,
						streamIndex: embedded.index,
						codecName: embedded.codec_name,
					};
				}
			}
			const tags = { metadata, sourceUrl, cover };
			if (plan === 'retag') return await this.retag(inputPath, tags, id);

			if (lossless === false && plan === 'flac') {
				console.warn(
					`Source codec ${codecName ?? 'unknown'} is lossy; FLAC conversion cannot restore lost audio quality.`,
				);
			}
			// Lossy sources keep their own rate, so a 128k stream never becomes fake
			// 320k. MP3 at 44.1 and 48 kHz has no rate below 32k.
			const minKbps = plan === 'mp3' ? 32 : 8;
			const sourceKbps =
				Math.round(
					Number(audioStream?.bit_rate || probe?.format?.bit_rate) / 1000,
				) || 192;
			const targetKbps = lossless
				? this.bitrateKbps
				: Math.min(this.bitrateKbps, Math.max(minKbps, sourceKbps));
			const { extension, codec, label } = {
				flac: {
					extension: '.flac',
					codec: ['-c:a', 'flac', '-compression_level', '8'],
					label: 'FLAC',
				},
				mp3: {
					extension: '.mp3',
					codec: [
						'-c:a',
						'libmp3lame',
						'-b:a',
						`${targetKbps}k`,
						'-id3v2_version',
						'3',
					],
					label: `MP3 (${targetKbps}kbps)`,
				},
				'm4a-aac': {
					extension: '.m4a',
					codec: ['-c:a', 'aac', '-b:a', `${targetKbps}k`],
					label: `M4A/AAC (${targetKbps}kbps)`,
				},
			}[plan];

			console.log(`Converting to ${label}...`);
			const converted = await this.writeWithFfmpeg(
				ffmpegTagArgs(inputPath, codec, tags),
				extension,
			);
			return await this.placeConverted(
				converted,
				inputPath,
				replaceExtension(filename, extension),
				losslessHandling,
				id,
			);
		} finally {
			await rm(artworkPath, { force: true });
		}
	}

	private runFfmpeg(args: string[]): Promise<string> {
		return runForText(this.ffmpegBin, ['-hide_banner', '-v', 'error', ...args]);
	}

	/** Run FFmpeg into a hidden temporary file in downloads/ and return its path. */
	private async writeWithFfmpeg(
		args: string[],
		extension: string,
	): Promise<string> {
		const outputPath = join(
			'./downloads',
			`.converting-${crypto.randomUUID()}${extension}`,
		);
		try {
			await this.runFfmpeg([...args, '-y', outputPath]);
		} catch (error) {
			await rm(outputPath, { force: true });
			throw error;
		}
		return outputPath;
	}

	/**
	 * Give a converted file its final name and remove the source when wanted.
	 * When both share a name, the source is replaced only if it is removed
	 * anyway; otherwise the converted file gets a free name.
	 */
	private async placeConverted(
		convertedPath: string,
		inputPath: string,
		desiredFilename: string,
		losslessHandling: 'prompt' | 'always' | 'never',
		id?: string,
	): Promise<string> {
		const sourceFilename = basename(inputPath);
		try {
			const removeSource =
				losslessHandling === 'prompt'
					? await confirm({
							message: `Do you want to remove the ${isLosslessFormat(sourceFilename) ? 'lossless' : 'source'} file now?`,
							default: true,
						})
					: losslessHandling === 'always';
			const outputPath = join(
				'./downloads',
				await renameToFreeDownloadName(
					'./downloads',
					basename(convertedPath),
					desiredFilename,
					{ id, mayReplace: removeSource ? sourceFilename : undefined },
				),
			);
			if (removeSource && outputPath !== inputPath) {
				// The converted file is in place, so a stuck source must not fail the job.
				await rm(inputPath).then(
					() => console.log(`✓ Removed ${inputPath}`),
					(error) =>
						console.warn(
							`Could not remove ${inputPath}: ${errorMessage(error)}`,
						),
				);
			}
			console.log(`✓ Saved ${outputPath}`);
			return outputPath;
		} finally {
			await rm(convertedPath, { force: true });
		}
	}

	/** Rewrite the tags of an MP3 or AAC file without re-encoding it. */
	private async retag(
		inputPath: string,
		tags: TagOptions,
		id?: string,
	): Promise<string> {
		const mp3 = isMp3Format(inputPath);
		const extension = mp3 ? '.mp3' : '.m4a';
		console.log(`Retagging ${mp3 ? 'MP3' : 'M4A'}...`);
		// Existing tags stay; only the fields given here are replaced.
		const retagged = await this.writeWithFfmpeg(
			ffmpegTagArgs(
				inputPath,
				mp3 ? ['-c:a', 'copy', '-id3v2_version', '3'] : ['-c:a', 'copy'],
				tags,
			),
			extension,
		);
		// A raw .aac stream cannot hold tags, so it moves into an .m4a.
		const filename = basename(inputPath);
		return this.placeConverted(
			retagged,
			inputPath,
			extname(filename).toLowerCase() === extension
				? filename
				: replaceExtension(filename, extension),
			'always',
			id,
		);
	}

	private async runFfprobe(inputPath: string): Promise<FfprobeResult | null> {
		try {
			const stdout = await runForText(this.ffprobeBin, [
				'-v',
				'quiet',
				'-print_format',
				'json',
				'-show_format',
				'-show_streams',
				inputPath,
			]);
			return JSON.parse(stdout) as FfprobeResult;
		} catch (error) {
			console.warn(`Failed to probe audio: ${errorMessage(error)}`);
			return null;
		}
	}

	/** The downloaded file's audio codec, such as `aac` or `flac`. */
	async audioCodec(inputPath: string): Promise<string | null> {
		const probe = await this.runFfprobe(inputPath);
		return (
			probe?.streams?.find((stream) => stream.codec_type === 'audio')
				?.codec_name ?? null
		);
	}
}
