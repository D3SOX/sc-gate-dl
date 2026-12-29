import { cp, mkdir, rm, stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { SoundcloudTrack } from 'soundcloud.ts';
import { apiPortFromEnv } from './apiPort';
import { resolveDownloadedAudio } from './archiveAudio';
import {
	AudioProcessor,
	isLosslessCodec,
	outputBitrateFromEnv,
} from './audioProcessor';
import { isListedInQueue, parseBatchRequest, toQueueItem } from './batch';
import { hasDisplay, isXvfbSupported } from './browserLaunch';
import { attachmentContentDisposition } from './contentDisposition';
import {
	readCrashReport,
	takeCrashReport,
	writeCrashReport,
} from './crashReport';
import {
	cleanupCancelledDownloadArtifacts,
	removeStaleTemporaryFiles,
} from './downloadCleanup';
import { DownloadHistory } from './downloadHistory';
import { freeDownloadName, renameToFreeDownloadName } from './downloadRename';
import { streamWithSuccessfulDownloadCleanup } from './downloadRetention';
import { setEnvValues } from './envFile';
import { FeedSignInError, parseFeedQuery, readFeed } from './feed';
import { findFirefox, firefoxDisabled } from './firefoxLogin';
import { addGateFollows } from './gateFollows';
import { GATE_NAMES, isUnlockGate } from './gateProviders';
import {
	checkSoundcloudLogin,
	checkSpotifyCookies,
	runGuidedLogin,
} from './guidedLogin';
import {
	parseBrowserMode,
	parseJobOptions,
	reviewTagsFromEnv,
} from './jobOptions';
import { JobQueue } from './jobQueue';
import { isFinishedStage, isIdleJob, jobStore } from './jobStore';
import {
	freeLibraryName,
	libraryDirFromEnv,
	moveIntoLibrary,
} from './libraryDestination';
import {
	checkManagedLogin,
	forgetManagedLogin,
	MANAGED_NOT_SIGNED_IN,
	managedLogin,
} from './managedAccount';
import {
	artistTitleFilename,
	isMp3Format,
	previewProcessedFilename,
} from './outputFormat';
import { QueueFile } from './queueFile';
import {
	isSoundcloudPlaylistUrl,
	parseArtworkUrl,
	parseSearchQuery,
	playlistTracks,
	searchSoundcloud,
	toPlaylistResponse,
} from './search';
import {
	isAllowedCorsOrigin,
	isAllowedHost,
	isForbiddenCrossOriginRequest,
	isForbiddenSoundcloudPageRequest,
	SAFE_METHODS,
} from './serverCors';
import {
	parseSettingsUpdate,
	SETTING_FIELDS,
	settingsView,
} from './serverSettings';
import {
	type AccountFollowings,
	hasSoundcloudLogin,
	SoundcloudClient,
} from './soundcloud';
import { checkCreatorDownload } from './soundcloudDownload';
import { FIREFOX_MISSING_WARNING } from './soundcloudLogin';
import { downloadSource } from './sourceDownload';
import { cleanEditedMetadata, cleanMetadataFields } from './tagCleanup';
import {
	type StreamCredentials,
	TrackStreamError,
	TrackStreams,
} from './trackStream';
import {
	type Artwork,
	type BrowserMode,
	type Capabilities,
	type HistoryEntry,
	isBrowserMode,
	type Job,
	type JobProgress,
	type LoginProvider,
	type Logins,
	type Metadata,
} from './types';
import { createVersionChecker } from './updateCheck';
import {
	envFlag,
	errorMessage,
	extractAndResolveGateUrl,
	getDefaultMetadata,
	requireBin,
	resolveGateUrlOrFollow,
	resolveSoundcloudUrl,
	validateSoundcloudUrl,
} from './utils';
import type { BandcampAlbumMatchError } from './ytdlp';

const ffmpegBin = requireBin('ffmpeg');
const ffprobeBin = requireBin('ffprobe');

const SHARED_BROWSER_DATA = './browser-data';
// Job profiles are copies of the logged-in session; drop any a crash left behind.
await rm(join(SHARED_BROWSER_DATA, 'jobs'), { recursive: true, force: true });

if ((process.env.SC_COMMENT ?? '').trim().length < 2) {
	throw new Error(
		'Set SC_COMMENT in .env to at least 2 characters (Droploud disables Connect otherwise).',
	);
}

/**
 * Name, email and comment for the gates. Read when a gate runs, so changes
 * saved in the Web UI's Settings apply to the next download.
 */
function gateDetails(): { name?: string; email?: string; comment: string } {
	const env = process.env;
	return {
		name: env.GATE_NAME || undefined,
		email: env.GATE_EMAIL || undefined,
		comment: env.SC_COMMENT ?? '',
	};
}
const BROWSER_VIEW_URL = process.env.BROWSER_VIEW_URL || null;
const DELETE_AFTER_DOWNLOAD = envFlag(
	process.env.SC_GATE_DL_DELETE_AFTER_DOWNLOAD,
);
const LIBRARY_DIR = libraryDirFromEnv();
const API_PORT = apiPortFromEnv(process.env.SC_GATE_DL_PORT);
const serverVersion = createVersionChecker();
// Start the first check now, so the Web UI's first request rarely waits for it.
void serverVersion();
/** Web UI jobs stop for tags unless `SC_GATE_DL_REVIEW_TAGS=false`. */
const REVIEW_TAGS = reviewTagsFromEnv(process.env.SC_GATE_DL_REVIEW_TAGS);
/** The account sign-in that is open, and how the last one ended. */
let signingIn: LoginProvider | null = null;
let lastSignIn: {
	provider: LoginProvider;
	ok: boolean;
	message: string;
} | null = null;
/** The last checked login states, answered while a sign-in is open. */
let loginStates: {
	soundcloud: Awaited<ReturnType<typeof checkSoundcloudLogin>>;
	spotify: Awaited<ReturnType<typeof checkSpotifyCookies>>;
	feed: Awaited<ReturnType<typeof checkManagedLogin>>['state'];
	feedAccount: string | null;
} | null = null;

/**
 * Null until the first SoundCloud login, so the Web UI can start and sign in.
 * Replaced after a SoundCloud sign-in in Settings, so it uses the new login.
 */
let soundcloudClient = hasSoundcloudLogin() ? new SoundcloudClient() : null;
const NOT_SIGNED_IN =
	'SoundCloud is not signed in. Sign in under Settings in the Web UI.';
const NOT_A_PLAYLIST =
	'Not a playlist or album link (soundcloud.com/artist/sets/name)';
if (!soundcloudClient) console.warn(NOT_SIGNED_IN);

function getSoundcloudClient(): SoundcloudClient {
	if (!soundcloudClient) throw new Error(NOT_SIGNED_IN);
	return soundcloudClient;
}

/**
 * Streams play with the user's own account, which may hear more than others,
 * and otherwise like for a visitor. Never with the gate account.
 */
async function streamCredentials(): Promise<StreamCredentials> {
	const login = managedLogin();
	if (login) {
		try {
			return { clientId: login.clientId, token: await login.accessToken() };
		} catch (error) {
			console.warn('Streaming without your account:', errorMessage(error));
		}
	}
	const clientId = login?.clientId ?? process.env.SC_CLIENT_ID;
	if (!clientId) throw new TrackStreamError(NOT_SIGNED_IN);
	return { clientId, token: null };
}
const trackStreams = new TrackStreams(streamCredentials);

const downloadHistory = new DownloadHistory();
const audioProcessor = new AudioProcessor(
	ffmpegBin,
	ffprobeBin,
	outputBitrateFromEnv(process.env.SC_GATE_DL_BITRATE),
);
const availableBrowserModes: BrowserMode[] = [
	'headless',
	...(isXvfbSupported() ? (['xvfb'] as const) : []),
	...(hasDisplay() ? (['headed'] as const) : []),
];

/**
 * Tag and convert a job's downloaded file, or only rename it for original
 * output and preserved MP3 metadata. Returns the final downloads/ filename.
 */
async function finalizeJobFile(
	job: Job,
	metadata: Metadata,
	options: {
		preserveMetadata: boolean;
		nameAsArtistTitle: boolean;
		artwork: Artwork | null;
	},
): Promise<string> {
	const sourceFilename = job.outputFilename || job.downloadFilename;
	if (!sourceFilename) {
		throw new Error('No downloaded file available');
	}

	let outputFilename = sourceFilename;
	if (job.outputFormat !== 'original' && !options.preserveMetadata) {
		jobStore.updateProgress(
			job.id,
			'processing_audio',
			'Processing audio...',
			95,
		);
		const outputPath = await audioProcessor.processAudio(
			sourceFilename,
			metadata,
			{
				artwork: options.artwork,
				losslessHandling: 'always',
				outputFormat: job.outputFormat,
				sourceUrl: job.soundcloudUrl,
				id: job.id,
			},
		);
		outputFilename = basename(outputPath);
		// Conversion may have deleted the source, so point the job at the new
		// file before the rename that can still fail.
		jobStore.update(job.id, {
			outputFilename,
			downloadFilename: outputFilename,
		});
	}
	if (options.nameAsArtistTitle) {
		outputFilename = await renameToFreeDownloadName(
			'./downloads',
			outputFilename,
			artistTitleFilename(
				metadata.artist,
				metadata.title,
				extname(outputFilename) || '.mp3',
			),
			{ id: job.id },
		);
	}

	jobStore.update(job.id, {
		outputFilename,
		downloadFilename: outputFilename,
	});
	return outputFilename;
}

function throwIfCancelled(jobId: string): void {
	if (jobStore.isCancelled(jobId)) throw new Error('Download cancelled');
}

/**
 * Tag an unattended job and deliver the file. Without [metadata] and
 * [options], it uses the SoundCloud metadata and artwork.
 */
async function finishUnattendedJob(
	job: Job,
	metadata: Metadata = job.defaultMetadata ?? {},
	options: Parameters<typeof finalizeJobFile>[2] = {
		preserveMetadata: false,
		nameAsArtistTitle: true,
		artwork: job.artwork ?? job.existingArtwork,
	},
): Promise<void> {
	try {
		const filename = await finalizeJobFile(job, metadata, options);
		throwIfCancelled(job.id);

		if (job.destination !== 'library') {
			jobStore.updateProgress(job.id, 'ready', 'File ready', 100);
			return;
		}
		if (!LIBRARY_DIR) {
			throw new Error('SC_GATE_DL_LIBRARY_DIR is not set');
		}
		jobStore.updateProgress(
			job.id,
			'processing_audio',
			'Saving to the music folder...',
			98,
		);
		const libraryFilename = await moveIntoLibrary(
			join('./downloads', filename),
			LIBRARY_DIR,
		);
		if (jobStore.isCancelled(job.id)) {
			await rm(join(LIBRARY_DIR, libraryFilename), { force: true });
			throw new Error('Download cancelled');
		}
		jobStore.update(job.id, {
			libraryFilename,
			outputFilename: null,
			downloadFilename: null,
		});
		jobStore.updateProgress(job.id, 'ready', 'Saved to the music folder', 100);
	} catch (error) {
		// Nobody finishes a failed unattended job by hand, so drop its files.
		await cleanupCancelledDownloadArtifacts({
			filenames: [job.downloadFilename, job.outputFilename],
			sweepIncomplete: false,
		});
		jobStore.update(job.id, { downloadFilename: null, outputFilename: null });
		throw error;
	}
}

/** Wait for the client's tags when the job asked to review them. */
async function finishOrReviewUnattendedJob(job: Job): Promise<void> {
	if (job.reviewTags) {
		jobStore.updateProgress(job.id, 'waiting_metadata', 'Check the tags', 100);
		return;
	}
	await finishUnattendedJob(job);
}

/** Per-job browser handles so concurrent jobs cannot close each other. */
const activeDownloaders = new Map<string, { close(): Promise<void> }>();
/** In-flight close+profile cleanup so SIGINT cannot delete a profile mid-close. */
const closingJobs = new Map<string, Promise<void>>();

/** Size in bytes of a file in `./downloads`, or null when it is gone. */
async function downloadedFileSize(
	filename: string | null,
): Promise<number | null> {
	if (!filename) return null;
	try {
		return (await stat(join('./downloads', filename))).size;
	} catch {
		return null;
	}
}

/** Set once the server is told to stop. */
let shuttingDown = false;

function failJob(jobId: string, error: unknown): void {
	console.error(`Download ${jobId} failed:`, error);
	jobStore.setError(jobId, errorMessage(error));
}

const jobQueue = new JobQueue({
	onQueued: (jobId, position) => {
		if (jobStore.isCancelled(jobId)) return;
		jobStore.updateProgress(
			jobId,
			'queued',
			position === 1
				? 'Waiting for the active download — next in queue'
				: `Waiting for the active download — queue position ${position}`,
			0,
			{ queuePosition: position },
		);
	},
	onTaskError: (jobId, error) => {
		if (jobStore.isCancelled(jobId)) return;
		failJob(jobId, error);
	},
});

const jobProfileDir = (jobId: string) =>
	join(SHARED_BROWSER_DATA, 'jobs', jobId);

/**
 * Seeds the job's own profile from the shared one that sign-ins use, so OAuth
 * sees a logged-in session while jobs stay isolated.
 */
async function prepareJobUserDataDir(jobId: string): Promise<string> {
	const userDataDir = jobProfileDir(jobId);
	await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
	await mkdir(userDataDir, { recursive: true });

	const sharedDefault = join(SHARED_BROWSER_DATA, 'Default');
	// Without a shared profile, soundcloud-cookies.json still signs the job in.
	if (!(await stat(sharedDefault).catch(() => null))) return userDataDir;
	const skipDirNames = new Set([
		'Cache',
		'Code Cache',
		'GPUCache',
		'GrShaderCache',
		'ShaderCache',
		'DawnGraphiteCache',
		'DawnWebGPUCache',
		'Service Worker',
		'Blob',
		'File System',
	]);

	try {
		await cp(sharedDefault, join(userDataDir, 'Default'), {
			recursive: true,
			filter: (source) => {
				const name = basename(source);
				if (name === 'LOCK' || name === 'SingletonLock') return false;
				if (skipDirNames.has(name)) return false;
				return true;
			},
		});
	} catch (error) {
		console.warn(
			'Could not copy the browser profile, so gates may ask to sign in:',
			error,
		);
	}

	return userDataDir;
}

async function closeJobDownloader(jobId: string): Promise<void> {
	const existing = closingJobs.get(jobId);
	if (existing) return existing;

	const downloader = activeDownloaders.get(jobId);
	activeDownloaders.delete(jobId);

	const closing = (async () => {
		await downloader?.close().catch(() => {});
		await rm(jobProfileDir(jobId), { recursive: true, force: true }).catch(
			() => {},
		);
	})();
	closingJobs.set(jobId, closing);
	await closing.finally(() => closingJobs.delete(jobId));
}

async function closeAllDownloaders(): Promise<void> {
	const ids = new Set([...activeDownloaders.keys(), ...closingJobs.keys()]);
	await Promise.all([...ids].map((id) => closeJobDownloader(id)));
}

async function cleanupCancelledJobDownloads(
	jobId: string,
	sweepIncomplete = true,
): Promise<void> {
	const job = jobStore.get(jobId);
	const removed = await cleanupCancelledDownloadArtifacts({
		filenames: [job?.downloadFilename, job?.outputFilename],
		sweepIncomplete,
	});
	if (removed.length > 0) {
		console.log(`Removed cancelled download artifacts: ${removed.join(', ')}`);
	}
	if (job?.downloadFilename || job?.outputFilename) {
		jobStore.update(jobId, { downloadFilename: null, outputFilename: null });
	}
}

function serializeTrack(track: SoundcloudTrack): Job['track'] {
	return {
		title: track.title,
		artworkUrl: track.artwork_url || null,
		user: {
			username: track.user.username,
			fullName: track.user.full_name ?? undefined,
			avatarUrl: track.user.avatar_url,
		},
	};
}

/** The account's followings, or null when SoundCloud does not answer within 15 s. */
async function readFollowings(): Promise<AccountFollowings | null> {
	if (!soundcloudClient) return null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const followings = await Promise.race([
		soundcloudClient.followings().catch((error) => {
			console.warn(
				'Could not read the SoundCloud followings:',
				errorMessage(error),
			);
			return null;
		}),
		new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), 15_000);
		}),
	]);
	clearTimeout(timer);
	return followings;
}

