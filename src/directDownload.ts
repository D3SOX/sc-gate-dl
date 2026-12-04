import { mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { filenameFromContentDisposition } from './contentDisposition';
import {
	normalizeDirectDownloadParsedUrl,
	urlLooksLikeDirectDownload,
} from './directLinkRules';
import { reserveDownloadFilename } from './downloadRename';
import {
	downloadProgressReporter,
	MAX_DOWNLOAD_BYTES,
	saveDownloadStream,
	withContentTypeExtension,
	withHeaderTimeout,
} from './downloadStream';
import { safeFetch } from './safeOutboundUrl';
import type { ProgressCallback } from './types';
import {
	safeDecodeURIComponent,
	sanitizeFilenamePart,
	trimExtractedUrl,
} from './utils';

const USER_AGENT =
	'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const FETCH_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 10;

/**
 * True for http(s) URLs that look like a direct file download (Dropbox, Drive,
 * or a path with a common audio/archive extension) — not HTML gate pages.
 */
export function isDirectDownloadUrl(value: string): boolean {
	try {
		return urlLooksLikeDirectDownload(new URL(trimExtractedUrl(value.trim())));
	} catch {
		return false;
	}
}

/** Normalize share links so fetch gets the file bytes (e.g. Dropbox dl=0 → dl=1). */
export function normalizeDirectDownloadUrl(url: string): string {
	const trimmed = trimExtractedUrl(url.trim());
	try {
		return normalizeDirectDownloadParsedUrl(new URL(trimmed));
	} catch {
		return trimmed;
	}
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
}

export function directRequestHeaders(
	currentUrl: string,
	allowedOrigin: string,
	options?: Pick<DirectDownloadOptions, 'cookie' | 'referer'>,
): Record<string, string> {
	const headers: Record<string, string> = {
		'user-agent': USER_AGENT,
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
		console.log(`Downloading direct file: ${downloadUrl}`);
		this.progressCallback?.('downloading', 'Downloading direct file...', 0, {
			browserless: true,
		});

		await mkdir('./downloads', { recursive: true });

		let current = downloadUrl;
		let response: Response | null = null;
		let finalUrl = current;

		for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
			const headers = directRequestHeaders(current, allowedOrigin, options);
			const result = await withHeaderTimeout(
				this.abortController.signal,
				FETCH_TIMEOUT_MS,
				(signal) =>
					safeFetch(current, {
						signal,
						headers,
					}),
			);
			finalUrl = result.url;
			response = result.response;

			if (response.status >= 300 && response.status < 400) {
				const location = response.headers.get('location');
				await response.body?.cancel().catch(() => {});
				if (!location) {
					throw new Error(
						`Direct download redirect missing Location from ${current}`,
					);
				}
				current = new URL(location, current).toString();
				continue;
			}
			break;
		}

		if (!response) {
			throw new Error(`Direct download failed for ${downloadUrl}`);
		}
		if (response.status >= 300 && response.status < 400) {
			throw new Error(
				`Direct download exceeded ${MAX_REDIRECTS} redirects for ${downloadUrl}`,
			);
		}
		if (!response.ok) {
			throw new Error(
				`Direct download failed: HTTP ${response.status} for ${finalUrl}`,
			);
		}

		const contentType = response.headers.get('content-type') ?? '';
		if (/text\/html/i.test(contentType)) {
			await response.body?.cancel().catch(() => {});
			throw new Error(
				'Direct download returned HTML instead of a file — check that the link is a direct download (e.g. Dropbox with dl=1).',
			);
		}

		const contentLengthHeader = response.headers.get('content-length');
		const contentLength = Number(contentLengthHeader) || 0;
		if (contentLengthHeader) {
			if (
				Number.isFinite(contentLength) &&
				contentLength > MAX_DOWNLOAD_BYTES
			) {
				await response.body?.cancel().catch(() => {});
				throw new Error(
					`Direct download too large (${contentLength} bytes; max ${MAX_DOWNLOAD_BYTES})`,
				);
			}
		}

		const fromHeader = safeDownloadFilename(
			filenameFromContentDisposition(
				response.headers.get('content-disposition'),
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
			throw new Error(`Direct download returned an empty body for ${finalUrl}`);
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
				onProgress: downloadProgressReporter(this.progressCallback, {
					browserless: true,
				}),
			},
		);
		this.progressCallback?.('downloading', 'Download complete', 100, {
			browserless: true,
		});
		console.log(`Saved ${reservedFilename}`);
		return reservedFilename;
	}

	async close(): Promise<void> {
		this.abortController.abort();
	}
}
