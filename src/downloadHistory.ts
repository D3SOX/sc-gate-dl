import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { HistoryEntry, SearchResult } from './types';
import { writePrivateFile } from './utils';

/** Newest entries kept; older ones are dropped, and no longer marked in searches. */
const HISTORY_LIMIT = 2000;

export function historyPathFromEnv(): string {
	return (
		process.env.SC_GATE_DL_HISTORY_FILE?.trim() ||
		join('data', 'download-history.json')
	);
}

function isHistoryEntry(value: unknown): value is HistoryEntry {
	const entry = value as Partial<HistoryEntry> | null;
	return (
		typeof entry?.id === 'string' &&
		typeof entry.soundcloudUrl === 'string' &&
		typeof entry.finishedAt === 'string' &&
		['ready', 'error', 'cancelled'].includes(entry.status ?? '')
	);
}

/** The part of a track link that stays the same however it was pasted. */
function trackPath(url: string): string {
	return URL.parse(url)?.pathname.toLowerCase().replace(/\/+$/, '') ?? url;
}

/**
 * Finished downloads, newest first, kept in a JSON file. Every read and
 * write goes through one promise chain, so two jobs finishing at once never
 * lose an entry.
 */
export class DownloadHistory {
	private entries: HistoryEntry[] | null = null;
	private chain: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly path = historyPathFromEnv(),
		private readonly limit = HISTORY_LIMIT,
	) {}

	private async load(): Promise<HistoryEntry[]> {
		if (this.entries) return this.entries;
		try {
			const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'));
			this.entries = Array.isArray(parsed) ? parsed.filter(isHistoryEntry) : [];
		} catch (error) {
			// Anything but a missing file is left alone, so a save cannot replace
			// a history that was only unreadable for now.
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			this.entries = [];
		}
		return this.entries;
	}

	private async save(entries: HistoryEntry[]): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true });
		await writePrivateFile(
			this.path,
			`${JSON.stringify(entries, null, '\t')}\n`,
		);
		this.entries = entries;
	}

	private run<T>(task: () => Promise<T>): Promise<T> {
		const next = this.chain.then(task, task);
		this.chain = next.catch(() => undefined);
		return next;
	}

	list(): Promise<HistoryEntry[]> {
		return this.run(async () => [...(await this.load())]);
	}

	/** Marks the tracks that were downloaded before. */
	async markDownloaded<T extends SearchResult>(results: T[]): Promise<T[]> {
		// A history that cannot be read must not break a search.
		const entries = await this.list().catch(() => []);
		const downloaded = new Set(
			entries
				.filter((entry) => entry.status === 'ready')
				.map((entry) => trackPath(entry.soundcloudUrl)),
		);
		return results.map((result) =>
			downloaded.has(trackPath(result.url))
				? { ...result, downloaded: true }
				: result,
		);
	}

	add(entry: HistoryEntry): Promise<void> {
		return this.run(async () => {
			const entries = await this.load();
			await this.save(
				[entry, ...entries.filter((e) => e.id !== entry.id)].slice(
					0,
					this.limit,
				),
			);
		});
	}

	/** Removes one entry, or all of them without [id]. */
	remove(id?: string): Promise<void> {
		return this.run(async () => {
			// Clearing all works on a damaged file too.
			const kept = id ? (await this.load()).filter((e) => e.id !== id) : [];
			await this.save(kept);
		});
	}
}
