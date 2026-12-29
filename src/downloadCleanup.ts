import { readdir, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

/** Only allow plain downloads/ basenames (no path separators / traversal). */
export function safeDownloadBasename(name: string): string | null {
	const base = basename(name);
	if (!base || base !== name || base === '.' || base === '..') return null;
	return base;
}

/**
 * Drop files left behind when a job is cancelled mid-download: its known
 * outputs, and with `sweepIncomplete` every unfinished download of the browser
 * (`.crdownload`) or saveDownloadStream (`.part`). Sweeping is safe while
 * downloads are serialized. Returns the names it removed.
 */
export async function cleanupCancelledDownloadArtifacts({
	downloadsDir = './downloads',
	filenames = [],
	sweepIncomplete = true,
}: {
	downloadsDir?: string;
	filenames?: Array<string | null | undefined>;
	sweepIncomplete?: boolean;
}): Promise<string[]> {
	const names = new Set(
		filenames.filter((name) => name && safeDownloadBasename(name)) as string[],
	);
	if (sweepIncomplete) {
		for (const name of await readdir(downloadsDir).catch(() => [])) {
			if (/\.(?:crdownload|part)$/.test(name)) names.add(name);
		}
	}

	const removed: string[] = [];
	for (const name of names) {
		try {
			await rm(join(downloadsDir, name));
			removed.push(name);
		} catch {
			// Already gone, or still open on Windows.
		}
	}
	return removed;
}

// The full UUID keeps hidden files of the user's own out of it.
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const TEMPORARY_NAME_RE = new RegExp(
	`^\\.(?:(?:converting|artwork|existing-cover|yt-dlp|browser)-${UUID}|${UUID}(?=.*\\.partial$))`,
);
const STALE_MS = 24 * 60 * 60_000;

/**
 * Remove the hidden temporary files a killed run left in downloads/ or the
 * music folder. Only once they are a day old, as the CLI may be running too.
 */
export async function removeStaleTemporaryFiles(dir: string): Promise<void> {
	for (const name of await readdir(dir).catch(() => [])) {
		if (!TEMPORARY_NAME_RE.test(name)) continue;
		const path = join(dir, name);
		try {
			if (Date.now() - (await stat(path)).mtimeMs > STALE_MS) {
				await rm(path, { recursive: true });
			}
		} catch (error) {
			console.warn(`Could not remove the old temporary file ${path}:`, error);
		}
	}
}
