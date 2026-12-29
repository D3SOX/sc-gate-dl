// Shared by the server, the CLI and the Web UI, so it must stay browser-safe.
import type { OutputFormat } from './types';

/** Best first: the order in which a ZIP's files are preferred. */
export const LOSSLESS_EXTENSIONS = [
	'.flac',
	'.wav',
	'.aiff',
	'.aif',
	'.ape',
	'.wv',
	'.alac',
	'.tta',
] as const;
/** Lossy containers that are converted or, for AAC, retagged. */
export const LOSSY_EXTENSIONS = [
	'.m4a',
	'.aac',
	'.ogg',
	'.opus',
	'.webm',
] as const;

function hasExtension(
	filename: string,
	extensions: readonly string[],
): boolean {
	const lower = filename.toLowerCase();
	return extensions.some((ext) => lower.endsWith(ext));
}

export function isLosslessFormat(filename: string): boolean {
	return hasExtension(filename, LOSSLESS_EXTENSIONS);
}

export function isMp3Format(filename: string): boolean {
	return filename.toLowerCase().endsWith('.mp3');
}

/** True for audio the MP3, M4A/AAC and FLAC outputs can convert. */
function needsMp3Conversion(filename: string): boolean {
	return isLosslessFormat(filename) || hasExtension(filename, LOSSY_EXTENSIONS);
}

export type AudioPlan = 'retag' | 'mp3' | 'm4a-aac' | 'flac' | 'unsupported';

/**
 * What happens to a download for the MP3 and M4A/AAC outputs. Lossy MP3 and AAC play
 * everywhere, so they are only retagged and never re-encoded; other lossy
 * formats and lossless sources are converted. [sourceIsLossless] is the codec
 * probe, or null when it is unknown.
 */
export function planAudioOutput(
	filename: string,
	sourceIsLossless: boolean | null,
	outputFormat: Exclude<OutputFormat, 'original'>,
	/** The probed codec; without one, an .m4a counts as AAC. */
	codecName?: string | null,
): AudioPlan {
	if (!isMp3Format(filename) && !needsMp3Conversion(filename)) {
		return 'unsupported';
	}
	if (outputFormat === 'flac') return 'flac';
	if (
		isMp3Format(filename) ||
		(sourceIsLossless !== true &&
			(codecName == null || codecName === 'aac') &&
			hasExtension(filename, ['.m4a', '.aac']))
	) {
		return 'retag';
	}
	return outputFormat === 'm4a-aac' ? 'm4a-aac' : 'mp3';
}

const PLAN_EXTENSIONS: Record<AudioPlan, string | null> = {
	retag: null,
	unsupported: null,
	mp3: '.mp3',
	'm4a-aac': '.m4a',
	flac: '.flac',
};

/** Like `extname`, so a file named `.song` has none. */
function fileExtension(filename: string): string {
	return filename.match(/(?<=.)\.[^.]*$/)?.[0] ?? '';
}

/** File extension after processing, with the dot. */
function processedExtension(
	filename: string,
	sourceIsLossless: boolean | null,
	outputFormat: OutputFormat,
	codecName: string | null,
): string {
	const own = fileExtension(filename);
	if (outputFormat === 'original') return own;
	const planned =
		PLAN_EXTENSIONS[
			planAudioOutput(filename, sourceIsLossless, outputFormat, codecName)
		];
	// A raw .aac stream is moved into an .m4a when it is tagged.
	return planned ?? (own.toLowerCase() === '.aac' ? '.m4a' : own);
}

/** Strip characters that are unsafe or awkward in filenames, also on Windows. */
export function sanitizeFilenamePart(value: string): string {
	return (
		value
			// biome-ignore lint/suspicious/noControlCharactersInRegex: Windows rejects control characters in filenames.
			.replace(/[\u0000-\u001f\u007f]/g, ' ')
			.replace(/[<>:"/\\|?*]/g, '')
			.replace(/\s+/g, ' ')
			.trim()
	);
}

/** `Artist - Title` from metadata fields, plus the extension with its dot. */
export function artistTitleFilename(
	artist: string | undefined,
	title: string | undefined,
	extension: string,
): string {
	const safeArtist = sanitizeFilenamePart(artist || '') || 'Unknown Artist';
	const safeTitle = sanitizeFilenamePart(title || '') || 'Unknown Title';
	return `${safeArtist} - ${safeTitle}${extension}`;
}

/** Predicted output name for the metadata step. */
export function previewProcessedFilename(
	downloadFilename: string,
	options: {
		nameAsArtistTitle: boolean;
		artist?: string;
		title?: string;
		outputFormat?: OutputFormat;
		sourceIsLossless?: boolean | null;
		sourceCodec?: string | null;
	},
): string {
	const extension = processedExtension(
		downloadFilename,
		options.sourceIsLossless ?? null,
		options.outputFormat ?? 'mp3-320',
		options.sourceCodec ?? null,
	);
	if (options.nameAsArtistTitle) {
		return artistTitleFilename(
			options.artist,
			options.title,
			extension || '.mp3',
		);
	}
	const own = fileExtension(downloadFilename);
	return downloadFilename.slice(0, -own.length || undefined) + extension;
}