/**
 * Adds whom this attempt's gate followed, comparing with [before], read just
 * before it ran. The job waits for it: the queue runs one job at a time, so
 * the next gate cannot add a following before this read.
 */
async function recordGateFollows(
	jobId: string,
	before: AccountFollowings | null,
): Promise<void> {
	const after = before ? await readFollowings() : null;
	const previous = jobStore.get(jobId)?.gateFollows ?? null;
	jobStore.update(jobId, {
		gateFollows: addGateFollows(previous, before, after),
		openGate: null,
	});
}

/** Finds a batch job's gate. False when it has none or was cancelled meanwhile. */
async function findBatchJobGate(job: Job): Promise<boolean> {
	jobStore.updateProgress(
		job.id,
		'fetching_track',
		'Looking for the gate...',
		5,
	);
	const track = await getSoundcloudClient().getTrack(job.soundcloudUrl);
	const creatorDownload = await checkCreatorDownload(track, job.soundcloudUrl);
	const gateUrl = creatorDownload.available
		? job.soundcloudUrl
		: ((
				await extractAndResolveGateUrl(track).catch((error) => {
					if (job.streamFallback) return null;
					throw error;
				})
			)?.url ?? (job.streamFallback ? job.soundcloudUrl : null));
	if (jobStore.isCancelled(job.id)) return false;
	if (!gateUrl) {
		jobStore.updateProgress(job.id, 'waiting_gate', 'No gate link found', 10);
		return false;
	}
	jobStore.update(job.id, { gateUrl });
	return true;
}

