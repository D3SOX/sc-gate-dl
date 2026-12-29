import { hasDisplay } from './browserLaunch';
import type { RestoredJob } from './queueFile';
import type {
	HistoryStatus,
	Job,
	JobDestination,
	JobProgress,
	JobStage,
	OutputFormat,
} from './types';
import { envFlag } from './utils';

export function isFinishedStage(stage: JobStage): stage is HistoryStatus {
	return stage === 'ready' || stage === 'error' || stage === 'cancelled';
}

/** Whether nothing happens without the user: finished, or never started. */
export function isIdleJob({ progress: { stage } }: Job): boolean {
	return (
		isFinishedStage(stage) || stage === 'pending' || stage === 'waiting_gate'
	);
}

function newJob(
	soundcloudUrl: string,
	outputFormat: OutputFormat,
	destination: JobDestination | null,
): Job {
	const now = new Date();
	return {
		id: crypto.randomUUID(),
		soundcloudUrl,
		gateUrl: null,
		browserMode:
			envFlag(process.env.BROWSER_HEADLESS) || !hasDisplay()
				? 'headless'
				: 'headed',
		outputFormat,
		destination,
		libraryFilename: null,
		reviewTags: false,
		batch: false,
		streamFallback: false,
		cancelled: false,
		crashes: 0,
		startedByHand: false,
		openGate: null,
		gateFollows: null,
		track: null,
		defaultMetadata: null,
		existingMetadata: null,
		progress: {
			stage: 'pending',
			message: 'Job created',
			percent: 0,
		},
		downloadFilename: null,
		outputFilename: null,
		sourceIsLossless: null,
		sourceCodec: null,
		artwork: null,
		existingArtwork: null,
		tagsSubmitted: false,
		error: null,
		createdAt: now,
		updatedAt: now,
	};
}

type ProgressListener = (progress: JobProgress) => void;
type FinishListener = (job: Job) => void;
type BandcampTrackResolver = (url: string | null) => void;

class JobStore {
	private jobs: Map<string, Job> = new Map();
	private listeners: Map<string, Set<ProgressListener>> = new Map();
	/** Pending Bandcamp album-track picks (mid-download pause). */
	private bandcampTrackResolvers: Map<string, BandcampTrackResolver> =
		new Map();
	private finishListeners = new Set<FinishListener>();
	/** Called when more than a job's percentage or message changed. */
	onChange: () => void = () => {};

	create(
		soundcloudUrl: string,
		outputFormat: OutputFormat,
		destination: JobDestination | null = null,
	): Job {
		const job = newJob(soundcloudUrl, outputFormat, destination);
		this.jobs.set(job.id, job);
		return job;
	}

	/** Puts back a job of an earlier run, without telling anyone. */
	restore(saved: RestoredJob): Job {
		const job = Object.assign(
			newJob(saved.soundcloudUrl, saved.outputFormat, saved.destination),
			saved,
		);
		this.jobs.set(job.id, job);
		return job;
	}

	get(id: string): Job | undefined {
		return this.jobs.get(id);
	}

	/** Every job, oldest first. */
	list(): Job[] {
		return [...this.jobs.values()];
	}

	update(
		id: string,
		updates: Partial<Omit<Job, 'id' | 'createdAt'>>,
	): Job | undefined {
		const job = this.jobs.get(id);
		if (!job) return undefined;

		Object.assign(job, updates, { updatedAt: new Date() });
		this.onChange();

		if (updates.progress) {
			this.notifyListeners(id, job.progress);
		}

		return job;
	}

	updateProgress(
		id: string,
		stage: JobStage,
		message: string,
		percent: number,
		extra?: Partial<JobProgress>,
	): void {
		const job = this.jobs.get(id);
		if (!job) return;

		const previous = job.progress;
		job.progress = {
			stage,
			message,
			// Download progress is fractional; clients expect whole percents.
			percent: Math.round(percent),
			...extra,
			attentionId: extra?.requiresAttention
				? previous.attentionId || crypto.randomUUID()
				: undefined,
		};
		job.updatedAt = new Date();
		if (
			stage !== previous.stage ||
			extra?.queuePosition !== previous.queuePosition
		) {
			this.onChange();
		}

		this.notifyListeners(id, job.progress);
	}

