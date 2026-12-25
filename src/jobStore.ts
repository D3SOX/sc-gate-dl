import { hasDisplay } from './browserLaunch';
import type { RestoredJob } from './queueFile';
import type {
	Job,
	JobDestination,
	JobProgress,
	JobStage,
	OutputFormat,
} from './types';

const FINISHED_STAGES = new Set<JobStage>(['ready', 'error', 'cancelled']);
/** Stages nothing leaves without the user: finished, or a job never started. */
const IDLE_STAGES = new Set<JobStage>([
	...FINISHED_STAGES,
	'pending',
	'waiting_gate',
]);

export function isIdleJob(job: Job): boolean {
	return IDLE_STAGES.has(job.progress.stage);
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
		bandcampAlbumTracks: null,
		browserMode:
			process.env.BROWSER_HEADLESS === 'true' || !hasDisplay()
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
		artworkBuffer: null,
		artworkFileName: null,
		existingArtworkBuffer: null,
		existingArtworkFileName: null,
		tagsSubmitted: false,
		error: null,
		createdAt: now,
		updatedAt: now,
	};
}

type ProgressListener = (progress: JobProgress) => void;
type FinishListener = (job: Job) => void;
type BandcampTrackResolver = (url: string | null) => void;

/**
 * In-memory job store for single-user Web UI
 */
class JobStore {
	private jobs: Map<string, Job> = new Map();
	private listeners: Map<string, Set<ProgressListener>> = new Map();
	/** Pending Bandcamp album-track picks (mid-download pause). */
	private bandcampTrackResolvers: Map<string, BandcampTrackResolver> =
		new Map();
	private finishListeners = new Set<FinishListener>();
	/** Called when more than a job's percentage or message changed. */
	onChange: () => void = () => {};

	/**
	 * Creates a new job and returns its ID
	 */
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

	/**
	 * Gets a job by ID
	 */
	get(id: string): Job | undefined {
		return this.jobs.get(id);
	}

	/** Every job, oldest first. */
	list(): Job[] {
		return [...this.jobs.values()];
	}

	/** True when another job already claims this downloads/ filename. */
	isFilenameOwnedByOtherJob(filename: string, excludeJobId: string): boolean {
		for (const job of this.jobs.values()) {
			if (job.id === excludeJobId) continue;
			if (
				job.downloadFilename === filename ||
				job.outputFilename === filename
			) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Updates a job and notifies listeners
	 */
	update(
		id: string,
		updates: Partial<Omit<Job, 'id' | 'createdAt'>>,
	): Job | undefined {
		const job = this.jobs.get(id);
		if (!job) return undefined;

		Object.assign(job, updates, { updatedAt: new Date() });
		this.onChange();

		// Notify progress listeners if progress was updated
		if (updates.progress) {
			this.notifyListeners(id, job.progress);
		}

		return job;
	}

	/**
	 * Updates job progress and notifies listeners
	 */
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

	/**
	 * Sets job error state
	 */
	setError(id: string, error: string): void {
		const job = this.jobs.get(id);
		if (!job) return;

		job.error = error;
		job.progress = {
			stage: 'error',
			message: error,
			percent: 0,
		};
		job.updatedAt = new Date();
		this.onChange();

		this.notifyListeners(id, job.progress);
	}

	isCancelled(id: string): boolean {
		return this.jobs.get(id)?.cancelled === true;
	}

	/** Mark an active job for cancellation without reporting terminal completion. */
	requestCancellation(id: string): Job | undefined {
		const job = this.jobs.get(id);
		if (!job) return undefined;

		job.cancelled = true;
		job.error = null;
		job.bandcampAlbumTracks = null;
		job.progress = {
			stage: 'cancelling',
			message: 'Cancelling download…',
			percent: job.progress.percent,
		};
		job.updatedAt = new Date();
		this.onChange();
		this.resolveBandcampTrackSelection(id, null);
		this.notifyListeners(id, job.progress);
		return job;
	}

	/**
	 * Mark a job cancelled and notify listeners. Caller closes the browser.
	 */
	cancel(id: string, message = 'Download cancelled'): Job | undefined {
		const job = this.jobs.get(id);
		if (!job) return undefined;

		job.cancelled = true;
		job.error = null;
		job.bandcampAlbumTracks = null;
		job.progress = {
			stage: 'cancelled',
			message,
			percent: job.progress.percent,
		};
		job.updatedAt = new Date();
		this.onChange();
		this.resolveBandcampTrackSelection(id, null);
		this.notifyListeners(id, job.progress);
		return job;
	}

	/**
	 * Pause until the user picks a Bandcamp album track (or cancel → null).
	 */
	waitForBandcampTrackSelection(id: string): Promise<string | null> {
		const existing = this.bandcampTrackResolvers.get(id);
		if (existing) {
			existing(null);
			this.bandcampTrackResolvers.delete(id);
		}
		return new Promise((resolve) => {
			this.bandcampTrackResolvers.set(id, resolve);
		});
	}

	/**
	 * Resolve a pending Bandcamp album-track wait with a track URL, or null.
	 */
	resolveBandcampTrackSelection(id: string, url: string | null): boolean {
		const resolve = this.bandcampTrackResolvers.get(id);
		if (!resolve) return false;
		this.bandcampTrackResolvers.delete(id);
		resolve(url);
		return true;
	}

	/**
	 * Clear cancelled flag when restarting a job (e.g. after error).
	 */
	clearCancelled(id: string): void {
		const job = this.jobs.get(id);
		if (job) job.cancelled = false;
	}

	/**
	 * Subscribe to progress updates for a job
	 */
	subscribe(id: string, listener: ProgressListener): () => void {
		let listenerSet = this.listeners.get(id);
		if (!listenerSet) {
			listenerSet = new Set();
			this.listeners.set(id, listenerSet);
		}
		listenerSet.add(listener);

		// Return unsubscribe function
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

	/**
	 * Notify all listeners for a job
	 */
	private notifyListeners(id: string, progress: JobProgress): void {
		const job = this.jobs.get(id);
		if (job && FINISHED_STAGES.has(progress.stage)) {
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
		if (job && !FINISHED_STAGES.has(job.progress.stage)) {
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
					job.artworkBuffer = null;
					job.existingArtworkBuffer = null;
					continue;
				}
				this.delete(id);
				deleted++;
			}
		}
		return deleted;
	}
}

// Export singleton instance
export const jobStore = new JobStore();