async function runJob(jobId: string): Promise<void> {
	// The next start continues with it.
	if (shuttingDown) return;
	const job = jobStore.get(jobId);
	if (job?.batch && !job.gateUrl && !(await findBatchJobGate(job))) return;
	await runDownloadProcess(jobId);
}

/** Waits until the user picks one of a Bandcamp album's tracks. */
async function pickBandcampTrack(
	jobId: string,
	error: BandcampAlbumMatchError,
	browserless: boolean,
): Promise<string> {
	throwIfCancelled(jobId);
	jobStore.updateProgress(
		jobId,
		'waiting_bandcamp_track',
		error.matchTitle
			? `Could not match “${error.matchTitle}” — pick a Bandcamp track`
			: 'Pick a track from the Bandcamp album',
		45,
		{ browserless, bandcampAlbumTracks: error.tracks },
	);
	const selectedUrl = await jobStore.waitForBandcampTrackSelection(jobId);
	throwIfCancelled(jobId);
	if (!selectedUrl) throw new Error('Download cancelled');
	jobStore.updateProgress(
		jobId,
		'handling_gates',
		'Resolving selected Bandcamp track...',
		0,
		{ browserless },
	);
	return selectedUrl;
}

async function runDownloadProcess(jobId: string): Promise<void> {
	const job = jobStore.get(jobId);
	if (!job?.gateUrl) return;
	// The server may have had a display when it saved this job.
	if (!availableBrowserModes.includes(job.browserMode)) {
		jobStore.update(jobId, { browserMode: 'headless' });
	}

	/** Set once a browser gate is about to run, until its follows are recorded. */
	let gateBaseline: AccountFollowings | null | undefined;
	const finishGateAttempt = async () => {
		if (gateBaseline === undefined) return;
		const before = gateBaseline;
		gateBaseline = undefined;
		await recordGateFollows(jobId, before);
	};

	try {
		throwIfCancelled(jobId);
		jobStore.updateProgress(
			jobId,
			'handling_gates',
			'Resolving download source...',
			0,
		);
		// Each attempt reads its own baseline, so follows made between a failed
		// attempt and its retry are never taken for the gate's.
		const baseline = readFollowings();
		const resolved = await resolveGateUrlOrFollow(job.gateUrl);
		throwIfCancelled(jobId);
		if (!resolved) throw new Error('Unsupported gate URL');
		if (resolved.url !== job.gateUrl) {
			jobStore.update(jobId, { gateUrl: resolved.url });
		}
		// Read before a gate follows anyone; it ran while the link resolved.
		if (isUnlockGate(resolved.provider)) {
			gateBaseline = await baseline;
			throwIfCancelled(jobId);
			jobStore.update(jobId, {
				openGate: { accountId: gateBaseline?.accountId ?? null },
			});
			queueFile.saveNow();
		}

		const emitProgress = (
			stage: Job['progress']['stage'],
			message: string,
			percent: number,
			extra?: Partial<Job['progress']>,
		) => {
			if (jobStore.isCancelled(jobId)) return;
			const stagePercent =
				stage === 'downloading' &&
				extra?.downloadBytes !== undefined &&
				extra.totalBytes
					? Math.min(100, (extra.downloadBytes / extra.totalBytes) * 100)
					: percent;
			jobStore.updateProgress(jobId, stage, message, stagePercent, extra);
		};

		const details = gateDetails();
		let downloadFilename = await downloadSource(resolved, {
			details,
			browserConfig: async () => {
				throwIfCancelled(jobId);
				const userDataDir = await prepareJobUserDataDir(jobId);
				throwIfCancelled(jobId);
				return { ...details, browserMode: job.browserMode, userDataDir };
			},
			matchTitle: job.track?.title,
			onAlbumMatchFailed: job.batch
				? undefined
				: (error, browserless) => pickBandcampTrack(jobId, error, browserless),
			onProgress: emitProgress,
			onDownloader: (downloader) => activeDownloaders.set(jobId, downloader),
			throwIfCancelled: () => throwIfCancelled(jobId),
		});

		// Before the job reports how the gate ended: once it does, the user may
		// follow someone, and that must not count as the gate's.
		await finishGateAttempt();

		if (jobStore.isCancelled(jobId)) {
			return;
		}

		if (!downloadFilename) {
			throw new Error('Download failed - no file received');
		}

		// A new attempt must not use the output of an earlier one.
		jobStore.update(jobId, {
			downloadFilename,
			outputFilename: null,
			libraryFilename: null,
			tagsSubmitted: false,
		});
		jobStore.updateProgress(
			jobId,
			'processing_audio',
			'Preparing the audio file...',
			85,
		);
		downloadFilename = await resolveDownloadedAudio(
			downloadFilename,
			job.track?.title,
		);
		jobStore.update(jobId, { downloadFilename });
		throwIfCancelled(jobId);
		if (job.outputFormat === 'original') {
			jobStore.update(jobId, { outputFilename: downloadFilename });
			if (job.destination) {
				await finishOrReviewUnattendedJob(job);
				return;
			}
			jobStore.updateProgress(jobId, 'ready', 'Original file ready', 100);
			return;
		}

		const downloadedPath = join('./downloads', downloadFilename);
		const isMp3 = isMp3Format(downloadFilename);
		const sourceCodec = await audioProcessor.audioCodec(downloadedPath);
		jobStore.update(jobId, {
			// The Web UI needs it to preview the output name and warn about FLAC.
			sourceIsLossless: sourceCodec ? isLosslessCodec(sourceCodec) : null,
			sourceCodec,
			existingMetadata: isMp3
				? ((await audioProcessor.readMp3Metadata(downloadedPath)) ?? {})
				: null,
			existingArtwork: isMp3
				? await audioProcessor.extractCoverArt(downloadedPath)
				: null,
		});

		throwIfCancelled(jobId);

		jobStore.updateProgress(
			jobId,
			'processing_audio',
			'Fetching artwork...',
			90,
		);

		const artworkFetchUrl = job.track?.artworkUrl || job.track?.user.avatarUrl;
		if (artworkFetchUrl) {
			try {
				jobStore.update(jobId, {
					artwork: await getSoundcloudClient().fetchArtwork(artworkFetchUrl),
				});
			} catch (error) {
				console.warn(`Failed to fetch artwork: ${errorMessage(error)}`);
			}
		}

		if (jobStore.isCancelled(jobId)) {
			return;
		}

		if (job.destination) {
			await finishOrReviewUnattendedJob(job);
			return;
		}
		jobStore.updateProgress(jobId, 'ready', 'Ready for metadata editing', 100);
	} catch (error) {
		// A failed or cancelled gate may have followed someone too.
		await finishGateAttempt();
		const kept = job.destination !== null;
		if (kept && !shuttingDown && !jobStore.isCancelled(jobId)) {
			// A service manager stops the browser and yt-dlp along with the
			// server, so their failure can arrive before the server's own signal.
			await Bun.sleep(500);
		}
		if (jobStore.isCancelled(jobId)) {
			// The cancel endpoint publishes the terminal state after this task has
			// released the serial queue slot.
			return;
		}
		// The next start runs it again.
		if (kept && shuttingDown) return;
		failJob(jobId, error);
	} finally {
		await closeJobDownloader(jobId);
		if (jobStore.isCancelled(jobId)) {
			await cleanupCancelledJobDownloads(jobId);
		}
	}
}