	setError(id: string, error: string): void {
		this.update(id, {
			error,
			progress: { stage: 'error', message: error, percent: 0 },
		});
	}

	isCancelled(id: string): boolean {
		return this.jobs.get(id)?.cancelled === true;
	}

	/** Mark an active job for cancellation without reporting terminal completion. */
	requestCancellation(id: string): void {
		this.stop(id, 'cancelling', 'Cancelling download…');
	}

	/** Mark a job cancelled. Caller closes the browser. */
	cancel(id: string): void {
		this.stop(id, 'cancelled', 'Download cancelled');
	}

	private stop(id: string, stage: JobStage, message: string): void {
		const percent = this.jobs.get(id)?.progress.percent ?? 0;
		this.resolveBandcampTrackSelection(id, null);
		this.update(id, {
			cancelled: true,
			error: null,
			progress: { stage, message, percent },
		});
	}

	/** Pause until the user picks a Bandcamp album track (or cancel → null). */
	waitForBandcampTrackSelection(id: string): Promise<string | null> {
		return new Promise((resolve) => {
			this.bandcampTrackResolvers.set(id, resolve);
		});
	}

	/** Ends that wait. False when nothing waits. */
	resolveBandcampTrackSelection(id: string, url: string | null): boolean {
		const resolve = this.bandcampTrackResolvers.get(id);
		if (!resolve) return false;
		this.bandcampTrackResolvers.delete(id);
		resolve(url);
		return true;
	}

	subscribe(id: string, listener: ProgressListener): () => void {
		let listenerSet = this.listeners.get(id);
		if (!listenerSet) {
			listenerSet = new Set();
			this.listeners.set(id, listenerSet);
		}
		listenerSet.add(listener);

		return () => {
			this.listeners.get(id)?.delete(listener);
		};
	}

	/**
	 * Calls [listener] whenever a job reaches ready, error or cancelled. A job
	 * that is retried or retagged can finish again.
	 */
	onFinish(listener: FinishListener): () => void {
		this.finishListeners.add(listener);
		return () => this.finishListeners.delete(listener);
	}

	private notifyListeners(id: string, progress: JobProgress): void {
		const job = this.jobs.get(id);
		if (job && isFinishedStage(progress.stage)) {
			for (const listener of this.finishListeners) {
				try {
					listener(job);
				} catch (e) {
					console.error('Error in finish listener:', e);
				}
			}
		}
		const jobListeners = this.listeners.get(id);
		if (jobListeners) {
			for (const listener of jobListeners) {
				try {
					listener(progress);
				} catch (e) {
					console.error('Error in progress listener:', e);
				}
			}
		}
	}

	/**
	 * Delete a job. Clients still waiting for it hear that it is cancelled.
	 */
	delete(id: string): boolean {
		this.resolveBandcampTrackSelection(id, null);
		const job = this.jobs.get(id);
		if (job && !isFinishedStage(job.progress.stage)) {
			for (const listener of this.listeners.get(id) ?? []) {
				listener({
					stage: 'cancelled',
					message: 'Download cancelled',
					percent: 0,
				});
			}
		}
		this.listeners.delete(id);
		const deleted = this.jobs.delete(id);
		this.onChange();
		return deleted;
	}

	/**
	 * Forget finished and never started jobs idle for longer than `maxIdleMs`,
	 * releasing their artwork buffers. Their files stay in downloads/. Batch
	 * jobs stay in the queue until the user clears it, without the buffers.
	 */
	cleanup(maxIdleMs: number, now = Date.now()): number {
		let deleted = 0;
		for (const [id, job] of this.jobs) {
			if (isIdleJob(job) && now - job.updatedAt.getTime() > maxIdleMs) {
				if (job.batch) {
					job.artwork = null;
					job.existingArtwork = null;
					continue;
				}
				this.delete(id);
				deleted++;
			}
		}
		return deleted;
	}
}

export const jobStore = new JobStore();
