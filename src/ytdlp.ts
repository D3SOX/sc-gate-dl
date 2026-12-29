import { mkdir, readdir, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { renameToFreeDownloadName } from './downloadRename';
import { envSoundcloudAccessToken } from './soundcloudAuth';
import { titleMatchScore } from './titleMatch';
import type { BandcampAlbumTrackChoice, ProgressCallback } from './types';
import {
	errorMessage,
	isBandcampAlbumUrl,
	isBandcampUrl,
	isSoundcloudUrl,
	writeSoundcloudNetscapeCookies,
} from './utils';

export type YtDlpDownloadOptions = {
	/** Names the track to download from a Bandcamp album. */
	matchTitle?: string;
	/**
	 * Called unless exactly one album track matches the title.
	 * Return a track URL from `error.tracks` to continue; throw/reject to abort.
	 */
	onAlbumMatchFailed?: (error: BandcampAlbumMatchError) => Promise<string>;
};

const DOWNLOADS_DIR = './downloads';
/** How long yt-dlp may go without a line of output; a download reports twice a second. */
const YTDLP_DOWNLOAD_IDLE_MS = 5 * 60_000;
const YTDLP_METADATA_IDLE_MS = 60_000;
const PROGRESS_PREFIX = 'SC_GATE_DL_PROGRESS:';
/** Unfinished files, and extra files a user's yt-dlp config may ask for. */
const NOT_THE_DOWNLOAD_RE =
	/\.(?:part|ytdl|tmp|json|description|jpe?g|png|webp|gif|avif|vtt|srt|ass|lrc|ttml|srv\d|url|webloc|desktop)$/i;

// Work around Bandcamp's client challenge, which also blocks newer Chrome
// targets (chrome-152): https://github.com/yt-dlp/yt-dlp/issues/17618
const BANDCAMP_IMPERSONATION_ARGS = ['--impersonate', 'firefox'];

type FlatEntry = {
	title?: string;
	url?: string;
	webpage_url?: string;
};

export type YtDlpProgress = {
	downloadBytes?: number;
	totalBytes?: number;
	percent: number;
};

function parseProgressNumber(value: string | undefined): number | undefined {
	if (!value || value === 'NA') return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Parse the stable, machine-readable progress template passed to yt-dlp. */
export function parseYtDlpProgressLine(line: string): YtDlpProgress | null {
	if (!line.startsWith(PROGRESS_PREFIX)) return null;

	const [
		downloadedValue,
		totalValue,
		estimateValue,
		fragmentValue,
		fragmentsValue,
	] = line.slice(PROGRESS_PREFIX.length).split(':');
	const downloadBytes = parseProgressNumber(downloadedValue);
	const totalBytes =
		parseProgressNumber(totalValue) ?? parseProgressNumber(estimateValue);
	const fragment = parseProgressNumber(fragmentValue);
	const fragments = parseProgressNumber(fragmentsValue);

	let percent = 0;
	if (
		downloadBytes !== undefined &&
		totalBytes !== undefined &&
		totalBytes > 0
	) {
		percent = (downloadBytes / totalBytes) * 100;
	} else if (
		fragment !== undefined &&
		fragments !== undefined &&
		fragments > 0
	) {
		percent = (fragment / fragments) * 100;
	}

	return {
		downloadBytes,
		totalBytes,
		percent: Math.min(100, Math.max(0, percent)),
	};
}

/** Thrown when the title does not name exactly one track of a Bandcamp album. */
export class BandcampAlbumMatchError extends Error {
	override name = 'BandcampAlbumMatchError';

	constructor(
		message: string,
		readonly matchTitle: string | undefined,
		readonly tracks: BandcampAlbumTrackChoice[],
	) {
		super(message);
	}
}

/** The URL of the album track to download. */
export async function pickAlbumTrack(
	tracks: BandcampAlbumTrackChoice[],
	{ matchTitle, onAlbumMatchFailed }: YtDlpDownloadOptions,
): Promise<string> {
	const scores = tracks.map(({ title }) =>
		titleMatchScore(title, matchTitle ?? ''),
	);
	const best = Math.max(1, ...scores);
	const matches = tracks.filter((_, index) => scores[index] === best);
	const [match] = matches;
	if (match && matches.length === 1) {
		console.log(`Bandcamp album: matched “${match.title}” → ${match.url}`);
		return match.url;
	}

	const titles = (match ? matches : tracks).map(({ title }) => title);
	const problem = !matchTitle
		? 'The Bandcamp album has several tracks and there is no title to match'
		: match
			? `Several tracks of the Bandcamp album match “${matchTitle}”`
			: `No track of the Bandcamp album is clearly “${matchTitle}”`;
	const error = new BandcampAlbumMatchError(
		`${problem}: ${titles.join(', ')}`,
		matchTitle,
		tracks,
	);
	if (!onAlbumMatchFailed) throw error;
	const selected = await onAlbumMatchFailed(error);
	if (!tracks.some(({ url }) => url === selected))
		throw new Error('Choose a track from the offered Bandcamp album.');
	return selected;
}

function getYtDlpBin(): string {
	const ytDlpBin = Bun.which('yt-dlp');
	if (!ytDlpBin) {
		throw new Error(
			'yt-dlp is not installed. Please make sure it is in your PATH (required for Bandcamp / SoundCloud downloads).',
		);
	}
	return ytDlpBin;
}

/**
 * Check that yt-dlp can resolve SoundCloud's authenticated original-download
 * format with the locally exported cookies. This performs extraction and the
 * format availability HEAD request, but does not download the audio.
 */
export async function canAccessSoundcloudOriginalDownload(
	url: string,
	cookiesJsonPath = 'soundcloud-cookies.json',
): Promise<boolean> {
	const cookiesPath = await writeSoundcloudNetscapeCookies(
		cookiesJsonPath,
		undefined,
		await envSoundcloudAccessToken(),
	);
	if (!cookiesPath) return false;

	try {
		await new YtDlpDownloader('SoundCloud').runYtDlp(
			[
				'--simulate',
				'--no-playlist',
				'--no-warnings',
				'--cookies',
				cookiesPath,
				'-f',
				'download',
				url,
			],
			YTDLP_METADATA_IDLE_MS,
		);
		return true;
	} catch (error) {
		console.warn(
			`SoundCloud original download preflight failed: ${errorMessage(error)}`,
		);
		return false;
	} finally {
		await rm(cookiesPath, { force: true });
	}
}

/**
 * Downloads audio via yt-dlp into ./downloads (Bandcamp, SoundCloud, …).
 * Browserless — no gate browser / SoundCloud session automation.
 *
 * SoundCloud: the login (current access token plus `soundcloud-cookies.json`)
 * is passed to yt-dlp so downloadable tracks can fetch the original upload.
 *
 * Bandcamp album URLs: downloads only the track `pickAlbumTrack` finds.
 */
export class YtDlpDownloader {
	private progressCallback: ProgressCallback | null = null;
	private activeProcess: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | null = null;
	private closed = false;

	constructor(private readonly sourceLabel: string) {}

	setProgressCallback(callback: ProgressCallback) {
		this.progressCallback = callback;
	}

	async close(): Promise<void> {
		this.closed = true;
		const running = this.activeProcess;
		this.activeProcess = null;
		running?.kill('SIGTERM');
	}

	/**
	 * Run yt-dlp and return its stdout, without the lines [onLine] gets. It is
	 * stopped after [idleMs] without a new line.
	 */
	async runYtDlp(
		args: string[],
		idleMs: number,
		onLine?: (line: string) => void,
	): Promise<string> {
		if (this.closed) {
			throw new Error('yt-dlp downloader is closed');
		}
		const subprocess = Bun.spawn([getYtDlpBin(), ...args], {
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			// Windows' code page mangles titles in yt-dlp's messages.
			env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
		});
		this.activeProcess = subprocess;
		let stalled = false;
		const idle = setTimeout(() => {
			stalled = true;
			subprocess.kill();
		}, idleMs);
		const stderrText = new Response(subprocess.stderr).text();
		const output: string[] = [];
		try {
			for await (const line of createInterface({
				input: Readable.from(subprocess.stdout),
				crlfDelay: Number.POSITIVE_INFINITY,
			})) {
				idle.refresh();
				if (onLine) onLine(line);
				else output.push(line);
			}
			const exitCode = await subprocess.exited;
			if (stalled) {
				throw new Error(`yt-dlp made no progress for ${idleMs / 1000} seconds`);
			}
			if (exitCode !== 0) {
				const reason = subprocess.signalCode
					? `signal ${subprocess.signalCode}`
					: `code ${exitCode}`;
				const stderr = (await stderrText).trim();
				throw new Error(
					`yt-dlp exited with ${reason}${stderr ? `: ${stderr.slice(-1_000)}` : ''}`,
				);
			}
			return output.join('\n');
		} finally {
			clearTimeout(idle);
			subprocess.kill();
			await subprocess.exited;
			if (this.activeProcess === subprocess) {
				this.activeProcess = null;
			}
		}
	}

	async downloadAudio(
		url: string,
		options: YtDlpDownloadOptions = {},
	): Promise<string> {
		let downloadUrl = url;

		if (isBandcampAlbumUrl(url)) {
			downloadUrl = await this.resolveBandcampAlbumTrack(url, options);
		}

		this.progressCallback?.(
			'downloading',
			`Downloading from ${this.sourceLabel} via yt-dlp...`,
			0,
		);
		console.log(`${this.sourceLabel}: downloading via yt-dlp → ${downloadUrl}`);

		// A private output directory keeps yt-dlp from reusing or overwriting a
		// file another job downloaded from the same track.
		// Absolute, because yt-dlp puts relative ones below the user's `--paths`.
		const runDir = resolve(DOWNLOADS_DIR, `.yt-dlp-${crypto.randomUUID()}`);
		await mkdir(runDir, { recursive: true });
		let filename: string;
		try {
			const outputTemplate = join(runDir, '%(title)s [%(id)s].%(ext)s');
			const bandcamp = isBandcampUrl(downloadUrl);
			const soundcloud = isSoundcloudUrl(downloadUrl);
			// Prefer SoundCloud's original upload (`download`) when the track allows it.
			// That format is only listed for registered users — pass cookies when available.
			const format = soundcloud ? 'download/bestaudio/best' : 'bestaudio/best';
			const args = [
				...(bandcamp ? BANDCAMP_IMPERSONATION_ARGS : []),
				'--no-mtime',
				// The user's config may keep the source of an extracted audio file.
				'--no-keep-video',
				'--no-playlist',
				'--quiet',
				'--newline',
				'--progress',
				'--progress-delta',
				'0.5',
				'--progress-template',
				`${PROGRESS_PREFIX}%(progress.downloaded_bytes)s:%(progress.total_bytes)s:%(progress.total_bytes_estimate)s:%(progress.fragment_index)s:%(progress.fragment_count)s`,
				'-f',
				format,
				'-o',
				outputTemplate,
				'--no-warnings',
			];

			let cookiesPath: string | null = null;
			if (soundcloud) {
				cookiesPath = await writeSoundcloudNetscapeCookies(
					undefined,
					undefined,
					await envSoundcloudAccessToken(),
				);
				if (cookiesPath) {
					args.push('--cookies', cookiesPath);
					console.log(
						`${this.sourceLabel}: using the SoundCloud login for yt-dlp (original download if available)`,
					);
				} else {
					console.warn(
						`${this.sourceLabel}: no SoundCloud login — original SoundCloud downloads may be unavailable`,
					);
				}
			}

			args.push(downloadUrl);

			try {
				await this.runYtDlp(args, YTDLP_DOWNLOAD_IDLE_MS, (line) => {
					const progress = parseYtDlpProgressLine(line);
					if (!progress) return;
					this.progressCallback?.(
						'downloading',
						`Downloading from ${this.sourceLabel} via yt-dlp...`,
						progress.percent,
						{
							downloadBytes: progress.downloadBytes,
							totalBytes: progress.totalBytes,
						},
					);
				});
			} finally {
				if (cookiesPath) await rm(cookiesPath, { force: true });
			}

			const [finished, ...more] = (await readdir(runDir)).filter(
				(name) => !NOT_THE_DOWNLOAD_RE.test(name),
			);
			if (!finished) throw new Error('yt-dlp finished without a file');
			if (more.length > 0) {
				throw new Error(
					`yt-dlp downloaded ${more.length + 1} files instead of one track`,
				);
			}
			filename = await renameToFreeDownloadName(
				DOWNLOADS_DIR,
				join(basename(runDir), finished),
				finished,
			);
		} finally {
			await rm(runDir, { recursive: true, force: true });
		}

		console.log(`${this.sourceLabel}: downloaded ${filename}`);
		this.progressCallback?.('downloading', 'Download complete', 100);
		return filename;
	}

	private async resolveBandcampAlbumTrack(
		albumUrl: string,
		options: YtDlpDownloadOptions,
	): Promise<string> {
		const { matchTitle } = options;
		const matchingLabel = matchTitle
			? `Matching “${matchTitle}” on Bandcamp album...`
			: 'Listing Bandcamp album tracks...';
		this.progressCallback?.('handling_gates', matchingLabel, 45);
		console.log(
			matchTitle
				? `${this.sourceLabel}: album URL — matching track “${matchTitle}”…`
				: `${this.sourceLabel}: album URL — no title to match; listing tracks…`,
		);

		const stdout = await this.runYtDlp(
			[
				...BANDCAMP_IMPERSONATION_ARGS,
				'--flat-playlist',
				'-J',
				'--no-warnings',
				albumUrl,
			],
			YTDLP_METADATA_IDLE_MS,
		);

		const data = JSON.parse(stdout) as {
			entries?: FlatEntry[];
		};
		const tracks = (data.entries ?? []).flatMap((entry) => {
			const url = entry.url || entry.webpage_url;
			return entry.title && url ? [{ title: entry.title, url }] : [];
		});
		if (tracks.length === 0) {
			throw new Error(`No tracks found on Bandcamp album: ${albumUrl}`);
		}
		return pickAlbumTrack(tracks, options);
	}
}
