import { mkdir, rename, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { Presets, SingleBar } from 'cli-progress';
import type { Page } from 'puppeteer-core';
import { AUDIO_OR_ARCHIVE_EXT_RE } from './directLinkRules';
import { renameToFreeDownloadName } from './downloadRename';
import type { JobProgress, ProgressCallback } from './types';

/** Cap for streamed downloads (audio files and zip packages). */
export const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;

const EXTENSION_BY_CONTENT_TYPE: Record<string, string> = {
	'audio/mpeg': '.mp3',
	'audio/mp3': '.mp3',
	'audio/wav': '.wav',
	'audio/wave': '.wav',
	'audio/x-wav': '.wav',
	'audio/vnd.wave': '.wav',
	'audio/flac': '.flac',
	'audio/x-flac': '.flac',
	'audio/aiff': '.aiff',
	'audio/x-aiff': '.aiff',
	'audio/mp4': '.m4a',
	'audio/x-m4a': '.m4a',
	'audio/aac': '.aac',
	'audio/ogg': '.ogg',
	'audio/opus': '.opus',
	'application/zip': '.zip',
	'application/x-zip-compressed': '.zip',
};

/**
 * Add the extension the Content-Type names when the filename has no known
 * audio or archive extension (`Track.Remix` has none). Without a recognizable
 * type the name stays as it is instead of guessing a format.
 */
export function withContentTypeExtension(
	filename: string,
	contentType: string | null,
): string {
	if (AUDIO_OR_ARCHIVE_EXT_RE.test(filename)) return filename;
	const type = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
	return `${filename}${EXTENSION_BY_CONTENT_TYPE[type] ?? ''}`;
}

export interface DownloadBar {
	update(receivedBytes: number): void;
	/** Pass false when the download failed or was cancelled. Only the first call counts. */
	stop(completed?: boolean): void;
}

const mb = (bytes: number) => Number((bytes / 1024 / 1024).toFixed(2));

let quietProgress = false;

/** --quiet: download bars draw nothing from now on. */
export function silenceProgressBars(): void {
	quietProgress = true;
}

/**
 * Where download bars draw. cli-progress draws only on a TTY, so a quiet run
 * gets a stream that says it is none.
 */
function progressBarStream(): NodeJS.WritableStream {
	return quietProgress
		? ({ isTTY: false, write: () => true } as unknown as NodeJS.WritableStream)
		: process.stderr;
}

/**
 * Terminal progress for a streamed download. Without a known size (no
 * Content-Length) a bar cannot show a percentage, so it prints a throttled MB
 * line instead; either way a long download no longer looks like a hang.
 */
export function createDownloadBar(
	totalBytes: number,
	write: (line: string) => void = (line) => console.log(line),
	now: () => number = Date.now,
): DownloadBar {
	let stopped = false;
	let received = 0;
	let lastLine = 0;
	const bar =
		totalBytes > 0
			? new SingleBar(
					{
						format:
							'Downloading {bar} {percentage}% | {current_mb}/{total_mb} MB | ETA: {eta_formatted}',
						hideCursor: true,
						stream: progressBarStream(),
					},
					{
						barCompleteChar: '█',
						barIncompleteChar: '░',
						format: Presets.shades_classic.format,
					},
				)
			: null;
	bar?.start(totalBytes, 0, { current_mb: 0, total_mb: mb(totalBytes) });

	return {
		update: (bytes) => {
			if (stopped) return;
			received = bytes;
			if (bar) {
				bar.update(bytes, { current_mb: mb(bytes), total_mb: mb(totalBytes) });
				return;
			}
			if (now() - lastLine < 5_000) return;
			lastLine = now();
			write(`Downloading... ${mb(received)} MB`);
		},
		stop: (completed = true) => {
			if (stopped) return;
			stopped = true;
			bar?.stop();
			if (!completed) write(`Download stopped at ${mb(received)} MB`);
			else if (!bar) write(`Downloaded ${mb(received)} MB`);
		},
	};
}

/** Report streamed bytes as Web UI `downloading` progress. */
export function downloadProgressReporter(
	callback: ProgressCallback | null | undefined,
	extra?: Partial<JobProgress>,
): (receivedBytes: number, totalBytes: number) => void {
	return (receivedBytes, totalBytes) => {
		const received = (receivedBytes / 1024 / 1024).toFixed(1);
		callback?.(
			'downloading',
			totalBytes > 0
				? `Downloading... ${received} / ${(totalBytes / 1024 / 1024).toFixed(1)} MB`
				: `Downloading... ${received} MB`,
			totalBytes > 0 ? Math.min(100, (receivedBytes / totalBytes) * 100) : 0,
			{
				...extra,
				downloadBytes: receivedBytes,
				...(totalBytes > 0 && { totalBytes }),
			},
		);
	};
}

/**
 * Run a download request whose timeout only covers the response headers. A
 * large file may take longer than that to stream; `saveDownloadStream` stops a
 * body that stalls instead.
 */
export async function withHeaderTimeout<T>(
	cancel: AbortSignal,
	timeoutMs: number,
	request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const timer = new AbortController();
	const id = setTimeout(
		() =>
			timer.abort(new Error(`No response within ${timeoutMs / 1000} seconds`)),
		timeoutMs,
	);
	try {
		return await request(AbortSignal.any([cancel, timer.signal]));
	} finally {
		clearTimeout(id);
	}
}

/**
 * Stream a download body to `destPath` through a `.part` file that is renamed
 * into place only once the whole body arrived. On failure or cancel the partial
 * file and the reserved `destPath` are removed.
 */
export async function saveDownloadStream(
	body: ReadableStream<Uint8Array>,
	destPath: string,
	options: {
		/** From Content-Length; 0 when unknown. */
		totalBytes: number;
		signal?: AbortSignal;
		maxBytes?: number;
		/** Fails when no bytes arrive for this long. */
		idleTimeoutMs?: number;
		/** Called at most every 250 ms while bytes arrive. */
		onProgress?: (receivedBytes: number, totalBytes: number) => void;
	},
): Promise<number> {
	const {
		totalBytes,
		signal,
		maxBytes = MAX_DOWNLOAD_BYTES,
		idleTimeoutMs = 60_000,
		onProgress,
	} = options;
	const tempPath = `${destPath}.${crypto.randomUUID()}.part`;
	const writer = Bun.file(tempPath).writer();
	const reader = body.getReader();
	const bar = createDownloadBar(totalBytes);
	let received = 0;
	let lastProgress = 0;
	let completed = false;
	try {
		while (true) {
			if (signal?.aborted) throw new Error('Download cancelled');
			let idle: ReturnType<typeof setTimeout> | undefined;
			const { done, value } = await Promise.race([
				reader.read(),
				new Promise<never>((_, reject) => {
					idle = setTimeout(
						() =>
							reject(
								new Error(
									`Download stalled: no data for ${idleTimeoutMs / 1000} seconds`,
								),
							),
						idleTimeoutMs,
					);
				}),
			]).finally(() => clearTimeout(idle));
			if (done) break;
			received += value.byteLength;
			if (received > maxBytes) {
				throw new Error(
					`Download too large (${received} bytes; max ${maxBytes})`,
				);
			}
			writer.write(value);
			bar.update(received);
			const now = Date.now();
			if (onProgress && now - lastProgress >= 250) {
				lastProgress = now;
				onProgress(received, totalBytes);
			}
		}
		await writer.end();
		if (signal?.aborted) throw new Error('Download cancelled');
		await rename(tempPath, destPath);
		completed = true;
	} finally {
		bar.stop(completed);
		if (!completed) {
			await reader.cancel().catch(() => {});
			try {
				await writer.end();
			} catch {
				// Writer may already be closed.
			}
			await rm(tempPath, { force: true }).catch(() => {});
			await rm(destPath, { force: true }).catch(() => {});
		}
	}
	return received;
}

/**
 * Saves the file that `click` makes the page download and returns its name in
 * `./downloads`. Aborting `signal` ends the wait with the signal's reason.
 */
export async function captureBrowserDownload(
	page: Page,
	{
		label,
		click,
		signal,
		onProgress,
		startTimeoutMs = 60_000,
		idleTimeoutMs = 60_000,
	}: {
		/** The gate's name, for errors. */
		label: string;
		click: () => Promise<unknown>;
		signal: AbortSignal;
		onProgress: ProgressCallback | null;
		startTimeoutMs?: number;
		/** Fails when no bytes arrive for this long. */
		idleTimeoutMs?: number;
	},
): Promise<string> {
	const client = await page.createCDPSession();
	// Only this download writes here, so nothing is overwritten and a partial
	// file goes with the folder.
	const folder = resolve('./downloads', `.browser-${crypto.randomUUID()}`);
	await mkdir(folder, { recursive: true });

	const finished = Promise.withResolvers<{ guid: string; name: string }>();
	// It can reject before it is awaited; the await still throws.
	finished.promise.catch(() => {});
	const onAbort = () => finished.reject(signal.reason);
	signal.addEventListener('abort', onAbort);
	let limit: ReturnType<typeof setTimeout> | undefined;
	const failAfter = (ms: number, reason: string) => {
		clearTimeout(limit);
		limit = setTimeout(
			() => finished.reject(new Error(`${label} download ${reason}`)),
			ms,
		);
	};
	const retry = setTimeout(() => {
		console.log('Download not started after 10 seconds, clicking again...');
		click().catch(() => {});
	}, 10_000);

	const report = downloadProgressReporter(onProgress);
	let download = null as { guid: string; name: string } | null;
	let bar = null as DownloadBar | null;
	let received = 0;
	let completed = false;
	client.on('Browser.downloadWillBegin', ({ guid, suggestedFilename }) => {
		// A second click can start the file again.
		if (download) return;
		clearTimeout(retry);
		download = { guid, name: basename(suggestedFilename) };
		console.log('Download started:', download.name);
		onProgress?.('downloading', `Downloading ${download.name}...`, 0);
		failAfter(idleTimeoutMs, 'stalled');
	});
	client.on('Browser.downloadProgress', (event) => {
		if (!download || event.guid !== download.guid) return;
		if (event.state === 'completed') {
			finished.resolve(download);
		} else if (event.state === 'canceled') {
			finished.reject(new Error(`${label} download was canceled`));
		} else if (event.receivedBytes > received) {
			received = event.receivedBytes;
			failAfter(idleTimeoutMs, 'stalled');
			bar ??= createDownloadBar(event.totalBytes);
			bar.update(received);
			report(received, event.totalBytes);
		}
	});
	try {
		signal.throwIfAborted();
		await client.send('Browser.setDownloadBehavior', {
			behavior: 'allowAndName',
			downloadPath: folder,
			eventsEnabled: true,
		});
		failAfter(startTimeoutMs, 'did not start');
		const [{ guid, name }] = await Promise.all([finished.promise, click()]);
		const filename = await renameToFreeDownloadName(
			'./downloads',
			join(basename(folder), guid),
			name,
		);
		if (signal.aborted) {
			await rm(join('./downloads', filename), { force: true });
			throw signal.reason;
		}
		completed = true;
		console.log(`Saved ${filename}`);
		onProgress?.('downloading', 'Download complete', 100);
		return filename;
	} finally {
		signal.removeEventListener('abort', onAbort);
		clearTimeout(limit);
		clearTimeout(retry);
		bar?.stop(completed);
		await client.detach().catch(() => {});
		await rm(folder, { recursive: true, force: true }).catch(() => {});
	}
}
