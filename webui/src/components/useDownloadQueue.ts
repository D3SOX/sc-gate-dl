import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { QueueItem } from '../../../src/types';
import { API_BASE, errorMessage, readAnswer } from './apiBase';
import { countGroups } from './queue';

const BUSY_POLL_MS = 2_000;
/** Notices batches started in another tab. */
const IDLE_POLL_MS = 30_000;

export type DownloadQueue = ReturnType<typeof useDownloadQueue>;

async function send(path: string, init: RequestInit = { method: 'POST' }) {
	await readAnswer(
		await fetch(`${API_BASE}${path}`, init),
		'The server did not accept this.',
	);
}

/** The server's downloads, without the one this page follows itself. */
export function useDownloadQueue(enabled: boolean, ownJobId: string | null) {
	const [jobs, setJobs] = useState<QueueItem[]>([]);
	const pollRef = useRef<() => Promise<void>>(async () => {});

	useEffect(() => {
		if (!enabled) return;
		let timer: number | undefined;
		let latest = 0;
		const poll = async () => {
			const request = ++latest;
			window.clearTimeout(timer);
			let busy = false;
			try {
				const { jobs } = await readAnswer<{ jobs: QueueItem[] }>(
					await fetch(`${API_BASE}/api/jobs`),
					'',
				);
				if (request !== latest) return;
				setJobs(jobs);
				const { running, waiting } = countGroups(jobs);
				busy = running + waiting > 0;
			} catch {
				// Keep what is shown until the server answers again.
			}
			if (request !== latest || document.hidden) return;
			timer = window.setTimeout(poll, busy ? BUSY_POLL_MS : IDLE_POLL_MS);
		};
		const onVisibilityChange = () => {
			if (!document.hidden) void poll();
		};
		pollRef.current = poll;
		void poll();
		document.addEventListener('visibilitychange', onVisibilityChange);
		return () => {
			latest = -1;
			window.clearTimeout(timer);
			document.removeEventListener('visibilitychange', onVisibilityChange);
		};
	}, [enabled]);

	const refresh = useCallback(() => pollRef.current(), []);

	const run = async (action: () => Promise<void>): Promise<boolean> => {
		try {
			await action();
			return true;
		} catch (error) {
			toast.error('The queue did not change', {
				description: errorMessage(error),
			});
			return false;
		} finally {
			await refresh();
		}
	};

	return {
		items: jobs.filter((job) => job.id !== ownJobId),
		refresh,
		cancel: (id: string) => run(() => send(`/api/job/${id}/cancel`)),
		cancelAll: () => run(() => send('/api/batch/cancel')),
		remove: (id: string) =>
			run(() => send(`/api/batch?id=${id}`, { method: 'DELETE' })),
		clearFinished: () => run(() => send('/api/batch', { method: 'DELETE' })),
		retry: (id: string) => run(() => send(`/api/job/${id}/start`)),
		/** Takes the audio SoundCloud plays, for a track without a gate. */
		takeStream: (item: QueueItem) =>
			run(async () => {
				await send(`/api/job/${item.id}/gate`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ gateUrl: item.soundcloudUrl }),
				});
				await send(`/api/job/${item.id}/start`);
			}),
	};
}
