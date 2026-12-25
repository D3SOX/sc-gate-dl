/// <reference types="bun" />

import { describe, expect, test } from 'bun:test';
import type { JobStage, QueueItem } from '../../../src/types';
import { queueStatus, queueSummary, sortQueue } from './queue';

const item = (
	id: string,
	stage: JobStage,
	overrides: Partial<QueueItem> = {},
	queuePosition?: number,
): QueueItem => ({
	id,
	soundcloudUrl: `https://soundcloud.com/a/${id}`,
	title: id,
	artist: 'a',
	artworkUrl: null,
	batch: true,
	destination: 'library',
	progress: { stage, message: 'Working', percent: 40, queuePosition },
	filename: null,
	downloadable: false,
	usedAccount: false,
	...overrides,
});

describe('sortQueue', () => {
	test('shows what runs, then what needs the user, then what waits in order', () => {
		const items = [
			item('done', 'ready'),
			item('second', 'queued', {}, 2),
			item('failed', 'error'),
			item('first', 'queued', {}, 1),
			item('running', 'handling_gates'),
			item('no-gate', 'waiting_gate'),
		];
		expect(sortQueue(items).map(({ id }) => id)).toEqual([
			'running',
			'failed',
			'no-gate',
			'first',
			'second',
			'done',
		]);
		expect(queueSummary(items)).toBe('1 of 6 done, 2 need you');
	});
});

describe('queueStatus', () => {
	test('says where a finished file is', () => {
		expect(queueStatus(item('a', 'ready', { filename: 'a.mp3' }))).toBe(
			"Saved to the server's music folder",
		);
		expect(
			queueStatus(
				item('a', 'ready', { filename: 'a.mp3', destination: 'client' }),
			),
		).toBe('Ready to download');
		// Deleted after its transfer.
		expect(queueStatus(item('a', 'ready', { destination: 'client' }))).toBe(
			'Downloaded',
		);
	});
});