// Finished jobs hold artwork buffers; free them after a day of inactivity.
const JOB_RETENTION_MS = 24 * 60 * 60 * 1000;
setInterval(() => jobStore.cleanup(JOB_RETENTION_MS), 60 * 60 * 1000).unref();

/** A finished job as History lists it; lookups that never found a track are left out. */
function historyEntry(job: Job): HistoryEntry | null {
	const stage = job.progress.stage;
	if (!job.track || !isFinishedStage(stage)) return null;
	return {
		id: job.id,
		soundcloudUrl: job.soundcloudUrl,
		title: job.track.title,
		artist: job.defaultMetadata?.artist ?? job.track.user.username,
		artworkUrl: job.track.artworkUrl ?? job.track.user.avatarUrl ?? null,
		status: stage,
		error: stage === 'error' ? (job.error ?? job.progress.message) : null,
		finishedAt: new Date().toISOString(),
	};
}

jobStore.onFinish((job) => {
	if (!envFlag(process.env.SC_GATE_DL_KEEP_HISTORY, true)) return;
	const entry = historyEntry(job);
	if (!entry) return;
	downloadHistory.add(entry).catch((error) => {
		console.error('Could not save the download history:', error);
	});
});

function corsHeaders(req: Request): Record<string, string> {
	const origin = req.headers.get('Origin');
	return {
		'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type, Authorization',
		Vary: 'Origin',
		...(origin &&
			isAllowedCorsOrigin(req.url, origin) && {
				'Access-Control-Allow-Origin': origin,
			}),
	};
}

function jsonResponse(data: unknown, options?: { status: number }): Response {
	return Response.json(data, options);
}

/** Logs why [what] failed and tells the client. */
function errorResponse(what: string, error: unknown, status = 502): Response {
	console.error(`${what}:`, error);
	return jsonResponse({ error: `${what}: ${errorMessage(error)}` }, { status });
}

/** Parse a JSON object body, or return a 400 response. */
async function readJsonObject(
	req: Request,
): Promise<Record<string, unknown> | Response> {
	try {
		const body: unknown = await req.json();
		if (body && typeof body === 'object' && !Array.isArray(body)) {
			return body as Record<string, unknown>;
		}
	} catch {
		// Fall through to the 400 response.
	}
	return jsonResponse(
		{ error: 'Request body must be a JSON object' },
		{ status: 400 },
	);
}

type RouteHandler = (req: Request) => Response | Promise<Response>;

async function answer(req: Request, handler: RouteHandler): Promise<Response> {
	const stopping = () =>
		jsonResponse(
			{ error: 'The server is stopping. Try again in a moment.' },
			{ status: 503 },
		);
	if (shuttingDown) return stopping();
	if (!isAllowedHost(req.url)) {
		const { protocol, hostname } = new URL(req.url);
		return jsonResponse(
			{
				error: `The server does not answer to ${hostname}. If this is your own name for it, add ${protocol}//${hostname} to SC_GATE_DL_ALLOWED_ORIGINS on the server and restart it.`,
			},
			{ status: 403 },
		);
	}
	if (
		isForbiddenCrossOriginRequest(req) ||
		isForbiddenSoundcloudPageRequest(req)
	) {
		return jsonResponse({ error: 'Origin not allowed' }, { status: 403 });
	}
	let response: Response;
	try {
		response = await handler(req);
	} catch (error) {
		console.error(`${req.method} ${new URL(req.url).pathname} failed:`, error);
		response = jsonResponse({ error: errorMessage(error) }, { status: 500 });
	}
	if (SAFE_METHODS.has(req.method)) return response;
	// The last save may have been before what this request changed.
	if (shuttingDown) return stopping();
	// Whoever hears that it worked can rely on it, even after a crash.
	queueFile.saveNow();
	return response;
}

function wrapRouteHandler(handler: RouteHandler): RouteHandler {
	return async (req) => {
		const response = await answer(req, handler);
		for (const [name, value] of Object.entries(corsHeaders(req))) {
			response.headers.set(name, value);
		}
		return response;
	};
}

function wrapRoutes<Path extends string>(
	routes: Bun.Serve.Routes<undefined, Path>,
): Bun.Serve.Routes<undefined, Path> {
	const wrapped = Object.entries(
		routes as unknown as Record<
			string,
			RouteHandler | Record<string, RouteHandler>
		>,
	).map(([path, route]) => [
		path,
		typeof route === 'function'
			? wrapRouteHandler(route)
			: Object.fromEntries(
					Object.entries(route).map(([method, handler]) => [
						method,
						wrapRouteHandler(handler),
					]),
				),
	]);
	return Object.fromEntries(wrapped);
}

async function streamTrack(req: Request): Promise<Response> {
	const requested = new URL(req.url).searchParams.get('url')?.trim();
	if (!requested || validateSoundcloudUrl(requested) !== true) {
		return jsonResponse(
			{ error: 'url must be a SoundCloud track link' },
			{ status: 400 },
		);
	}
	// A paused player reads nothing for longer than idleTimeout allows.
	server.timeout(req, 0);
	try {
		return await trackStreams.respond(requested, req);
	} catch (error) {
		if (error instanceof TrackStreamError) {
			return jsonResponse({ error: error.message }, { status: error.status });
		}
		return errorResponse('Could not play the track', error);
	}
}

/** Cancels a job. False while its browser is still closing after 10 seconds. */
async function cancelJob(job: Job): Promise<boolean> {
	const stage = job.progress.stage;
	if (stage === 'queued' && jobQueue.cancel(job.id)) {
		// Nothing ran yet, so a cancelled batch leaves no trail in the history.
		if (job.batch) jobStore.delete(job.id);
		else jobStore.cancel(job.id);
		return true;
	}
	if (
		stage === 'ready' ||
		stage === 'cancelled' ||
		stage === 'waiting_metadata'
	) {
		jobStore.cancel(job.id);
		await closeJobDownloader(job.id);
		await jobQueue.waitForCompletion(job.id);
		await cleanupCancelledJobDownloads(job.id, false);
		return true;
	}

	jobStore.requestCancellation(job.id);
	const teardown = (async () => {
		// The task owns the shared downloads directory until its final cleanup
		// completes. JobQueue advances automatically when this resolves.
		await closeJobDownloader(job.id);
		await jobQueue.waitForCompletion(job.id);
		jobStore.cancel(job.id);
	})();
	const teardownCompleted = await Promise.race([
		teardown.then(() => true),
		Bun.sleep(10_000).then(() => false),
	]);
	if (!teardownCompleted) {
		console.warn(
			`Cancellation teardown is still pending for ${job.id}; retaining its queue slot`,
		);
	}
	return teardownCompleted;
}

interface TagForm {
	metadata: Metadata;
	preserveMetadata: boolean;
	nameAsArtistTitle: boolean;
	customArtwork: Artwork | null;
}

/** The tags a client sends for a job, or the answer to a malformed request. */
async function readTagForm(
	job: Job,
	req: Request,
): Promise<TagForm | Response> {
	const contentType = req.headers.get('content-type') || '';
	let metadata: Metadata;
	let preserveMetadata = false;
	// Unattended jobs keep their `Artist - Title` name unless told otherwise.
	let nameAsArtistTitle = job.destination !== null;
	let customArtwork: Artwork | null = null;

	if (contentType.includes('multipart/form-data')) {
		const formData = await req.formData();
		metadata = {
			title: formData.get('title')?.toString(),
			artist: formData.get('artist')?.toString(),
			album: formData.get('album')?.toString(),
			genre: formData.get('genre')?.toString(),
		};
		preserveMetadata = formData.get('preserveMetadata') === 'true';
		const nameField = formData.get('nameAsArtistTitle');
		if (nameField !== null) nameAsArtistTitle = nameField === 'true';

		const artworkFile = formData.get('artwork');
		if (artworkFile instanceof File) {
			customArtwork = {
				buffer: await artworkFile.arrayBuffer(),
				fileName: artworkFile.name,
			};
		}
	} else {
		const body = await readJsonObject(req);
		if (body instanceof Response) return body;
		const text = (value: unknown) =>
			typeof value === 'string' ? value : undefined;
		metadata = {
			title: text(body.title),
			artist: text(body.artist),
			album: text(body.album),
			genre: text(body.genre),
		};
		preserveMetadata = body.preserveMetadata === true;
		if (typeof body.nameAsArtistTitle === 'boolean') {
			nameAsArtistTitle = body.nameAsArtistTitle;
		}
	}
	return { metadata, preserveMetadata, nameAsArtistTitle, customArtwork };
}

