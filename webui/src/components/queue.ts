import type { QueueItem } from '../../../src/types';

/** `attention` jobs ended without a file and wait for the user. */
export type QueueGroup = 'running' | 'attention' | 'waiting' | 'done';

const GROUP_ORDER: QueueGroup[] = ['running', 'attention', 'waiting', 'done'];

export function queueGroup({ progress }: QueueItem): QueueGroup {
	switch (progress.stage) {
		case 'queued':
			return 'waiting';
		case 'error':
		case 'waiting_gate':
			return 'attention';
		case 'ready':
		case 'cancelled':
			return 'done';
		default:
			return 'running';
	}
}

/** What runs first, then what needs the user, what comes next, and what is done. */
export function sortQueue(items: QueueItem[]): QueueItem[] {
	return items.toSorted((a, b) => {
		const group = queueGroup(a);
		const byGroup =
			GROUP_ORDER.indexOf(group) - GROUP_ORDER.indexOf(queueGroup(b));
		if (byGroup !== 0 || group !== 'waiting') return byGroup;
		return (a.progress.queuePosition ?? 0) - (b.progress.queuePosition ?? 0);
	});
}

export function countGroups(items: QueueItem[]): Record<QueueGroup, number> {
	const counts = { running: 0, attention: 0, waiting: 0, done: 0 };
	for (const item of items) counts[queueGroup(item)]++;
	return counts;
}

/** "3 of 12 done, 2 need you" */
export function queueSummary(items: QueueItem[]): string {
	const { attention, done } = countGroups(items);
	return [
		`${done} of ${items.length} done`,
		attention > 0 ? `${attention} need${attention === 1 ? 's' : ''} you` : null,
	]
		.filter(Boolean)
		.join(', ');
}

/** The line under a job's title. */
export function queueStatus({
	progress,
	destination,
	filename,
}: QueueItem): string {
	switch (progress.stage) {
		case 'queued':
			return 'Waiting';
		case 'waiting_gate':
			return 'No gate link found';
		case 'cancelled':
			return 'Cancelled';
		case 'ready':
			if (!filename) return 'Downloaded';
			return destination === 'library'
				? "Saved to the server's music folder"
				: 'Ready to download';
		case 'downloading':
			return `Downloading, ${progress.percent}%`;
		default:
			return progress.message;
	}
}
