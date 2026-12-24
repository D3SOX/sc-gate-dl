import { afterEach, describe, expect, test } from 'bun:test';
import { isListedInQueue, parseBatchRequest, toQueueItem } from './batch';
import { jobStore } from './jobStore';
import type { BrowserMode, Job } from './types';

const modes: BrowserMode[] = ['headless', 'headed'];
const playlistUrl = 'https://soundcloud.com/artist/sets/name';

describe('parseBatchRequest', () => {
	test('takes the whole playlist into the library when there is one', () => {
		const defaults = {
			playlistUrl,
			trackIds: null,
			outputFormat: 'mp3-320',
			browserMode: undefined,
			streamFallback: false,
		};
		expect(parseBatchRequest({ playlistUrl }, modes, true)).toEqual({
			...defaults,
			destination: 'library',
		} as never);
		expect(parseBatchRequest({ playlistUrl }, modes, false)).toEqual({
			...defaults,
			destination: 'client',
		} as never);
	});

	test('reads every field', () => {
		expect(
			parseBatchRequest(
				{
					playlistUrl,
					trackIds: [1, 2, 2],
					outputFormat: 'flac',
					browserMode: 'headed',
					destination: 'client',
					fallback: 'ytdlp',
				},
				modes,
				true,
			),
		).toEqual({
			playlistUrl,
			trackIds: new Set([1, 2]),
			outputFormat: 'flac',
			browserMode: 'headed',
			destination: 'client',
			streamFallback: true,
		});
	});

	test.each([
		[{}, 'playlistUrl is required'],
		[{ playlistUrl, trackIds: [] }, 'trackIds must'],
		[{ playlistUrl, trackIds: ['1'] }, 'trackIds must'],
		[{ playlistUrl, outputFormat: 'wav' }, 'outputFormat must'],
		[{ playlistUrl, destination: 'disk' }, 'destination must'],
		[{ playlistUrl, destination: 'library' }, 'SC_GATE_DL_LIBRARY_DIR'],
		[{ playlistUrl, fallback: 'ask' }, 'fallback must'],
		[{ playlistUrl, browserMode: 'xvfb' }, 'Xvfb'],
	])('refuses %p', (body, message) => {
		expect(parseBatchRequest(body, modes, false)).toContain(message);
	});
});

describe('the queue list', () => {
	const created: Job[] = [];
	const create = (updates: Partial<Job>) => {
		const job = jobStore.create('https://soundcloud.com/a/b', 'mp3-320');
		created.push(job);
		jobStore.update(job.id, {
			track: {
				title: 'Track [FREE DL]',
				artworkUrl: null,
				user: { username: 'a', avatarUrl: 'https://example.com/a.jpg' },
			},
			defaultMetadata: { title: 'Track', artist: 'A' },
			...updates,
		});
		return job;
	};
	afterEach(() => {
		for (const job of created.splice(0)) jobStore.delete(job.id);
	});

	test('keeps finished batch jobs, and other jobs only while they run', () => {
		const single = create({});
		const batch = create({ batch: true });
		for (const [stage, listed] of [
			['queued', true],
			['downloading', true],
			['waiting_gate', false],
			['waiting_metadata', false],
			['ready', false],
			['error', false],
		] as const) {
			jobStore.updateProgress(single.id, stage, '', 0);
			jobStore.updateProgress(batch.id, stage, '', 0);
			expect([stage, isListedInQueue(single)]).toEqual([stage, listed]);
			expect(isListedInQueue(batch)).toBeTrue();
		}
	});

	test('offers a file only once it is finished and not in the library', () => {
		const job = create({ batch: true, downloadFilename: 'raw.wav' });
		jobStore.updateProgress(job.id, 'processing_audio', '', 90);
		expect(toQueueItem(job, false)).toMatchObject({
			title: 'Track',
			filename: null,
			downloadable: false,
		});
		jobStore.updateProgress(job.id, 'ready', '', 100);
		expect(toQueueItem(job, false)).toMatchObject({
			filename: 'raw.wav',
			downloadable: true,
		});
		jobStore.update(job.id, {
			downloadFilename: null,
			libraryFilename: 'A - Track.mp3',
		});
		expect(toQueueItem(job, false)).toMatchObject({
			filename: 'A - Track.mp3',
			downloadable: false,
		});
	});
});
