import { parseBrowserMode } from './jobOptions';
import { isIdleJob } from './jobStore';
import {
	type BrowserMode,
	isBrowserMode,
	isJobDestination,
	isOutputFormat,
	type Job,
	type JobDestination,
	OUTPUT_FORMATS,
	type OutputFormat,
	type QueueItem,
} from './types';

export interface BatchRequest {
	playlistUrl: string;
	/** The tracks to take, or null for all of them. */
	trackIds: Set<number> | null;
	outputFormat: OutputFormat;
	/** Omitted keeps the server default from `BROWSER_HEADLESS`. */
	browserMode?: BrowserMode;
	destination: JobDestination;
	/** Take the SoundCloud stream of tracks without a gate. */
	streamFallback: boolean;
}

/** The body of `POST /api/batch`, or the error message for a 400 response. */
export function parseBatchRequest(
	body: Record<string, unknown>,
	availableModes: readonly BrowserMode[],
	libraryAvailable: boolean,
): BatchRequest | string {
	const {
		playlistUrl,
		trackIds,
		outputFormat = 'mp3-320',
		destination = libraryAvailable ? 'library' : 'client',
		fallback = 'skip',
	} = body;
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
	if (!isOutputFormat(outputFormat)) {
		return `outputFormat must be one of ${OUTPUT_FORMATS.map((format) => `"${format}"`).join(', ')}`;
	}
	if (!isJobDestination(destination)) {
		return 'destination must be "library" or "client"';
	}
	if (destination === 'library' && !libraryAvailable) {
		return 'Set SC_GATE_DL_LIBRARY_DIR on the server to save downloads into its music folder';
	}
	if (fallback !== 'ytdlp' && fallback !== 'skip') {
		return 'fallback must be "ytdlp" or "skip"';
	}
	let browserMode: BrowserMode | undefined;
	if (body.browserMode !== undefined) {
		const parsed = parseBrowserMode(body.browserMode, availableModes);
		if (!isBrowserMode(parsed)) return parsed;
		browserMode = parsed;
	}
	return {
		playlistUrl: playlistUrl.trim(),
		trackIds: trackIds ? new Set(trackIds as number[]) : null,
		outputFormat,
		browserMode,
		destination,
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

export function toQueueItem(job: Job, usedAccount: boolean): QueueItem {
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
		usedAccount,
	};
}
