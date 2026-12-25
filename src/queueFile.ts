import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GateFollows } from './gateFollows';
import { isIdleJob } from './jobStore';
import type { Job } from './types';

const SAVED_FIELDS = [
	'id',
	'soundcloudUrl',
	'gateUrl',
	'browserMode',
	'outputFormat',
	'destination',
	'libraryFilename',
	'reviewTags',
	'batch',
	'streamFallback',
	'cancelled',
	'track',
	'defaultMetadata',
	'progress',
	'downloadFilename',
	'outputFilename',
	'error',
	'crashes',
	'startedByHand',
	'openGate',
] as const satisfies (keyof Job)[];

type SavedJob = Pick<Job, (typeof SAVED_FIELDS)[number]> & {
	createdAt: string;
	/** Left out while the job waits or runs. */
	updatedAt?: string;
	follows?: { accountId: string | null; followed: number[] | null };
};

interface SavedQueue {
	/** Whether the server was stopped, rather than crashed. */
	stopped: boolean;
	jobs: SavedJob[];
}

/** The parts of a job that a restart needs. */
export type RestoredJob = Partial<Job> &
	Pick<Job, 'id' | 'soundcloudUrl' | 'outputFormat' | 'destination'>;

export interface RestoredQueue {
	jobs: RestoredJob[];
	/** Jobs to start again, in this order. */
	unfinished: string[];
	/** Whether a download was running, which leaves partial files. */
	interrupted: boolean;
	/** Files the unfinished jobs left in `./downloads`. */
	leftovers: string[];
	follows: Map<string, GateFollows>;
}

/** A job that was running for this many crashes may well have caused them. */
const MAX_CRASHES = 2;
/** A burst of changes becomes one write. */
const SAVE_DELAY_MS = 500;

/**
 * Jobs that finish without the Web UI, kept in a file so that a restarted
 * server continues them. Writes are synchronous, because the last one happens
 * while the process goes down.
 */
export class QueueFile {
	private timer: ReturnType<typeof setTimeout> | null = null;
	private written = '';
	private closed = false;

	constructor(
		private readonly jobs: () => Job[],
		private readonly followsOf: (id: string) => GateFollows | undefined,
		private readonly path = join('data', 'queue.json'),
	) {}

	saveSoon(): void {
		if (this.closed) return;
		this.timer ??= setTimeout(() => this.saveNow(), SAVE_DELAY_MS);
	}

	saveNow(): void {
		if (!this.closed) this.save(false);
	}

	/**
	 * The last save. What happens to the jobs afterwards, such as failing
	 * because their browser closes, is not theirs to keep.
	 */
	close({ stopped }: { stopped: boolean }): void {
		if (this.closed) return;
		this.save(stopped);
		this.closed = true;
	}

	private save(stopped: boolean): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		const jobs = this.jobs()
			.filter((job) => job.destination && job.track)
			.map((job) => this.toSaved(job));
		const text = JSON.stringify({ stopped, jobs } satisfies SavedQueue);
		if (text === this.written) return;
		const temp = `${this.path}.tmp`;
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			writeFileSync(temp, text, { mode: 0o600 });
			renameSync(temp, this.path);
			this.written = text;
		} catch (error) {
			console.error('Could not save the queue:', error);
		}
	}

	private toSaved(job: Job): SavedJob {
		const saved = Object.fromEntries(
			SAVED_FIELDS.map((field) => [field, job[field]]),
		) as Pick<Job, (typeof SAVED_FIELDS)[number]>;
		const follows = this.followsOf(job.id);
		const cancelling = job.progress.stage === 'cancelling';
		const idle = isIdleJob(job) || cancelling;
		return {
			...saved,
			progress: cancelling
				? { stage: 'cancelled', message: 'Download cancelled', percent: 0 }
				: idle
					? job.progress
					: // Without what changes all the time while it runs.
						{
							stage: 'queued',
							message: 'Waiting',
							percent: 0,
							queuePosition: job.progress.queuePosition ?? 0,
						},
			createdAt: job.createdAt.toISOString(),
			...(idle && { updatedAt: job.updatedAt.toISOString() }),
			...(follows && {
				follows: {
					accountId: follows.accountId,
					followed: follows.followed && [...follows.followed],
				},
			}),
		};
	}

	/** What the server was doing when it last ran. */
	load(): RestoredQueue {
		try {
			return restoreQueue(JSON.parse(readFileSync(this.path, 'utf8')));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				console.error('Could not read the saved queue:', error);
			}
			return restoreQueue({ stopped: true, jobs: [] });
		}
	}
}

function savedDate(text: string): Date {
	const date = new Date(text);
	if (Number.isNaN(date.getTime())) throw new Error(`Not a date: ${text}`);
	return date;
}

function restoreQueue(queue: SavedQueue): RestoredQueue {
	const restored: RestoredQueue = {
		jobs: [],
		unfinished: [],
		interrupted: false,
		leftovers: [],
		follows: new Map(),
	};
	const waiting: { id: string; position: number }[] = [];
	for (const { createdAt, updatedAt, follows, ...saved } of queue.jobs) {
		const job: RestoredJob = {
			...saved,
			createdAt: savedDate(createdAt),
			updatedAt: updatedAt ? savedDate(updatedAt) : new Date(),
		};
		restored.jobs.push(job);
		if (saved.openGate) {
			// Whom the interrupted gate already followed was never recorded.
			restored.follows.set(job.id, {
				accountId: follows?.accountId ?? saved.openGate.accountId,
				followed: null,
			});
			job.openGate = null;
		} else if (follows) {
			restored.follows.set(job.id, {
				accountId: follows.accountId,
				followed: follows.followed && new Set(follows.followed),
			});
		}
		if (saved.progress.stage !== 'queued') continue;

		for (const file of [saved.downloadFilename, saved.outputFilename]) {
			if (file) restored.leftovers.push(file);
		}
		job.downloadFilename = null;
		job.outputFilename = null;
		const position = saved.progress.queuePosition ?? 0;
		if (position === 0) restored.interrupted = true;
		if (position === 0 && !queue.stopped) {
			job.crashes = (saved.crashes ?? 0) + 1;
			if (job.crashes >= MAX_CRASHES) {
				job.error = `The server crashed ${job.crashes} times during this download. Retry it to try again.`;
				job.progress = { stage: 'error', message: job.error, percent: 0 };
				continue;
			}
		}
		waiting.push({ id: job.id, position });
	}
	restored.unfinished = waiting
		.sort((a, b) => a.position - b.position)
		.map(({ id }) => id);
	return restored;
}
