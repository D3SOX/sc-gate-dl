import { mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { filenameFromContentDisposition } from './contentDisposition';
import { normalizeDirectDownloadParsedUrl } from './directLinkRules';
import { reserveDownloadFilename } from './downloadRename';
import {
	downloadProgressReporter,
	MAX_DOWNLOAD_BYTES,
	saveDownloadStream,
	withContentTypeExtension,
	withHeaderTimeout,
} from './downloadStream';
import { sanitizeFilenamePart } from './outputFormat';
import { safeFetch, safeFetchFollowing, withoutQuery } from './safeOutboundUrl';
import type { ProgressCallback } from './types';
import { CHROME_USER_AGENT, safeDecodeURIComponent } from './utils';

/** Normalize share links so fetch gets the file bytes (e.g. Dropbox dl=0 → dl=1). */
export function normalizeDirectDownloadUrl(url: string): string {
	return normalizeDirectDownloadParsedUrl(new URL(url.trim()));
}

function safeDownloadFilename(raw: string | null): string | null {
	if (!raw) return null;
	const base = basename(raw);
	const cleaned = sanitizeFilenamePart(base);
	return cleaned || null;
}

export interface DirectDownloadOptions {
	cookie?: string;
	referer?: string;
	/** Origin permitted to receive `cookie` and `referer`; defaults to the initial URL's origin. */
	origin?: string;
	/** How long the server may take to answer, e.g. to build an archive. */
	headerTimeoutMs?: number;
}

export function directRequestHeaders(
	currentUrl: string,
	allowedOrigin: string,
	options?: Pick<DirectDownloadOptions, 'cookie' | 'referer'>,
): Record<string, string> {
	const headers: Record<string, string> = {
		'user-agent': CHROME_USER_AGENT,
		accept: '*/*',
	};
	if (new URL(currentUrl).origin === allowedOrigin) {
		if (options?.cookie) headers.cookie = options.cookie;
		if (options?.referer) headers.referer = options.referer;
	}
	return headers;
}

export class DirectDownloader {
	private progressCallback: ProgressCallback | null = null;
	private abortController = new AbortController();

	setProgressCallback(callback: ProgressCallback): void {
		this.progressCallback = callback;
	}

	async downloadAudio(
		url: string,
		options?: DirectDownloadOptions,
	): Promise<string> {
		const downloadUrl = normalizeDirectDownloadUrl(url);
		const allowedOrigin = options?.origin ?? new URL(downloadUrl).origin;
		console.log(`Downloading direct file: ${withoutQuery(downloadUrl)}`);
		this.progressCallback?.('downloading', 'Downloading direct file...', 0);

		await mkdir('./downloads', { recursive: true });

		const { response, url: finalUrl } = await safeFetchFollowing(
			downloadUrl,
			(hopUrl) =>
				withHeaderTimeout(
					this.abortController.signal,
					options?.headerTimeoutMs ?? 60_000,
					(signal) =>
						safeFetch(hopUrl, {
							signal,
							headers: directRequestHeaders(hopUrl, allowedOrigin, options),
						}),
				),
		);
		const refuse = async (reason: string) => {
			await response.body?.cancel().catch(() => {});
			throw new Error(reason);
		};
		if (!response.ok) {
			await refuse(
				`Direct download failed: HTTP ${response.status} for ${withoutQuery(finalUrl)}`,
			);
		}

		const contentType = response.headers.get('content-type') ?? '';
		if (/text\/html/i.test(contentType)) {
			await refuse(
				'Direct download returned HTML instead of a file — check that the link is a direct download (e.g. Dropbox with dl=1).',
			);
		}

		const contentLength = Number(response.headers.get('content-length')) || 0;
		if (contentLength > MAX_DOWNLOAD_BYTES) {
			await refuse(
				`Direct download too large (${contentLength} bytes; max ${MAX_DOWNLOAD_BYTES})`,
			);
		}

		const fromHeader = safeDownloadFilename(
			filenameFromContentDisposition(
				response.headers.get('content-disposition') ??
					// Signed storage links carry the header they ask for.
					new URL(finalUrl).searchParams.get('response-content-disposition'),
			),
		);
		const urlName = safeDownloadFilename(
			safeDecodeURIComponent(basename(new URL(finalUrl).pathname)),
		);
		const filename = withContentTypeExtension(
			fromHeader ||
				(urlName && urlName !== '/'
					? urlName
					: `direct-download-${Date.now()}`),
			contentType,
		);

		if (!response.body) {
			throw new Error(
				`Direct download returned an empty body for ${withoutQuery(finalUrl)}`,
			);
		}

		const reservedFilename = await reserveDownloadFilename(
			'./downloads',
			filename,
		);
		await saveDownloadStream(
			response.body,
			join('./downloads', reservedFilename),
			{
				totalBytes: contentLength,
				signal: this.abortController.signal,
				onProgress: downloadProgressReporter(this.progressCallback),
			},
		);
		this.progressCallback?.('downloading', 'Download complete', 100);
		console.log(`Saved ${reservedFilename}`);
		return reservedFilename;
	}

	async close(): Promise<void> {
		this.abortController.abort();
	}
}
