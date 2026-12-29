import { type JobOptions, parseJobOptions } from './jobOptions';
import { isIdleJob } from './jobStore';
import type { BrowserMode, Job, QueueItem } from './types';

export interface BatchRequest
	extends Required<Pick<JobOptions, 'outputFormat' | 'destination'>>,
		Pick<JobOptions, 'browserMode'> {
	playlistUrl: string;
	/** The tracks to take, or null for all of them. */
	trackIds: Set<number> | null;
	/** Take the SoundCloud stream of tracks without a gate. */
	streamFallback: boolean;
}

/** The body of `POST /api/batch`, or the error message for a 400 response. */
export function parseBatchRequest(
	body: Record<string, unknown>,
	availableModes: readonly BrowserMode[],
	libraryAvailable: boolean,
): BatchRequest | string {
	const { playlistUrl, trackIds, fallback = 'skip' } = body;
	if (typeof playlistUrl !== 'string' || !playlistUrl.trim()) {
		return 'playlistUrl is required';
	}
	if (
		trackIds !== undefined &&
		!(
			Array.isArray(trackIds) &&
			trackIds.length > 0 &&
			trackIds.every(Number.isSafeInteger)
		)
	) {
		return 'trackIds must list at least one track ID';
	}
	const options = parseJobOptions(
		{
			outputFormat: body.outputFormat,
			destination: body.destination,
			browserMode: body.browserMode,
		},
		availableModes,
		libraryAvailable,
	);
	if (typeof options === 'string') return options;
	if (fallback !== 'ytdlp' && fallback !== 'skip') {
		return 'fallback must be "ytdlp" or "skip"';
	}
	return {
		playlistUrl: playlistUrl.trim(),
		trackIds: trackIds ? new Set(trackIds as number[]) : null,
		outputFormat: options.outputFormat ?? 'mp3-320',
		browserMode: options.browserMode,
		destination:
			options.destination ?? (libraryAvailable ? 'library' : 'client'),
		streamFallback: fallback === 'ytdlp',
	};
}

/** Batch jobs stay listed until they are cleared, others only while they run. */
export function isListedInQueue(job: Job): boolean {
	if (!job.track) return false;
	return (
		job.batch || !(isIdleJob(job) || job.progress.stage === 'waiting_metadata')
	);
}

export function toQueueItem(job: Job): QueueItem {
	const ready = job.progress.stage === 'ready';
	const servedFile = ready ? job.outputFilename || job.downloadFilename : null;
	return {
		id: job.id,
		soundcloudUrl: job.soundcloudUrl,
		title: job.defaultMetadata?.title || job.track?.title || job.soundcloudUrl,
		artist: job.defaultMetadata?.artist ?? job.track?.user.username ?? null,
		artworkUrl: job.track?.artworkUrl ?? job.track?.user.avatarUrl ?? null,
		batch: job.batch,
		destination: job.destination,
		progress: job.progress,
		filename: job.libraryFilename ?? servedFile,
		downloadable: servedFile !== null,
		usedAccount: job.gateFollows !== null,
	};
}