/**
 * Jobs accept tags once: unattended jobs while they wait for them, Web UI jobs
 * once their download is ready.
 */
function isWaitingForTags(job: Job): boolean {
	return (
		!job.tagsSubmitted &&
		job.progress.stage === (job.destination ? 'waiting_metadata' : 'ready')
	);
}

const notWaitingForTags = () =>
	jsonResponse({ error: 'Job is not waiting for tags' }, { status: 409 });
const noDownloadedFile = () =>
	jsonResponse({ error: 'No downloaded file available' }, { status: 400 });

/** The name finalizeJobFile and the move into the library will give the file. */
function predictFilename(
	job: Job,
	sourceFilename: string,
	metadata: Metadata,
	nameAsArtistTitle: boolean,
): string {
	const filename = freeDownloadName(
		'./downloads',
		sourceFilename,
		previewProcessedFilename(sourceFilename, {
			nameAsArtistTitle,
			artist: metadata.artist,
			title: metadata.title,
			outputFormat: job.outputFormat,
			sourceIsLossless: job.sourceIsLossless,
			sourceCodec: job.sourceCodec,
		}),
		{ id: job.id },
	);
	return job.destination === 'library' && LIBRARY_DIR
		? freeLibraryName(LIBRARY_DIR, filename)
		: filename;
}

type JobRequest = Request & { params: { id: string } };

/** Answers 404 when there is no job with the route's id. */
function withJob(
	handler: (job: Job, req: JobRequest) => Response | Promise<Response>,
): (req: JobRequest) => Response | Promise<Response> {
	return (req) => {
		const job = jobStore.get(req.params.id);
		return job
			? handler(job, req)
			: jsonResponse({ error: 'Job not found' }, { status: 404 });
	};
}

function artworkResponse(artwork: Artwork | null, missing: string): Response {
	if (!artwork) return jsonResponse({ error: missing }, { status: 404 });
	const { buffer, fileName } = artwork;
	return new Response(buffer, {
		headers: {
			'Content-Type': fileName.endsWith('.png') ? 'image/png' : 'image/jpeg',
			'Content-Disposition': `inline; filename="${fileName}"`,
		},
	});
}

/** Puts the jobs of the last run back and starts the unfinished ones again. */
async function restoreQueue(): Promise<void> {
	const { jobs, unfinished, interrupted, leftovers } = queueFile.load();
	for (const saved of jobs) {
		const job = jobStore.restore(saved);
		for (const field of ['downloadFilename', 'outputFilename'] as const) {
			// Someone may have tidied up the folder.
			if ((await downloadedFileSize(job[field])) === null) job[field] = null;
		}
	}
	await cleanupCancelledDownloadArtifacts({
		filenames: leftovers,
		sweepIncomplete: interrupted,
	});
	if (unfinished.length > 0) {
		console.log(
			`Continuing ${unfinished.length} download${unfinished.length === 1 ? '' : 's'} from before the restart`,
		);
	}
	// Keeps the crash counts even if a job brings the server down at once.
	if (jobs.length > 0) queueFile.saveNow();
	for (const jobId of unfinished) {
		const job = jobStore.get(jobId);
		jobQueue.enqueue(
			jobId,
			() => runJob(jobId),
			job?.batch && !job.startedByHand,
		);
	}
}

const queueFile = new QueueFile(() => jobStore.list());
jobStore.onChange = () => queueFile.saveSoon();
// A crash must not repeat a download that is already in the library.
jobStore.onFinish(() => queueFile.saveNow());
await removeStaleTemporaryFiles('./downloads');
if (LIBRARY_DIR) await removeStaleTemporaryFiles(LIBRARY_DIR);
const signInWarning = () =>
	firefoxDisabled() || findFirefox() ? null : FIREFOX_MISSING_WARNING;

// Before the first request, so clients find their jobs again.
await restoreQueue();

