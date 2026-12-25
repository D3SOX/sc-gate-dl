import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateFollows } from './gateFollows';
import { jobStore } from './jobStore';
import { QueueFile, type RestoredQueue } from './queueFile';
import type { Job, JobStage } from './types';

let dir: string;
let path: string;
let jobs: Job[];

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'sc-gate-queue-'));
	path = join(dir, 'data', 'queue.json');
	jobs = [];
});

afterEach(async () => {
	for (const job of jobs) jobStore.delete(job.id);
	await rm(dir, { recursive: true, force: true });
});

function job(name: string, stage: JobStage, updates: Partial<Job> = {}): Job {
	const created = jobStore.create(
		`https://soundcloud.com/a/${name}`,
		'mp3-320',
		'client',
	);
	Object.assign(created, {
		batch: true,
		track: { title: name, artworkUrl: null, user: { username: 'a' } },
		progress: { stage, message: stage, percent: 40 },
		...updates,
	});
	jobs.push(created);
	return created;
}

function restart(
	stopped: boolean,
	follows = new Map<string, GateFollows>(),
): RestoredQueue {
	new QueueFile(
		() => jobs,
		(id) => follows.get(id),
		path,
	).close({ stopped });
	return new QueueFile(
		() => [],
		() => undefined,
		path,
	).load();
}

const queued = (queuePosition: number) => ({
	progress: {
		stage: 'queued' as const,
		message: 'Waiting',
		percent: 0,
		queuePosition,
	},
});

describe('QueueFile', () => {
	test('continues the running download, then the waiting ones in their order', () => {
		const second = job('second', 'queued', queued(2));
		const running = job('running', 'downloading', {
			openGate: { accountId: '1' },
			downloadFilename: 'half.wav',
			artworkBuffer: new ArrayBuffer(8),
		});
		const first = job('first', 'queued', queued(1));

		const restored = restart(true);

		expect(restored.unfinished).toEqual([running.id, first.id, second.id]);
		expect(restored.interrupted).toBe(true);
		expect(restored.leftovers).toEqual(['half.wav']);
		const again = restored.jobs.find(({ id }) => id === running.id);
		expect(again).toMatchObject({
			downloadFilename: null,
			crashes: 0,
			batch: true,
		});
		expect(again).not.toHaveProperty('artworkBuffer');
		// Undoing it needs the account, and must not claim to know whom the
		// interrupted gate followed.
		expect(restored.follows.get(running.id)).toEqual({
			accountId: '1',
			followed: null,
		});
	});

	test('keeps ended jobs with their file and follows', () => {
		const ready = job('ready', 'ready', { outputFilename: 'a - ready.mp3' });
		const noGate = job('no-gate', 'waiting_gate');
		const cancelling = job('cancelling', 'cancelling', { cancelled: true });

		const restored = restart(
			true,
			new Map([[ready.id, { accountId: '1', followed: new Set([7]) }]]),
		);

		expect(restored.unfinished).toEqual([]);
		expect(
			restored.jobs.map(({ id, progress }) => [id, progress?.stage]),
		).toEqual([
			[ready.id, 'ready'],
			[noGate.id, 'waiting_gate'],
			[cancelling.id, 'cancelled'],
		]);
		expect(restored.jobs[0]).toMatchObject({ outputFilename: 'a - ready.mp3' });
		expect(restored.follows.get(ready.id)).toEqual({
			accountId: '1',
			followed: new Set([7]),
		});
	});

	test('sets a download aside that was running for two crashes', () => {
		const running = job('running', 'handling_gates');
		const waiting = job('waiting', 'queued', queued(1));

		const once = restart(false);
		expect(once.unfinished).toEqual([running.id, waiting.id]);

		running.crashes = once.jobs[0]?.crashes ?? 0;
		const twice = restart(false);
		expect(twice.unfinished).toEqual([waiting.id]);
		expect(twice.jobs[0]?.progress?.stage).toBe('error');
	});

	test('keeps the follows of a gate that finished before the interruption', () => {
		const running = job('running', 'processing_audio');
		const recorded = { accountId: '1', followed: new Set([7]) };
		const restored = restart(false, new Map([[running.id, recorded]]));
		expect(restored.unfinished).toEqual([running.id]);
		expect(restored.follows.get(running.id)).toEqual(recorded);
	});

	test.each([
		'{"stopped":true,"jobs":[null]}',
		'{"stopped":true,"jobs":[{"createdAt":"soon","progress":{"stage":"ready"}}]}',
	])('starts empty when the file is broken: %s', async (text) => {
		await Bun.write(path, text);
		const file = new QueueFile(
			() => [],
			() => undefined,
			path,
		);
		expect(file.load()).toMatchObject({ jobs: [], unfinished: [] });
	});

	test('leaves jobs to their page that need it', () => {
		job('page', 'downloading', { destination: null });
		expect(restart(true).jobs).toEqual([]);
	});

	test('ignores what happens after the server was told to stop', async () => {
		const running = job('running', 'downloading');
		const file = new QueueFile(
			() => jobs,
			() => undefined,
			path,
		);
		file.close({ stopped: true });
		const saved = await readFile(path, 'utf8');
		jobStore.setError(running.id, 'Target closed');
		file.saveSoon();
		file.close({ stopped: false });
		expect(await readFile(path, 'utf8')).toBe(saved);
	});
});