const server = Bun.serve({
	port: API_PORT,
	// Increase idle timeout for long-running operations (browser automation, downloads)
	idleTimeout: 255, // ~4 minutes (max allowed)
	routes: wrapRoutes({
		'/*': {
			OPTIONS: () => new Response(null, { status: 204 }),
		},
		'/': () => new Response('sc-gate-dl API is running!'),
		'/api/capabilities': () =>
			jsonResponse({
				browserModes: availableBrowserModes,
				browserViewUrl: BROWSER_VIEW_URL,
				search: true,
				libraryDestination: LIBRARY_DIR !== null,
				reviewTags: REVIEW_TAGS,
				stream: true,
				feed: managedLogin() !== null,
				signInWarning: signInWarning(),
			} satisfies Capabilities),
		'/api/version': async () => {
			const version = await serverVersion();
			return jsonResponse({
				...version,
				// For clients that still show commits, such as Nevumi.
				commit: version.version,
				latestCommit: version.latestVersion,
			});
		},

		/** The .env settings the Web UI edits. Proxy values are never sent. */
		'/api/settings': {
			GET: () =>
				jsonResponse({
					fields: SETTING_FIELDS,
					values: settingsView(process.env),
				}),
			PUT: async (req) => {
				const body = await readJsonObject(req);
				if (body instanceof Response) return body;
				const parsed = parseSettingsUpdate(body);
				if ('error' in parsed) {
					return jsonResponse({ error: parsed.error }, { status: 400 });
				}
				try {
					await setEnvValues('.env', parsed.values);
				} catch (error) {
					return errorResponse('Could not save .env', error, 500);
				}
				// Gates, proxies and the browser read these when they next run.
				for (const [key, value] of Object.entries(parsed.values)) {
					if (value) process.env[key] = value;
					else delete process.env[key];
				}
				if ('SC_GATE_DL_BITRATE' in parsed.values) {
					audioProcessor.setBitrate(
						outputBitrateFromEnv(process.env.SC_GATE_DL_BITRATE),
					);
				}
				return jsonResponse({ values: settingsView(process.env) });
			},
		},

		'/api/history': {
			GET: async () => jsonResponse({ entries: await downloadHistory.list() }),
			DELETE: async (req) => {
				const id = new URL(req.url).searchParams.get('id') || undefined;
				await downloadHistory.remove(id);
				return jsonResponse({ success: true });
			},
		},

		'/api/playlist': {
			GET: async (req) => {
				const requested = new URL(req.url).searchParams.get('url')?.trim();
				if (!requested || validateSoundcloudUrl(requested) !== true) {
					return jsonResponse(
						{ error: 'url must be a SoundCloud playlist link' },
						{ status: 400 },
					);
				}
				try {
					const url = await resolveSoundcloudUrl(requested);
					if (!isSoundcloudPlaylistUrl(url)) {
						return jsonResponse({ error: NOT_A_PLAYLIST }, { status: 400 });
					}
					const playlist = toPlaylistResponse(
						await getSoundcloudClient().getPlaylist(url, { failFast: true }),
					);
					return jsonResponse({
						...playlist,
						results: await downloadHistory.markDownloaded(playlist.results),
					});
				} catch (error) {
					return errorResponse('Could not load the playlist', error);
				}
			},
		},

		/** Why the server last crashed. DELETE also returns it, for the one page that tells the user. */
		'/api/last-crash': {
			GET: () => jsonResponse({ crash: readCrashReport() }),
			DELETE: () => jsonResponse({ crash: takeCrashReport() }),
		},

		'/api/logins': {
			GET: async () => {
				// While a sign-in is open the Web UI polls; keep SoundCloud out of it.
				if (!signingIn || !loginStates) {
					const [soundcloud, spotify, feed] = await Promise.all([
						checkSoundcloudLogin(),
						checkSpotifyCookies(),
						checkManagedLogin(),
					]);
					loginStates = {
						soundcloud,
						spotify,
						feed: feed.state,
						feedAccount: feed.username,
					};
				}
				return jsonResponse({
					...loginStates,
					signingIn,
					last: lastSignIn,
					warning: signInWarning(),
				} satisfies Logins);
			},
		},

		'/api/logins/:provider': {
			// Opens the sign-in in a visible browser and answers at once: it can
			// outlast a request, so the Web UI polls GET /api/logins.
			POST: async (req) => {
				const provider = req.params.provider;
				if (
					provider !== 'soundcloud' &&
					provider !== 'feed' &&
					provider !== 'spotify'
				) {
					return jsonResponse({ error: 'Unknown account' }, { status: 404 });
				}
				if (signingIn) {
					return jsonResponse(
						{
							error:
								'Finish the sign-in that is already open in the remote browser view first.',
						},
						{ status: 409 },
					);
				}
				signingIn = provider;
				lastSignIn = null;
				let failure: string | null = null;
				void runGuidedLogin([provider], {
					onFailure: (message) => {
						failure = message;
					},
				})
					.then((done) => {
						const ok = done.includes(provider);
						if (ok && provider === 'soundcloud') {
							soundcloudClient = new SoundcloudClient();
						}
						if (ok && provider === 'feed') trackStreams.forget();
						lastSignIn = {
							provider,
							ok,
							message: ok
								? 'Signed in'
								: (failure ?? 'The sign-in did not finish.'),
						};
					})
					.catch((error) => {
						lastSignIn = { provider, ok: false, message: errorMessage(error) };
					})
					.finally(() => {
						signingIn = null;
						loginStates = null;
					});
				return jsonResponse({ started: true }, { status: 202 });
			},
			// Only the user's own account; gates cannot run without the others.
			DELETE: async (req) => {
				if (req.params.provider !== 'feed') {
					return jsonResponse({ error: 'Unknown account' }, { status: 404 });
				}
				if (signingIn === 'feed') {
					return jsonResponse(
						{ error: 'Finish the sign-in that is already open first.' },
						{ status: 409 },
					);
				}
				await forgetManagedLogin();
				trackStreams.forget();
				loginStates = null;
				return jsonResponse({ success: true });
			},
		},

		/** The feed of the user's own account. */
		'/api/feed': {
			GET: async (req) => {
				const query = parseFeedQuery(new URL(req.url).searchParams);
				if (typeof query === 'string') {
					return jsonResponse({ error: query }, { status: 400 });
				}
				const login = managedLogin();
				if (!login) {
					return jsonResponse(
						{ error: MANAGED_NOT_SIGNED_IN },
						{ status: 409 },
					);
				}
				try {
					const feed = await readFeed(login, query);
					return jsonResponse({
						...feed,
						results: await downloadHistory.markDownloaded(feed.results),
					});
				} catch (error) {
					return errorResponse(
						'Could not load the feed',
						error,
						error instanceof FeedSignInError ? 401 : 502,
					);
				}
			},
		},

		/** A track's audio as one MP4 file that players can seek in. */
		'/api/stream': {
			GET: streamTrack,
			HEAD: streamTrack,
		},

		'/api/search': {
			GET: async (req) => {
				const query = parseSearchQuery(new URL(req.url).searchParams);
				if (typeof query === 'string') {
					return jsonResponse({ error: query }, { status: 400 });
				}
				try {
					const search = await searchSoundcloud(getSoundcloudClient(), query);
					return jsonResponse({
						...search,
						results: await downloadHistory.markDownloaded(search.results),
					});
				} catch (error) {
					return errorResponse('SoundCloud search failed', error);
				}
			},
		},

		// Clients load result covers through the server instead of contacting SoundCloud.
		'/api/artwork': {
			GET: async (req) => {
				const url = parseArtworkUrl(new URL(req.url).searchParams.get('url'));
				if (!url) {
					return jsonResponse(
						{ error: 'url must be a SoundCloud artwork URL' },
						{ status: 400 },
					);
				}
				try {
					const response = await fetch(url, {
						redirect: 'error',
						signal: AbortSignal.timeout(15_000),
					});
					const contentType = response.headers.get('content-type') ?? '';
					if (!response.ok || !contentType.startsWith('image/')) {
						return jsonResponse(
							{ error: `Artwork request failed: HTTP ${response.status}` },
							{ status: 502 },
						);
					}
					return new Response(response.body, {
						headers: {
							'Content-Type': contentType,
							'Cache-Control': 'public, max-age=86400',
						},
					});
				} catch (error) {
					return errorResponse('Artwork request failed', error);
				}
			},
		},

		'/api/soundcloud/cleanup': {
			POST: async (req) => {
				// A big account takes longer than idleTimeout to clean up.
				server.timeout(req, 0);
				const result = await getSoundcloudClient().cleanup();
				return jsonResponse({ success: true, ...result });
			},
		},

		/** What the server downloads now and next, and what became of its batches. */
		'/api/jobs': {
			GET: () =>
				jsonResponse({
					jobs: jobStore.list().filter(isListedInQueue).map(toQueueItem),
				}),
		},

		/** Queues tracks of a playlist that download without the Web UI open. */
		'/api/batch': {
			POST: async (req) => {
				const body = await readJsonObject(req);
				if (body instanceof Response) return body;
				const batch = parseBatchRequest(
					body,
					availableBrowserModes,
					LIBRARY_DIR !== null,
				);
				if (typeof batch === 'string') {
					return jsonResponse({ error: batch }, { status: 400 });
				}
				if (validateSoundcloudUrl(batch.playlistUrl) !== true) {
					return jsonResponse(
						{ error: 'playlistUrl must be a SoundCloud playlist link' },
						{ status: 400 },
					);
				}
				if (!soundcloudClient) {
					return jsonResponse({ error: NOT_SIGNED_IN }, { status: 400 });
				}
				try {
					const url = await resolveSoundcloudUrl(batch.playlistUrl);
					if (!isSoundcloudPlaylistUrl(url)) {
						return jsonResponse({ error: NOT_A_PLAYLIST }, { status: 400 });
					}
					const playlist = playlistTracks(
						await getSoundcloudClient().getPlaylist(url, { failFast: true }),
					);
					const tracks = playlist.tracks.filter(
						(track) => batch.trackIds?.has(track.id) ?? true,
					);
					if (tracks.length === 0) {
						return jsonResponse(
							{ error: 'None of these tracks can be loaded.' },
							{ status: 400 },
						);
					}
					const jobIds = tracks.map((track) => {
						const job = jobStore.create(
							track.permalink_url,
							batch.outputFormat,
							batch.destination,
						);
						jobStore.update(job.id, {
							batch: true,
							streamFallback: batch.streamFallback,
							track: serializeTrack(track),
							// Nobody reviews these, so drop texts like [FREE DL] here.
							defaultMetadata: cleanMetadataFields(getDefaultMetadata(track)),
							...(batch.browserMode && { browserMode: batch.browserMode }),
						});
						jobQueue.enqueue(job.id, () => runJob(job.id), true);
						return job.id;
					});
					return jsonResponse({ success: true, jobIds });
				} catch (error) {
					return errorResponse('Could not load the playlist', error);
				}
			},
			/** Takes finished batch jobs off the list, or only `id`. Files stay. */
			DELETE: (req) => {
				const id = new URL(req.url).searchParams.get('id');
				const jobs = jobStore
					.list()
					.filter((job) => job.batch && isIdleJob(job))
					.filter((job) => !id || job.id === id);
				for (const job of jobs) jobStore.delete(job.id);
				return jsonResponse({ success: true, removed: jobs.length });
			},
		},

		/** Stops every batch job that waits or runs. */
		'/api/batch/cancel': {
			POST: async () => {
				const jobs = jobStore
					.list()
					.filter((job) => job.batch && !isIdleJob(job))
					// Waiting ones first, or the next would start in between.
					.sort(
						(a, b) =>
							Number(b.progress.stage === 'queued') -
							Number(a.progress.stage === 'queued'),
					);
				for (const job of jobs) await cancelJob(job);
				return jsonResponse({ success: true });
			},
		},

		'/api/job': {
			POST: async (req) => {
				const body = await readJsonObject(req);
				if (body instanceof Response) return body;
				const {
					soundcloudUrl: requestedSoundcloudUrl,
					skipAutomaticGateFetch,
				} = body;

				if (
					!requestedSoundcloudUrl ||
					typeof requestedSoundcloudUrl !== 'string'
				) {
					return jsonResponse(
						{ error: 'soundcloudUrl is required' },
						{ status: 400 },
					);
				}

				const validation = validateSoundcloudUrl(requestedSoundcloudUrl);
				if (validation !== true) {
					return jsonResponse({ error: validation }, { status: 400 });
				}

				const options = parseJobOptions(
					body,
					availableBrowserModes,
					LIBRARY_DIR !== null,
				);
				if (typeof options === 'string') {
					return jsonResponse({ error: options }, { status: 400 });
				}

				// Before creating a job, which could otherwise be started or cleaned
				// up later with an account it never used.
				if (!soundcloudClient) {
					return jsonResponse({ error: NOT_SIGNED_IN }, { status: 400 });
				}

				let soundcloudUrl: string;
				try {
					soundcloudUrl = await resolveSoundcloudUrl(requestedSoundcloudUrl);
				} catch (error) {
					return jsonResponse({ error: errorMessage(error) }, { status: 400 });
				}
				// The Web UI lists the tracks of a playlist for the user to pick.
				if (isSoundcloudPlaylistUrl(soundcloudUrl)) {
					return jsonResponse(
						{
							error:
								'This is a playlist. Pick a track from it, or send a track link.',
							playlistUrl: soundcloudUrl,
						},
						{ status: 400 },
					);
				}

				const job = jobStore.create(
					soundcloudUrl,
					options.outputFormat ?? 'mp3-320',
					options.destination ?? null,
				);
				jobStore.update(job.id, {
					reviewTags: options.reviewTags,
					...(options.browserMode && { browserMode: options.browserMode }),
				});
				jobStore.updateProgress(
					job.id,
					'fetching_track',
					'Fetching SoundCloud track...',
					5,
				);

				let track: SoundcloudTrack;
				try {
					track = await getSoundcloudClient().getTrack(soundcloudUrl, {
						failFast: true,
					});
				} catch (error) {
					failJob(
						job.id,
						new Error(`Failed to fetch track: ${errorMessage(error)}`, {
							cause: error,
						}),
					);
					return jsonResponse(
						{ jobId: job.id, error: job.error },
						{ status: 400 },
					);
				}

				const {
					available: soundcloudDownloadEnabled,
					warning: soundcloudDownloadWarning,
				} = await checkCreatorDownload(track, soundcloudUrl);
				let gateMissing = 'Gate URL not found';
				const gateUrl = soundcloudDownloadEnabled
					? { url: soundcloudUrl, provider: 'soundcloud' as const }
					: skipAutomaticGateFetch
						? null
						: await extractAndResolveGateUrl(track).catch((error) => {
								gateMissing = errorMessage(error);
								return null;
							});
				jobStore.update(job.id, {
					track: serializeTrack(track),
					gateUrl: gateUrl?.url ?? null,
					defaultMetadata: getDefaultMetadata(track),
					progress: {
						stage: gateUrl ? 'pending' : 'waiting_gate',
						message: gateUrl
							? soundcloudDownloadEnabled
								? 'Creator-enabled SoundCloud download ready'
								: 'Ready to start download'
							: skipAutomaticGateFetch
								? 'Automatic gate lookup skipped - manual input required'
								: `${gateMissing} - manual input required`,
						percent: 10,
					},
				});

				// Unattended jobs start as soon as their source is known.
				const started = Boolean(job.destination && gateUrl);
				if (started) {
					jobQueue.enqueue(job.id, () => runJob(job.id));
				}

				return jsonResponse({
					jobId: job.id,
					soundcloudUrl: job.soundcloudUrl,
					track: job.track,
					gateUrl: job.gateUrl,
					defaultMetadata: job.defaultMetadata,
					outputFormat: job.outputFormat,
					destination: job.destination,
					soundcloudDownloadWarning,
					needsGateUrl: !gateUrl,
					started,
				});
			},
		},

		'/api/job/:id/gate': {
			POST: withJob(async (job, req) => {
				const body = await readJsonObject(req);
				if (body instanceof Response) return body;
				const { gateUrl } = body;

				if (!gateUrl || typeof gateUrl !== 'string') {
					return jsonResponse(
						{ error: 'Gate URL (gateUrl) is required' },
						{ status: 400 },
					);
				}

				const resolved = await resolveGateUrlOrFollow(gateUrl);
				if (!resolved) {
					return jsonResponse(
						{
							error: `No download found behind this link. Use a ${GATE_NAMES}, Bandcamp, direct download or SoundCloud URL, or a page that links to one.`,
						},
						{ status: 400 },
					);
				}

				jobStore.update(job.id, { gateUrl: resolved.url });
				return jsonResponse({ success: true, gateUrl: resolved.url });
			}),
		},

		'/api/job/:id/bandcamp-track': {
			POST: withJob(async (job, req) => {
				if (job.progress.stage !== 'waiting_bandcamp_track') {
					return jsonResponse(
						{ error: 'Job is not waiting for a Bandcamp track selection' },
						{ status: 400 },
					);
				}

				const body = await readJsonObject(req);
				if (body instanceof Response) return body;
				const { trackUrl } = body;

				if (!trackUrl || typeof trackUrl !== 'string') {
					return jsonResponse(
						{ error: 'trackUrl is required' },
						{ status: 400 },
					);
				}

				const match = job.progress.bandcampAlbumTracks?.find(
					(track) => track.url === trackUrl,
				);
				if (!match) {
					return jsonResponse(
						{ error: 'trackUrl is not one of the listed album tracks' },
						{ status: 400 },
					);
				}

				const resolved = jobStore.resolveBandcampTrackSelection(
					job.id,
					match.url,
				);
				if (!resolved) {
					return jsonResponse(
						{ error: 'No pending Bandcamp track selection' },
						{ status: 409 },
					);
				}

				return jsonResponse({
					success: true,
					trackUrl: match.url,
					title: match.title,
				});
			}),
		},

		'/api/job/:id/start': {
			POST: withJob(async (job, req) => {
				// A batch job looks for its gate itself.
				if (!job.gateUrl && !job.batch) {
					return jsonResponse({ error: 'Gate URL not set' }, { status: 400 });
				}

				const { stage } = job.progress;
				if (
					stage !== 'pending' &&
					stage !== 'waiting_gate' &&
					stage !== 'error' &&
					stage !== 'cancelled'
				) {
					return jsonResponse(
						{ error: 'Job is already in progress or completed' },
						{ status: 400 },
					);
				}

				const body = req.body ? await readJsonObject(req) : {};
				if (body instanceof Response) return body;
				let { browserMode } = job;
				if (body.browserMode !== undefined) {
					const parsed = parseBrowserMode(
						body.browserMode,
						availableBrowserModes,
					);
					if (!isBrowserMode(parsed)) {
						return jsonResponse({ error: parsed }, { status: 400 });
					}
					browserMode = parsed;
				}

				// A run that just failed still holds the queue slot while it cleans up.
				await jobQueue.waitForCompletion(job.id);
				if (job.progress.stage !== stage) {
					return jsonResponse(
						{ error: 'The job was cancelled or started meanwhile' },
						{ status: 409 },
					);
				}
				jobStore.update(job.id, {
					browserMode,
					cancelled: false,
					error: null,
					startedByHand: true,
					crashes: 0,
				});
				const queueResult = jobQueue.enqueue(job.id, () => runJob(job.id));

				return jsonResponse({
					success: true,
					queued: queueResult.queued,
					queuePosition: queueResult.position || undefined,
					message: queueResult.queued
						? `Download queued at position ${queueResult.position}`
						: 'Download started',
				});
			}),
		},

		/** Undoes what this job's gate did on SoundCloud, for its track only. */
		'/api/job/:id/soundcloud-cleanup': {
			POST: withJob(async (job, req) => {
				server.timeout(req, 0);
				const result = await getSoundcloudClient().cleanupTrack(
					job.soundcloudUrl,
					job.gateFollows ?? { accountId: null, followed: null },
				);
				return jsonResponse({ success: true, ...result });
			}),
		},

		'/api/job/:id/cancel': {
			POST: withJob(async (job) => {
				if (!(await cancelJob(job))) {
					return jsonResponse(
						{ success: true, message: 'Cancellation is still in progress' },
						{ status: 202 },
					);
				}
				return jsonResponse({ success: true, message: 'Download cancelled' });
			}),
		},

		'/api/job/:id/events': {
			GET: withJob((job) => {
				let stop = () => {};
				const stream = new ReadableStream({
					start(controller) {
						const encoder = new TextEncoder();
						const send = (text: string) =>
							controller.enqueue(encoder.encode(text));
						const report = (progress: JobProgress) => {
							send(`data: ${JSON.stringify(progress)}\n\n`);
							if (!isFinishedStage(progress.stage)) return;
							stop();
							controller.close();
						};
						report(job.progress);
						if (isFinishedStage(job.progress.stage)) return;
						const unsubscribe = jobStore.subscribe(job.id, report);
						// Bun closes a connection that is silent for idleTimeout, and
						// yt-dlp can download for 10 minutes without reporting progress.
						const heartbeat = setInterval(
							() => send(': keepalive\n\n'),
							30_000,
						);
						stop = () => {
							clearInterval(heartbeat);
							unsubscribe();
						};
					},
					cancel: () => stop(),
				});
				return new Response(stream, {
					headers: {
						'Content-Type': 'text/event-stream',
						'Cache-Control': 'no-cache',
						Connection: 'keep-alive',
					},
				});
			}),
		},

		'/api/job/:id': {
			GET: withJob(async (job) =>
				jsonResponse({
					id: job.id,
					soundcloudUrl: job.soundcloudUrl,
					gateUrl: job.gateUrl,
					bandcampAlbumTracks: job.progress.bandcampAlbumTracks ?? null,
					track: job.track,
					defaultMetadata: job.defaultMetadata,
					existingMetadata: job.existingMetadata,
					outputFormat: job.outputFormat,
					browserMode: job.browserMode,
					destination: job.destination,
					libraryFilename: job.libraryFilename,
					progress: job.progress,
					downloadFilename: job.downloadFilename,
					outputFilename: job.outputFilename,
					fileSize: await downloadedFileSize(
						job.outputFilename || job.downloadFilename,
					),
					sourceIsLossless: job.sourceIsLossless,
					hasArtwork: job.artwork !== null,
					hasExistingArtwork: job.existingArtwork !== null,
					error: job.error,
				}),
			),
		},

		'/api/job/:id/artwork': {
			GET: withJob((job) =>
				artworkResponse(job.artwork, 'Artwork not available'),
			),
		},

		'/api/job/:id/existing-artwork': {
			GET: withJob((job) =>
				artworkResponse(job.existingArtwork, 'Existing artwork not available'),
			),
		},

		'/api/job/:id/metadata': {
			POST: withJob(async (job, req) => {
				if (!isWaitingForTags(job)) return notWaitingForTags();

				// A long conversion outlasts idleTimeout.
				server.timeout(req, 0);
				const form = await readTagForm(job, req);
				if (form instanceof Response) return form;
				const { metadata, preserveMetadata, nameAsArtistTitle, customArtwork } =
					form;

				const sourceFilename = job.outputFilename || job.downloadFilename;
				if (!sourceFilename) return noDownloadedFile();

				if (preserveMetadata && !isMp3Format(sourceFilename)) {
					return jsonResponse(
						{
							error: 'Existing metadata can only be preserved for MP3 files',
						},
						{ status: 400 },
					);
				}

				const artwork =
					customArtwork ||
					job.artwork ||
					(job.destination ? job.existingArtwork : null);

				// A concurrent submit or cancel may have won while the body was read.
				if (!isWaitingForTags(job)) return notWaitingForTags();
				jobStore.update(job.id, { tagsSubmitted: true });

				if (job.destination) {
					jobStore.updateProgress(
						job.id,
						'processing_audio',
						'Writing tags...',
						95,
					);
					void finishUnattendedJob(job, metadata, {
						preserveMetadata,
						nameAsArtistTitle,
						artwork,
					}).catch((error) => {
						if (jobStore.isCancelled(job.id)) return;
						failJob(job.id, error);
					});
					return jsonResponse({ success: true });
				}

				let outputFilename = '';
				try {
					outputFilename = await finalizeJobFile(job, metadata, {
						preserveMetadata,
						nameAsArtistTitle,
						artwork,
					});
				} catch (error) {
					// Let the Web UI retry after a failed conversion.
					if (!jobStore.isCancelled(job.id)) {
						jobStore.update(job.id, { tagsSubmitted: false });
						jobStore.updateProgress(
							job.id,
							'ready',
							'Ready for metadata editing',
							100,
						);
						throw error;
					}
				}
				if (jobStore.isCancelled(job.id)) {
					await cleanupCancelledJobDownloads(job.id, false);
					return jsonResponse({ error: 'Download cancelled' }, { status: 409 });
				}

				jobStore.updateProgress(
					job.id,
					'ready',
					job.outputFormat === 'original'
						? 'Original file ready'
						: preserveMetadata
							? 'Existing MP3 metadata preserved'
							: 'Audio processing complete',
					100,
				);

				return jsonResponse({
					success: true,
					outputFilename,
					fileSize: await downloadedFileSize(outputFilename),
				});
			}),
		},

		/** What the server would make of the tags, without changing the job. */
		'/api/job/:id/metadata/preview': {
			POST: withJob(async (job, req) => {
				const form = await readTagForm(job, req);
				if (form instanceof Response) return form;
				if (!isWaitingForTags(job)) return notWaitingForTags();
				const sourceFilename = job.outputFilename || job.downloadFilename;
				if (!sourceFilename) return noDownloadedFile();
				return jsonResponse({
					cleanedMetadata: cleanEditedMetadata(form.metadata),
					filename: predictFilename(
						job,
						sourceFilename,
						form.metadata,
						form.nameAsArtistTitle,
					),
				});
			}),
		},

		/** Moves a finished Web UI download into the music library. */
		'/api/job/:id/library': {
			POST: withJob(async (job) => {
				if (!LIBRARY_DIR) {
					return jsonResponse(
						{ error: 'SC_GATE_DL_LIBRARY_DIR is not set on the server' },
						{ status: 400 },
					);
				}
				// The answer to an earlier save may have been lost.
				if (!job.destination && job.libraryFilename) {
					return jsonResponse({
						success: true,
						libraryFilename: job.libraryFilename,
					});
				}
				const { outputFilename, downloadFilename } = job;
				const filename = outputFilename || downloadFilename;
				if (
					job.destination ||
					job.progress.stage !== 'ready' ||
					!(job.tagsSubmitted || job.outputFormat === 'original') ||
					!filename
				) {
					return jsonResponse(
						{ error: 'Job has no finished file to save' },
						{ status: 409 },
					);
				}
				// Claimed first, so a second request cannot move it again.
				jobStore.update(job.id, {
					outputFilename: null,
					downloadFilename: null,
				});
				try {
					const libraryFilename = await moveIntoLibrary(
						join('./downloads', filename),
						LIBRARY_DIR,
					);
					jobStore.update(job.id, { libraryFilename });
					return jsonResponse({ success: true, libraryFilename });
				} catch (error) {
					if (jobStore.isCancelled(job.id)) {
						// The cancellation cleaned up without this file.
						await rm(join('./downloads', filename), { force: true });
					} else {
						jobStore.update(job.id, { outputFilename, downloadFilename });
					}
					return errorResponse(
						"Could not save to the server's music folder",
						error,
						500,
					);
				}
			}),
		},

		'/api/job/:id/file': {
			GET: withJob((job, req) => {
				const filename = job.outputFilename || job.downloadFilename;
				if (!filename) {
					return jsonResponse({ error: 'No file available' }, { status: 404 });
				}

				const filePath = join('./downloads', filename);
				const file = Bun.file(filePath);
				const body = DELETE_AFTER_DOWNLOAD
					? streamWithSuccessfulDownloadCleanup(
							file.stream(),
							async () => {
								await rm(filePath, { force: true });
								const current = jobStore.get(job.id);
								if (
									current?.outputFilename === filename ||
									current?.downloadFilename === filename
								) {
									jobStore.update(job.id, {
										outputFilename: null,
										downloadFilename: null,
									});
								}
								console.log(
									`Deleted downloaded file after transfer: ${filename}`,
								);
							},
							req.signal,
						)
					: file;

				return new Response(body, {
					headers: {
						'Content-Type': file.type || 'application/octet-stream',
						'Content-Disposition': attachmentContentDisposition(filename),
					},
				});
			}),
		},
	}),
});

async function shutdown(signal: string): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	queueFile.close({ stopped: true });
	console.log(`Received ${signal}, closing active browsers...`);
	// A browser that is still starting or hangs must not keep the server up.
	await Promise.race([closeAllDownloaders(), Bun.sleep(10_000)]);
	process.exit(0);
}

// A stray browser promise, such as one for a page closed mid-step, must not
// end every other download with it.
process.on('unhandledRejection', (reason) => {
	console.error('Unhandled rejection, still running:', reason);
});
// An exception outside a request leaves the server in an unknown state. Note
// why, so the Web UI can say so after the service restarts it.
process.on('uncaughtException', (error) => {
	console.error('The server crashed:', error);
	writeCrashReport(error);
	queueFile.close({ stopped: false });
	process.exit(1);
});

process.on('SIGINT', () => {
	void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
	void shutdown('SIGTERM');
});

console.log(`Server is running on ${server.url}`);
