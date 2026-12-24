import { AsyncLocalStorage } from 'node:async_hooks';
import { cp, mkdir, rm, stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { SoundcloudTrack } from 'soundcloud.ts';
import { apiPortFromEnv } from './apiPort';
import { hasZipSignature, resolveDownloadedAudio } from './archiveAudio';
import { ArtistfyDownloader } from './artistfy';
import { AudioProcessor, outputBitrateFromEnv } from './audioProcessor';
import { BackyardmixDownloader } from './backyardmix';
import type { BandcampGateOptions } from './bandcampGate';
import { isListedInQueue, parseBatchRequest, toQueueItem } from './batch';
import { isXvfbSupported } from './browserLaunch';
import { attachmentContentDisposition } from './contentDisposition';
import { takeCrashReport, writeCrashReport } from './crashReport';
import { DirectDownloader } from './directDownload';
import { cleanupCancelledDownloadArtifacts } from './downloadCleanup';
import { DownloadgaterDownloader } from './downloadgater';
import {
	DownloadHistory,
	type HistoryEntry,
	historyEnabledFromEnv,
} from './downloadHistory';
import { renameDownloadFileExclusive } from './downloadRename';
import {
	deleteAfterDownloadEnabled,
	streamWithSuccessfulDownloadCleanup,
} from './downloadRetention';
import { DroploudDownloader } from './droploud';
import { resolveGateIdentityEnv, setEnvValues } from './envFile';
import { FangateDownloader } from './fangate';
import { FeedSignInError, parseFeedQuery, readFeed } from './feed';
import { findFirefox, firefoxDisabled } from './firefoxLogin';
import { addGateFollows, type GateFollows } from './gateFollows';
import { GaterushDownloader } from './gaterush';
import {
	checkSoundcloudLogin,
	checkSpotifyCookies,
	type LoginProvider,
	runGuidedLogin,
} from './guidedLogin';
import { HypedditDownloader } from './hypeddit';
import { HypedditHttpDownloader } from './hypedditHttp';
import {
	parseBrowserMode,
	parseUnattendedJobOptions,
	reviewTagsFromEnv,
} from './jobOptions';
import { JobQueue } from './jobQueue';
import { isIdleJob, jobStore } from './jobStore';
import { libraryDirFromEnv, moveIntoLibrary } from './libraryDestination';
import {
	checkManagedLogin,
	forgetManagedLogin,
	MANAGED_NOT_SIGNED_IN,
	managedLogin,
} from './managedAccount';
import { MypresskitDownloader } from './mypresskit';
import { PumpyoursoundDownloader } from './pumpyoursound';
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
	isForbiddenCrossOriginRequest,
	isSoundcloudPageRequest,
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
import {
	FIREFOX_MISSING_WARNING,
	soundcloudSessionFromFirefox,
} from './soundcloudLogin';
import { StillhypeDownloader } from './stillhype';
import { cleanMetadataFields } from './tagCleanup';
import {
	type StreamCredentials,
	TrackStreamError,
	TrackStreams,
} from './trackStream';
import {
	type BrowserMode,
	type GateConfig,
	isBrowserMode,
	isJobDestination,
	isOutputFormat,
	type Job,
	type Metadata,
	OUTPUT_FORMATS,
	type OutputFormat,
	type ProgressCallback,
} from './types';
import { createVersionChecker } from './updateCheck';
import {
	artistTitleFilename,
	extractAndResolveGateUrl,
	getDefaultMetadata,
	getFfmpegBin,
	getFfprobeBin,
	isMp3Format,
	resolveGateUrlOrFollow,
	resolveSoundcloudUrl,
	validateGateUrl,
	validateSoundcloudUrl,
} from './utils';
import { YtDlpDownloader, type YtDlpDownloadOptions } from './ytdlp';

const ffmpegBin = await getFfmpegBin();
const ffprobeBin = await getFfprobeBin();

const SHARED_BROWSER_DATA = './browser-data';
// Job profiles are copies of the logged-in session; drop any a crash left behind.
await rm(join(SHARED_BROWSER_DATA, 'jobs'), { recursive: true, force: true });

function getRequiredEnv(name: string): string {
	const value = process.env[name];
	if (!value) {
		throw new Error(`${name} is required. Please set it in your .env file.`);
	}
	return value;
}

function getOptionalEnv(name: string): string | undefined {
	return process.env[name] || undefined;
}

if (getRequiredEnv('SC_COMMENT').trim().length < 2) {
	throw new Error(
		'SC_COMMENT must be at least 2 characters (Droploud disables Connect otherwise).',
	);
}
// Renames legacy keys in .env once. The gates read the values when they run,
// so changes saved in the Web UI's Settings apply to the next download.
await resolveGateIdentityEnv();

/** Name, email and comment for the gates, as they are set right now. */
function gateDetails(): { name?: string; email?: string; comment: string } {
	const env = process.env;
	return {
		name: env.GATE_NAME || env.HYPEDDIT_NAME || undefined,
		email: env.GATE_EMAIL || env.HYPEDDIT_EMAIL || undefined,
		comment: env.SC_COMMENT ?? '',
	};
}
const BROWSER_VIEW_URL = getOptionalEnv('BROWSER_VIEW_URL');
const DELETE_AFTER_DOWNLOAD = deleteAfterDownloadEnabled(
	process.env.SC_GATE_DL_DELETE_AFTER_DOWNLOAD,
);
const LIBRARY_DIR = libraryDirFromEnv();
const API_PORT = apiPortFromEnv();
const serverVersion = createVersionChecker();
// Start the first check now, so the Web UI's first request rarely waits for it.
void serverVersion();
/** Web UI jobs stop for tags unless `SC_GATE_DL_REVIEW_TAGS=false`. */
const REVIEW_TAGS = reviewTagsFromEnv();
/** Initialize logins runs one at a time; see its route. */
let loginsInitializing = false;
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
			console.warn('Streaming without your account:', errorText(error));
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
	outputBitrateFromEnv(),
);
const availableBrowserModes: BrowserMode[] = isXvfbSupported()
	? ['headless', 'xvfb', 'headed']
	: ['headless', 'headed'];

async function renameDownloadFile(
	jobId: string,
	currentFilename: string,
	desiredFilename: string,
): Promise<string> {
	return renameDownloadFileExclusive({
		downloadsDir: './downloads',
		jobId,
		currentFilename,
		desiredFilename,
		isOwnedByOtherJob: (filename, excludeJobId) =>
			jobStore.isFilenameOwnedByOtherJob(filename, excludeJobId),
		claimFilenames: (id, filename) => {
			jobStore.update(id, {
				outputFilename: filename,
				downloadFilename: filename,
			});
		},
	});
}

type Artwork = { buffer: ArrayBuffer; fileName: string };

function jobArtwork(job: Job): Artwork | null {
	return job.artworkBuffer && job.artworkFileName
		? { buffer: job.artworkBuffer, fileName: job.artworkFileName }
		: null;
}

function existingJobArtwork(job: Job): Artwork | null {
	return job.existingArtworkBuffer && job.existingArtworkFileName
		? {
				buffer: job.existingArtworkBuffer,
				fileName: job.existingArtworkFileName,
			}
		: null;
}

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
	if (job.outputFormat === 'original' || options.preserveMetadata) {
		if (options.nameAsArtistTitle) {
			outputFilename = await renameDownloadFile(
				job.id,
				sourceFilename,
				artistTitleFilename(
					metadata.artist,
					metadata.title,
					extname(sourceFilename) || '.mp3',
				),
			);
		}
	} else {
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
			},
		);
		outputFilename = basename(outputPath);
		// Conversion may have deleted the source, so point the job at the new
		// file before the rename that can still fail.
		jobStore.update(job.id, {
			outputFilename,
			downloadFilename: outputFilename,
		});
		if (options.nameAsArtistTitle) {
			outputFilename = await renameDownloadFile(
				job.id,
				outputFilename,
				artistTitleFilename(
					metadata.artist,
					metadata.title,
					extname(outputFilename),
				),
			);
		}
	}

	jobStore.update(job.id, {
		outputFilename,
		downloadFilename: outputFilename,
	});
	return outputFilename;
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
		artwork: jobArtwork(job) ?? existingJobArtwork(job),
	},
): Promise<void> {
	try {
		const filename = await finalizeJobFile(job, metadata, options);
		if (jobStore.isCancelled(job.id)) {
			throw new Error('Download cancelled');
		}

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
			'Saving to library...',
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
		jobStore.updateProgress(job.id, 'ready', 'Saved to library', 100);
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

type AnyDownloader = {
	close(): Promise<void>;
};

type BrowserGateDownloader = AnyDownloader & {
	setProgressCallback(callback: ProgressCallback): void;
	initialize(): Promise<void>;
	downloadAudio(
		url: string,
		options?: BandcampGateOptions,
	): Promise<string | null>;
};

/** Gates that run in a browser: display label and downloader class. */
const BROWSER_GATES = {
	droploud: ['Droploud', DroploudDownloader],
	gaterush: ['GateRush', GaterushDownloader],
	downloadgater: ['DownloadGater', DownloadgaterDownloader],
	stillhype: ['StillHype', StillhypeDownloader],
	pumpyoursound: ['PumpYourSound', PumpyoursoundDownloader],
	mypresskit: ['MyPressKit', MypresskitDownloader],
	fangate: ['Fangate', FangateDownloader],
	backyardmix: ['Backyard Mix', BackyardmixDownloader],
	artistfy: ['Artistfy', ArtistfyDownloader],
} satisfies Record<
	string,
	[string, new (config: GateConfig) => BrowserGateDownloader]
>;

function isBrowserGateProvider(
	provider: string,
): provider is keyof typeof BROWSER_GATES {
	return Object.hasOwn(BROWSER_GATES, provider);
}

/** Per-job browser handles so concurrent jobs cannot close each other. */
const activeDownloaders = new Map<string, AnyDownloader>();
/** Job-scoped Chromium profiles under ./browser-data/jobs/<jobId>. */
const jobProfileDirs = new Map<string, string>();
/** In-flight close+profile cleanup so SIGINT cannot delete a profile mid-close. */
const closingJobs = new Map<string, Promise<void>>();
/** Share cleanup between a timed-out endpoint and eventual task completion. */
const cancelledDownloadCleanups = new Map<string, Promise<void>>();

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
		jobStore.setError(
			jobId,
			error instanceof Error ? error.message : 'Download queue task failed',
		);
	},
});

/**
 * Job profiles start empty, which drops the SoundCloud session from Initialize
 * Logins (stored in ./browser-data). Seed each job dir from that shared profile
 * so OAuth still sees a logged-in session while jobs stay isolated.
 */
async function prepareJobUserDataDir(jobId: string): Promise<string> {
	const userDataDir = join(SHARED_BROWSER_DATA, 'jobs', jobId);
	await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
	await mkdir(userDataDir, { recursive: true });

	const sharedDefault = join(SHARED_BROWSER_DATA, 'Default');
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
	} catch {
		// No shared profile yet — soundcloud-cookies.json injection still applies.
	}

	return userDataDir;
}

async function closeJobDownloader(jobId: string): Promise<void> {
	const existing = closingJobs.get(jobId);
	if (existing) return existing;

	const downloader = activeDownloaders.get(jobId);
	const profileDir = jobProfileDirs.get(jobId);
	activeDownloaders.delete(jobId);
	jobProfileDirs.delete(jobId);

	const closing = (async () => {
		await downloader?.close().catch(() => {});
		if (profileDir) {
			await rm(profileDir, { recursive: true, force: true }).catch(() => {});
		}
	})();
	closingJobs.set(jobId, closing);
	await closing.finally(() => closingJobs.delete(jobId));
}

async function closeAllDownloaders(): Promise<void> {
	const ids = new Set([
		...activeDownloaders.keys(),
		...jobProfileDirs.keys(),
		...closingJobs.keys(),
	]);
	await Promise.all([...ids].map((id) => closeJobDownloader(id)));
}

async function cleanupCancelledJobDownloads(
	jobId: string,
	sweepIncomplete = true,
): Promise<void> {
	const existing = cancelledDownloadCleanups.get(jobId);
	if (existing) return existing;
	const cleanup = (async () => {
		const job = jobStore.get(jobId);
		const removed = await cleanupCancelledDownloadArtifacts({
			filenames: [job?.downloadFilename, job?.outputFilename],
			sweepIncomplete,
		});
		if (removed.length > 0) {
			console.log(
				`Removed cancelled download artifacts: ${removed.join(', ')}`,
			);
		}
		if (job?.downloadFilename || job?.outputFilename) {
			jobStore.update(jobId, {
				downloadFilename: null,
				outputFilename: null,
			});
		}
	})();
	cancelledDownloadCleanups.set(jobId, cleanup);
	return cleanup;
}

function serializeTrack(track: SoundcloudTrack): Job['track'] {
	return {
		title: track.title,
		artworkUrl: track.artwork_url || null,
		purchaseUrl: track.purchase_url ?? undefined,
		description: track.description ?? undefined,
		user: {
			username: track.user.username,
			fullName: track.user.full_name ?? undefined,
			avatarUrl: track.user.avatar_url,
		},
		publisherMetadata: track.publisher_metadata
			? {
					artist: track.publisher_metadata.artist ?? undefined,
					albumTitle: track.publisher_metadata.album_title ?? undefined,
				}
			: undefined,
		genre: track.genre ?? undefined,
	};
}

/** Sources fetched without touching the SoundCloud account. */
const BROWSERLESS_PROVIDERS = new Set(['bandcamp', 'soundcloud', 'direct']);

/**
 * The account each job's gates ran on and the users they made it follow,
 * across every attempt. `followed` is null when an attempt could not tell.
 * Undoing one track uses it, so it never unfollows what the user or another
 * gate followed.
 */
const gateFollowsOfJob = new Map<string, GateFollows>();

/** The account's followings, or null when SoundCloud does not answer within 15 s. */
async function readFollowings(): Promise<AccountFollowings | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const followings = await Promise.race([
		getSoundcloudClient()
			.followings()
			.catch((error) => {
				console.warn(
					'Could not read the SoundCloud followings:',
					errorText(error),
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
	gateFollowsOfJob.set(
		jobId,
		addGateFollows(gateFollowsOfJob.get(jobId), before, after),
	);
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
		: ((await extractAndResolveGateUrl(track))?.url ??
			(job.streamFallback ? job.soundcloudUrl : null));
	if (jobStore.isCancelled(job.id)) return false;
	if (!gateUrl) {
		jobStore.updateProgress(job.id, 'waiting_gate', 'No gate link found', 10);
		return false;
	}
	jobStore.update(job.id, { gateUrl });
	return true;
}

async function runJob(jobId: string): Promise<void> {
	const job = jobStore.get(jobId);
	if (job?.batch && !job.gateUrl && !(await findBatchJobGate(job))) return;
	await runDownloadProcess(jobId);
}

async function runDownloadProcess(jobId: string): Promise<void> {
	const job = jobStore.get(jobId);
	if (!job?.gateUrl) return;

	const throwIfCancelled = () => {
		if (jobStore.isCancelled(jobId)) {
			throw new Error('Download cancelled');
		}
	};
	/** Set once a browser gate is about to run, until its follows are recorded. */
	let gateBaseline: AccountFollowings | null | undefined;
	const finishGateAttempt = async () => {
		if (gateBaseline === undefined) return;
		const before = gateBaseline;
		gateBaseline = undefined;
		await recordGateFollows(jobId, before);
	};

	try {
		throwIfCancelled();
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
		throwIfCancelled();
		if (!resolved) {
			jobStore.setError(jobId, 'Unsupported gate URL');
			return;
		}
		if (resolved.url !== job.gateUrl) {
			jobStore.update(jobId, { gateUrl: resolved.url });
		}
		const { url: downloadSourceUrl, provider } = resolved;
		// Read before a gate follows anyone; it ran while the link resolved.
		if (!BROWSERLESS_PROVIDERS.has(provider)) {
			gateBaseline = await baseline;
			throwIfCancelled();
		}

		const emitProgress = (
			stage: Job['progress']['stage'],
			message: string,
			percent: number,
			extra?: Partial<Job['progress']>,
		) => {
			if (jobStore.isCancelled(jobId)) return;
			let stagePercent = percent;
			if (stage === 'downloading') {
				if (
					extra?.downloadBytes !== undefined &&
					extra.totalBytes !== undefined &&
					extra.totalBytes > 0
				) {
					stagePercent = Math.min(
						100,
						Math.max(0, (extra.downloadBytes / extra.totalBytes) * 100),
					);
				}
			}
			jobStore.updateProgress(jobId, stage, message, stagePercent, extra);
		};

		const gateConfigBase = {
			...gateDetails(),
			browserMode: job.browserMode,
		};

		const prepareBrowserConfig = async () => {
			throwIfCancelled();
			const userDataDir = await prepareJobUserDataDir(jobId);
			jobProfileDirs.set(jobId, userDataDir);
			if (jobStore.isCancelled(jobId)) {
				jobProfileDirs.delete(jobId);
				await rm(userDataDir, { recursive: true, force: true });
				throw new Error('Download cancelled');
			}
			return { ...gateConfigBase, userDataDir };
		};

		const selectBandcampTrack =
			(
				browserless: boolean,
			): NonNullable<YtDlpDownloadOptions['onAlbumMatchFailed']> =>
			async (error) => {
				throwIfCancelled();
				jobStore.update(jobId, {
					bandcampAlbumTracks: error.tracks,
					error: null,
				});
				const message = error.matchTitle
					? `Could not match “${error.matchTitle}” — pick a Bandcamp track`
					: 'Pick a track from the Bandcamp album';
				jobStore.updateProgress(jobId, 'waiting_bandcamp_track', message, 45, {
					browserless,
					bandcampAlbumTracks: error.tracks,
				});
				const selectedUrl = await jobStore.waitForBandcampTrackSelection(jobId);
				throwIfCancelled();
				if (!selectedUrl) {
					throw new Error('Download cancelled');
				}
				jobStore.update(jobId, { bandcampAlbumTracks: null });
				jobStore.updateProgress(
					jobId,
					'handling_gates',
					'Resolving selected Bandcamp track...',
					0,
					{ browserless },
				);
				return selectedUrl;
			};

		let downloadFilename: string | null = null;

		if (provider === 'bandcamp' || provider === 'soundcloud') {
			const sourceLabel = provider === 'bandcamp' ? 'Bandcamp' : 'SoundCloud';
			jobStore.updateProgress(
				jobId,
				provider === 'bandcamp' ? 'handling_gates' : 'downloading',
				provider === 'bandcamp'
					? 'Resolving Bandcamp track...'
					: 'Downloading from SoundCloud via yt-dlp...',
				0,
				{ browserless: true },
			);
			const ytDlpDownloader = new YtDlpDownloader(sourceLabel);
			activeDownloaders.set(jobId, ytDlpDownloader);
			ytDlpDownloader.setProgressCallback(emitProgress);
			downloadFilename = await ytDlpDownloader.downloadAudio(
				downloadSourceUrl,
				{
					matchTitle: job.track?.title,
					onAlbumMatchFailed: job.batch ? undefined : selectBandcampTrack(true),
				},
			);
			throwIfCancelled();
		} else if (isBrowserGateProvider(provider)) {
			const [label, Downloader] = BROWSER_GATES[provider];
			jobStore.updateProgress(
				jobId,
				'initializing_browser',
				`Launching browser for ${label}...`,
				10,
			);
			const downloader = new Downloader(await prepareBrowserConfig());
			activeDownloaders.set(jobId, downloader);
			downloader.setProgressCallback(emitProgress);
			await downloader.initialize();
			throwIfCancelled();
			jobStore.updateProgress(
				jobId,
				'handling_gates',
				`Processing ${label} gates...`,
				25,
				{ browserActive: job.browserMode === 'headed' },
			);
			downloadFilename = await downloader.downloadAudio(downloadSourceUrl, {
				matchTitle: job.track?.title,
				onAlbumMatchFailed: job.batch ? undefined : selectBandcampTrack(false),
			});
			throwIfCancelled();
		} else if (provider === 'direct') {
			jobStore.updateProgress(
				jobId,
				'downloading',
				'Downloading direct file...',
				0,
				{ browserless: true },
			);
			const directDownloader = new DirectDownloader();
			activeDownloaders.set(jobId, directDownloader);
			directDownloader.setProgressCallback(emitProgress);
			downloadFilename =
				await directDownloader.downloadAudio(downloadSourceUrl);
			throwIfCancelled();
		} else {
			// Hypeddit: always try plain HTTP first (email + social skip gates).
			jobStore.updateProgress(
				jobId,
				'handling_gates',
				'Trying browserless Hypeddit download...',
				15,
			);
			const httpDownloader = new HypedditHttpDownloader(
				gateConfigBase,
				emitProgress,
			);
			activeDownloaders.set(jobId, httpDownloader);
			downloadFilename = await httpDownloader.tryDownload(downloadSourceUrl);
			throwIfCancelled();

			// Always try HTTP first. Fall back to the browser (headless or
			// headful per job setting) when the gate needs real verification
			// (e.g. Spotify).
			if (!downloadFilename) {
				jobStore.updateProgress(
					jobId,
					'initializing_browser',
					'Launching browser for Hypeddit...',
					10,
				);

				const hypedditDownloader = new HypedditDownloader(
					await prepareBrowserConfig(),
				);
				activeDownloaders.set(jobId, hypedditDownloader);
				hypedditDownloader.setProgressCallback(emitProgress);
				await hypedditDownloader.initialize();
				throwIfCancelled();

				jobStore.updateProgress(
					jobId,
					'handling_gates',
					'Processing Hypeddit gates...',
					25,
					{ browserActive: job.browserMode === 'headed' },
				);

				downloadFilename = await hypedditDownloader.downloadAudio(
					downloadSourceUrl,
					{
						matchTitle: job.track?.title,
						onAlbumMatchFailed: job.batch
							? undefined
							: selectBandcampTrack(false),
					},
				);
				throwIfCancelled();
			}
		}

		// Before the job reports how the gate ended: once it does, the user may
		// follow someone, and that must not count as the gate's.
		await finishGateAttempt();

		if (jobStore.isCancelled(jobId)) {
			return;
		}

		if (!downloadFilename) {
			jobStore.setError(jobId, 'Download failed - no file received');
			return;
		}

		// A new attempt must not use the output of an earlier one.
		jobStore.update(jobId, {
			downloadFilename,
			outputFilename: null,
			libraryFilename: null,
			tagsSubmitted: false,
		});
		const downloadedPath = join('./downloads', downloadFilename);
		const signature = new Uint8Array(
			await Bun.file(downloadedPath).slice(0, 4).arrayBuffer(),
		);
		if (hasZipSignature(signature)) {
			jobStore.updateProgress(
				jobId,
				'processing_audio',
				'Extracting audio from ZIP...',
				85,
			);
		}
		downloadFilename = await resolveDownloadedAudio(downloadFilename);
		jobStore.update(jobId, { downloadFilename });
		throwIfCancelled();
		// The Web UI needs it to preview the output name and warn about FLAC.
		if (job.outputFormat !== 'original') {
			const sourceIsLossless = await audioProcessor.isLosslessAudio(
				join('./downloads', downloadFilename),
			);
			jobStore.update(jobId, { sourceIsLossless });
		}

		if (job.outputFormat === 'original') {
			jobStore.update(jobId, { outputFilename: downloadFilename });
			if (job.destination) {
				await finishOrReviewUnattendedJob(job);
				return;
			}
			jobStore.updateProgress(jobId, 'ready', 'Original file ready', 100);
			return;
		}

		if (isMp3Format(downloadFilename)) {
			const downloadedPath = join('./downloads', downloadFilename);
			const existingMetadata =
				await audioProcessor.readMp3Metadata(downloadedPath);
			const existingArtwork =
				await audioProcessor.extractCoverArt(downloadedPath);
			jobStore.update(jobId, {
				existingMetadata: existingMetadata ?? {},
				existingArtworkBuffer: existingArtwork?.buffer ?? null,
				existingArtworkFileName: existingArtwork?.fileName ?? null,
			});
		} else {
			jobStore.update(jobId, {
				existingMetadata: null,
				existingArtworkBuffer: null,
				existingArtworkFileName: null,
			});
		}

		throwIfCancelled();

		jobStore.updateProgress(
			jobId,
			'processing_audio',
			'Fetching artwork...',
			90,
		);

		const artworkFetchUrl = job.track?.artworkUrl || job.track?.user.avatarUrl;
		if (artworkFetchUrl) {
			try {
				const artwork =
					await getSoundcloudClient().fetchArtwork(artworkFetchUrl);
				jobStore.update(jobId, {
					artworkBuffer: artwork.buffer,
					artworkFileName: artwork.fileName,
				});
			} catch (error) {
				console.warn(
					`Failed to fetch artwork: ${error instanceof Error ? error.message : String(error)}`,
				);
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
		if (jobStore.isCancelled(jobId)) {
			// The cancel endpoint publishes the terminal state after this task has
			// released the serial queue slot.
			return;
		}
		const message =
			error instanceof Error ? error.message : 'Unknown error occurred';
		jobStore.setError(jobId, message);
	} finally {
		await finishGateAttempt();
		await closeJobDownloader(jobId);
		if (jobStore.isCancelled(jobId)) {
			await cleanupCancelledJobDownloads(jobId);
		}
	}
}

// Finished jobs hold artwork buffers; free them after a day of inactivity.
const JOB_RETENTION_MS = 24 * 60 * 60 * 1000;
setInterval(
	() => {
		jobStore.cleanup(JOB_RETENTION_MS);
		for (const jobId of gateFollowsOfJob.keys()) {
			if (!jobStore.get(jobId)) gateFollowsOfJob.delete(jobId);
		}
	},
	60 * 60 * 1000,
).unref();

/** A finished job as History lists it; lookups that never found a track are left out. */
function historyEntry(job: Job): HistoryEntry | null {
	const stage = job.progress.stage;
	if (
		!job.track ||
		(stage !== 'ready' && stage !== 'error' && stage !== 'cancelled')
	) {
		return null;
	}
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
	if (!historyEnabledFromEnv()) return;
	const entry = historyEntry(job);
	if (!entry) return;
	downloadHistory.add(entry).catch((error) => {
		console.error('Could not save the download history:', error);
	});
});

/** Settings and sign-ins answer the Web UI and scripts, not SoundCloud's pages. */
function webUiOnly<R extends Request>(
	handler: (req: R) => Response | Promise<Response>,
): (req: R) => Response | Promise<Response> {
	return (req) =>
		isSoundcloudPageRequest(req)
			? jsonResponse({ error: 'Origin not allowed' }, { status: 403 })
			: handler(req);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

const requestAls = new AsyncLocalStorage<Request>();

function corsHeaders(): Record<string, string> {
	const req = requestAls.getStore();
	const origin = req?.headers.get('Origin');
	const headers: Record<string, string> = {
		'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
		'Access-Control-Allow-Headers':
			'Content-Type, Authorization, Access-Control-Request-Private-Network',
		// Chrome Private Network Access: allow soundcloud.com → localhost:3000 (userscript)
		'Access-Control-Allow-Private-Network': 'true',
		Vary: 'Origin',
	};
	if (origin && req && isAllowedCorsOrigin(req.url, origin)) {
		headers['Access-Control-Allow-Origin'] = origin;
	}
	return headers;
}

function jsonResponse(data: unknown, options?: { status?: number }): Response {
	return Response.json(data, {
		status: options?.status || 200,
		headers: corsHeaders(),
	});
}

function fileResponse(
	body: BodyInit | null,
	headers: Record<string, string>,
): Response {
	return new Response(body, {
		headers: { ...corsHeaders(), ...headers },
	});
}

function sseResponse(stream: ReadableStream): Response {
	return new Response(stream, {
		headers: {
			...corsHeaders(),
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache',
			Connection: 'keep-alive',
		},
	});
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

function wrapRouteHandler(handler: RouteHandler): RouteHandler {
	return (req) =>
		requestAls.run(req, () =>
			isForbiddenCrossOriginRequest(req)
				? jsonResponse({ error: 'Origin not allowed' }, { status: 403 })
				: handler(req),
		);
}

function wrapRoutes<Path extends string>(
	routes: Bun.Serve.Routes<undefined, Path>,
): Bun.Serve.Routes<undefined, Path> {
	const wrapped: Record<string, unknown> = {};
	for (const [path, handler] of Object.entries(routes)) {
		if (typeof handler === 'function') {
			wrapped[path] = wrapRouteHandler(handler as RouteHandler);
		} else if (handler && typeof handler === 'object') {
			const methodHandlers: Record<string, unknown> = {};
			for (const [method, fn] of Object.entries(
				handler as Record<string, unknown>,
			)) {
				methodHandlers[method] =
					typeof fn === 'function' ? wrapRouteHandler(fn as RouteHandler) : fn;
			}
			wrapped[path] = methodHandlers;
		} else {
			wrapped[path] = handler;
		}
	}
	return wrapped as Bun.Serve.Routes<undefined, Path>;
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
		const response = await trackStreams.respond(requested, req);
		for (const [name, value] of Object.entries(corsHeaders())) {
			response.headers.set(name, value);
		}
		return response;
	} catch (error) {
		return jsonResponse(
			{ error: errorText(error) },
			{ status: error instanceof TrackStreamError ? error.status : 502 },
		);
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
		await cleanupCancelledJobDownloads(job.id, false);
		jobQueue.releaseActive(job.id);
		return true;
	}

	jobStore.requestCancellation(job.id);
	const teardown = (async () => {
		// The task owns the shared downloads directory until its final cleanup
		// completes. JobQueue advances automatically when this resolves.
		await closeJobDownloader(job.id);
		await jobQueue.waitForCompletion(job.id);
		jobStore.cancel(job.id, 'Download cancelled');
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

async function setJobGateUrl(
	req: Request & { params: { id: string } },
): Promise<Response> {
	try {
		const jobId = req.params.id;
		const job = jobStore.get(jobId);

		if (!job) {
			return jsonResponse({ error: 'Job not found' }, { status: 404 });
		}

		const body = await readJsonObject(req);
		if (body instanceof Response) return body;
		const requestedGateUrl = body.gateUrl ?? body.hypedditUrl;

		if (!requestedGateUrl || typeof requestedGateUrl !== 'string') {
			return jsonResponse(
				{ error: 'Gate URL (gateUrl) is required' },
				{ status: 400 },
			);
		}

		const validation = validateGateUrl(requestedGateUrl);
		if (validation !== true) {
			return jsonResponse({ error: validation }, { status: 400 });
		}

		const resolved = await resolveGateUrlOrFollow(requestedGateUrl);
		if (!resolved) {
			return jsonResponse(
				{ error: 'Could not extract a supported URL' },
				{ status: 400 },
			);
		}

		jobStore.update(jobId, { gateUrl: resolved.url });

		return jsonResponse({
			success: true,
			gateUrl: resolved.url,
			hypedditUrl: resolved.url,
		});
	} catch (error) {
		return jsonResponse(
			{
				error: error instanceof Error ? error.message : 'Unknown error',
			},
			{ status: 500 },
		);
	}
}

const server = Bun.serve({
	port: API_PORT,
	// Increase idle timeout for long-running operations (browser automation, downloads)
	idleTimeout: 255, // ~4 minutes (max allowed)
	routes: wrapRoutes({
		// CORS preflight handler for all routes
		'/*': {
			OPTIONS: () =>
				new Response(null, {
					status: 204,
					headers: corsHeaders(),
				}),
		},
		'/': () =>
			new Response('sc-gate-dl API is running!', {
				headers: corsHeaders(),
			}),
		'/api/capabilities': () =>
			jsonResponse({
				browserModes: availableBrowserModes,
				browserViewUrl: BROWSER_VIEW_URL ?? null,
				search: true,
				libraryDestination: LIBRARY_DIR !== null,
				reviewTags: REVIEW_TAGS,
				stream: true,
				feed: managedLogin() !== null,
				signInWarning:
					firefoxDisabled() || findFirefox() ? null : FIREFOX_MISSING_WARNING,
			}),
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
			GET: webUiOnly(() =>
				jsonResponse({
					fields: SETTING_FIELDS,
					values: settingsView(process.env),
				}),
			),
			PUT: webUiOnly(async (req) => {
				const body = await readJsonObject(req);
				if (body instanceof Response) return body;
				const parsed = parseSettingsUpdate(body);
				if ('error' in parsed) {
					return jsonResponse({ error: parsed.error }, { status: 400 });
				}
				try {
					await setEnvValues('.env', parsed.values);
				} catch (error) {
					return jsonResponse(
						{ error: `Could not save .env: ${errorText(error)}` },
						{ status: 500 },
					);
				}
				// Gates, proxies and the browser read these when they next run.
				for (const [key, value] of Object.entries(parsed.values)) {
					if (value) process.env[key] = value;
					else delete process.env[key];
				}
				// A legacy key must not come back once its new key was cleared.
				if ('GATE_NAME' in parsed.values) delete process.env.HYPEDDIT_NAME;
				if ('GATE_EMAIL' in parsed.values) delete process.env.HYPEDDIT_EMAIL;
				if ('SC_GATE_DL_BITRATE' in parsed.values) {
					audioProcessor.setBitrate(outputBitrateFromEnv());
				}
				return jsonResponse({ values: settingsView(process.env) });
			}),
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
						await getSoundcloudClient().getPlaylist(url),
					);
					return jsonResponse({
						...playlist,
						results: await downloadHistory.markDownloaded(playlist.results),
					});
				} catch (error) {
					return jsonResponse(
						{ error: `Could not load the playlist: ${errorText(error)}` },
						{ status: 502 },
					);
				}
			},
		},

		/** Why the server last crashed, once; the Web UI shows it after a restart. */
		'/api/last-crash': {
			GET: () => jsonResponse({ crash: takeCrashReport() }),
		},

		'/api/logins': {
			GET: webUiOnly(async () => {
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
					warning:
						firefoxDisabled() || findFirefox() ? null : FIREFOX_MISSING_WARNING,
				});
			}),
		},

		'/api/logins/:provider': {
			// Opens the sign-in in a visible browser and answers at once: it can
			// outlast a request, so the Web UI polls GET /api/logins.
			POST: webUiOnly(async (req) => {
				const provider = req.params.provider;
				if (
					provider !== 'soundcloud' &&
					provider !== 'feed' &&
					provider !== 'spotify'
				) {
					return jsonResponse({ error: 'Unknown account' }, { status: 404 });
				}
				if (signingIn || loginsInitializing) {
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
					log: (line) => {
						console.log(line);
						const failed = /^\w+ login failed: (.*)$/.exec(line);
						if (failed) failure = failed[1] ?? null;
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
						lastSignIn = { provider, ok: false, message: errorText(error) };
					})
					.finally(() => {
						signingIn = null;
						loginStates = null;
					});
				return jsonResponse({ started: true }, { status: 202 });
			}),
			// Only the user's own account; gates cannot run without the others.
			DELETE: webUiOnly(async (req) => {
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
			}),
		},

		/** The feed of the user's own account. */
		'/api/feed': {
			GET: webUiOnly(async (req) => {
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
					return jsonResponse(
						{ error: `Could not load the feed: ${errorText(error)}` },
						{ status: error instanceof FeedSignInError ? 401 : 502 },
					);
				}
			}),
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
					return jsonResponse(
						{
							error: `SoundCloud search failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
						},
						{ status: 502 },
					);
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
					return fileResponse(response.body, {
						'Content-Type': contentType,
						'Cache-Control': 'public, max-age=86400',
					});
				} catch (error) {
					return jsonResponse(
						{
							error: `Artwork request failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
						},
						{ status: 502 },
					);
				}
			},
		},

		'/api/soundcloud/cleanup': {
			POST: async (req) => {
				// A big account takes longer than idleTimeout to clean up.
				server.timeout(req, 0);
				try {
					const result = await getSoundcloudClient().cleanup(false);
					if (!result) {
						return jsonResponse({
							success: false,
							message: 'Cleanup cancelled',
						});
					}
					return jsonResponse({ success: true, ...result });
				} catch (error) {
					return jsonResponse(
						{
							error: error instanceof Error ? error.message : 'Unknown error',
						},
						{ status: 500 },
					);
				}
			},
		},

		'/api/logins/initialize': {
			POST: webUiOnly(async () => {
				// A second browser on the same profile cannot start while the
				// first sign-in still runs.
				if (loginsInitializing || signingIn) {
					return jsonResponse(
						{
							error:
								'Finish the sign-in that is already open in the remote browser view.',
						},
						{ status: 409 },
					);
				}
				loginsInitializing = true;
				let loginDownloader: HypedditDownloader | null = null;
				try {
					// Firefox first, so its window is the only one waiting for the user.
					const signInCookies = (await soundcloudSessionFromFirefox()) ?? [];
					loginDownloader = new HypedditDownloader({
						...gateDetails(),
						browserMode: 'headed',
					});

					await loginDownloader.initialize();
					await loginDownloader.prepareLogins(signInCookies);
					await loginDownloader.close();
					loginDownloader = null;

					return jsonResponse({ success: true });
				} catch (error) {
					if (loginDownloader) {
						await loginDownloader.close();
						loginDownloader = null;
					}
					return jsonResponse(
						{
							error: error instanceof Error ? error.message : 'Unknown error',
						},
						{ status: 500 },
					);
				} finally {
					loginsInitializing = false;
				}
			}),
		},

		/** What the server downloads now and next, and what became of its batches. */
		'/api/jobs': {
			GET: webUiOnly(() =>
				jsonResponse({
					jobs: jobStore
						.list()
						.filter(isListedInQueue)
						.map((job) => toQueueItem(job, gateFollowsOfJob.has(job.id))),
				}),
			),
		},

		/** Queues tracks of a playlist that download without the Web UI open. */
		'/api/batch': {
			POST: webUiOnly(async (req) => {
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
						await getSoundcloudClient().getPlaylist(url),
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
					return jsonResponse(
						{ error: `Could not load the playlist: ${errorText(error)}` },
						{ status: 502 },
					);
				}
			}),
			/** Takes finished batch jobs off the list, or only `id`. Files stay. */
			DELETE: webUiOnly((req) => {
				const id = new URL(req.url).searchParams.get('id');
				const jobs = jobStore
					.list()
					.filter((job) => job.batch && isIdleJob(job))
					.filter((job) => !id || job.id === id);
				for (const job of jobs) jobStore.delete(job.id);
				return jsonResponse({ success: true, removed: jobs.length });
			}),
		},

		/** Stops every batch job that waits or runs. */
		'/api/batch/cancel': {
			POST: webUiOnly(async () => {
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
			}),
		},

		'/api/job': {
			POST: async (req) => {
				try {
					const body = await readJsonObject(req);
					if (body instanceof Response) return body;
					const {
						soundcloudUrl: requestedSoundcloudUrl,
						skipAutomaticGateFetch: requestedSkipAutomaticGateFetch,
						skipAutomaticHypedditFetch,
						outputFormat,
						destination,
						browserMode,
						reviewTags,
					} = body as {
						soundcloudUrl?: string;
						skipAutomaticGateFetch?: boolean;
						skipAutomaticHypedditFetch?: boolean;
						outputFormat?: OutputFormat;
						destination?: unknown;
						browserMode?: unknown;
						reviewTags?: unknown;
					};
					const skipAutomaticGateFetch =
						requestedSkipAutomaticGateFetch ?? skipAutomaticHypedditFetch;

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

					if (outputFormat !== undefined && !isOutputFormat(outputFormat)) {
						return jsonResponse(
							{
								error: `outputFormat must be one of ${OUTPUT_FORMATS.map((format) => `"${format}"`).join(', ')}`,
							},
							{ status: 400 },
						);
					}

					if (destination !== undefined && !isJobDestination(destination)) {
						return jsonResponse(
							{ error: 'destination must be "library" or "client"' },
							{ status: 400 },
						);
					}
					if (destination === 'library' && !LIBRARY_DIR) {
						return jsonResponse(
							{
								error:
									'Set SC_GATE_DL_LIBRARY_DIR on the server to save downloads into the library',
							},
							{ status: 400 },
						);
					}
					const options = parseUnattendedJobOptions(
						{ browserMode, reviewTags },
						destination ?? null,
						availableBrowserModes,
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
						return jsonResponse(
							{
								error:
									error instanceof Error
										? error.message
										: 'Could not resolve the SoundCloud link',
							},
							{ status: 400 },
						);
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
						outputFormat ?? 'mp3-320',
						destination ?? null,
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
						track = await getSoundcloudClient().getTrack(soundcloudUrl);
					} catch (error) {
						jobStore.setError(
							job.id,
							`Failed to fetch track: ${error instanceof Error ? error.message : 'Unknown error'}`,
						);
						return jsonResponse(
							{
								jobId: job.id,
								error: job.error,
							},
							{ status: 400 },
						);
					}

					const {
						available: soundcloudDownloadEnabled,
						warning: soundcloudDownloadWarning,
					} = await checkCreatorDownload(track, soundcloudUrl);
					const gateUrl = soundcloudDownloadEnabled
						? { url: soundcloudUrl, provider: 'soundcloud' as const }
						: skipAutomaticGateFetch
							? null
							: await extractAndResolveGateUrl(track);
					const defaultMetadata = getDefaultMetadata(track);

					const updatedJob = jobStore.update(job.id, {
						track: serializeTrack(track),
						gateUrl: gateUrl?.url ?? null,
						defaultMetadata,
						progress: {
							stage: gateUrl ? 'pending' : 'waiting_gate',
							message: gateUrl
								? soundcloudDownloadEnabled
									? 'Creator-enabled SoundCloud download ready'
									: 'Ready to start download'
								: skipAutomaticGateFetch
									? 'Automatic gate lookup skipped - manual input required'
									: 'Gate URL not found - manual input required',
							percent: 10,
						},
					});

					if (!updatedJob) {
						return jsonResponse(
							{ error: 'Job not found after update' },
							{ status: 500 },
						);
					}

					// Unattended jobs start as soon as their source is known.
					const started = Boolean(updatedJob.destination && gateUrl);
					if (started) {
						jobQueue.enqueue(job.id, () => runJob(job.id));
					}

					return jsonResponse({
						jobId: job.id,
						track: updatedJob.track,
						gateUrl: updatedJob.gateUrl,
						hypedditUrl: updatedJob.gateUrl,
						defaultMetadata: updatedJob.defaultMetadata,
						outputFormat: updatedJob.outputFormat,
						destination: updatedJob.destination,
						soundcloudDownloadWarning,
						needsGateUrl: !gateUrl,
						needsHypedditUrl: !gateUrl,
						started,
					});
				} catch (error) {
					return jsonResponse(
						{
							error: error instanceof Error ? error.message : 'Unknown error',
						},
						{ status: 500 },
					);
				}
			},
		},

		'/api/job/:id/gate': {
			POST: setJobGateUrl,
		},

		// Legacy alias kept for existing API clients.
		'/api/job/:id/hypeddit': {
			POST: setJobGateUrl,
		},

		'/api/job/:id/bandcamp-track': {
			POST: async (req) => {
				try {
					const jobId = req.params.id;
					const job = jobStore.get(jobId);

					if (!job) {
						return jsonResponse({ error: 'Job not found' }, { status: 404 });
					}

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

					const allowed = job.bandcampAlbumTracks ?? [];
					const match = allowed.find((t) => t.url === trackUrl);
					if (!match) {
						return jsonResponse(
							{ error: 'trackUrl is not one of the listed album tracks' },
							{ status: 400 },
						);
					}

					const resolved = jobStore.resolveBandcampTrackSelection(
						jobId,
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
				} catch (error) {
					return jsonResponse(
						{
							error: error instanceof Error ? error.message : 'Unknown error',
						},
						{ status: 500 },
					);
				}
			},
		},

		'/api/job/:id/start': {
			POST: async (req) => {
				try {
					const jobId = req.params.id;
					const job = jobStore.get(jobId);

					if (!job) {
						return jsonResponse({ error: 'Job not found' }, { status: 404 });
					}

					// A batch job looks for its gate itself.
					if (!job.gateUrl && !job.batch) {
						return jsonResponse({ error: 'Gate URL not set' }, { status: 400 });
					}

					if (
						job.progress.stage !== 'pending' &&
						job.progress.stage !== 'waiting_gate' &&
						job.progress.stage !== 'error' &&
						job.progress.stage !== 'cancelled'
					) {
						return jsonResponse(
							{ error: 'Job is already in progress or completed' },
							{ status: 400 },
						);
					}

					jobStore.clearCancelled(jobId);
					cancelledDownloadCleanups.delete(jobId);

					try {
						const body = (await req.json()) as Record<string, unknown>;
						let browserMode: Job['browserMode'] | undefined;
						if (body.browserMode !== undefined) {
							const parsed = parseBrowserMode(
								body.browserMode,
								availableBrowserModes,
							);
							if (!isBrowserMode(parsed)) {
								return jsonResponse({ error: parsed }, { status: 400 });
							}
							browserMode = parsed;
						} else if (
							typeof body.headless === 'boolean' &&
							body.xvfb === undefined
						) {
							// Backward compatibility for clients predating the mode selector.
							browserMode = body.headless ? 'headless' : 'headed';
						} else if (body.headless !== undefined || body.xvfb !== undefined) {
							return jsonResponse(
								{
									error:
										'Use browserMode instead of headless/xvfb combinations',
								},
								{ status: 400 },
							);
						}
						if (browserMode) jobStore.update(jobId, { browserMode });
					} catch {
						// No/empty JSON body — keep job default / BROWSER_HEADLESS
					}

					const queueResult = jobQueue.enqueue(jobId, () => runJob(jobId));

					return jsonResponse({
						success: true,
						queued: queueResult.queued,
						queuePosition: queueResult.position || undefined,
						message: queueResult.queued
							? `Download queued at position ${queueResult.position}`
							: 'Download started',
					});
				} catch (error) {
					return jsonResponse(
						{
							error: error instanceof Error ? error.message : 'Unknown error',
						},
						{ status: 500 },
					);
				}
			},
		},

		/** Undoes what this job's gate did on SoundCloud, for its track only. */
		'/api/job/:id/soundcloud-cleanup': {
			POST: async (req) => {
				const job = jobStore.get(req.params.id);
				if (!job) {
					return jsonResponse({ error: 'Job not found' }, { status: 404 });
				}
				server.timeout(req, 0);
				try {
					const gate = gateFollowsOfJob.get(job.id);
					const result = await getSoundcloudClient().cleanupTrack(
						job.soundcloudUrl,
						{
							accountId: gate?.accountId ?? null,
							followed: gate?.followed ?? null,
						},
					);
					return jsonResponse({ success: true, ...result });
				} catch (error) {
					return jsonResponse({ error: errorText(error) }, { status: 500 });
				}
			},
		},

		'/api/job/:id/cancel': {
			POST: async (req) => {
				try {
					const jobId = req.params.id;
					const job = jobStore.get(jobId);

					if (!job) {
						return jsonResponse({ error: 'Job not found' }, { status: 404 });
					}

					if (!(await cancelJob(job))) {
						return jsonResponse(
							{ success: true, message: 'Cancellation is still in progress' },
							{ status: 202 },
						);
					}
					return jsonResponse({ success: true, message: 'Download cancelled' });
				} catch (error) {
					return jsonResponse(
						{
							error: error instanceof Error ? error.message : 'Unknown error',
						},
						{ status: 500 },
					);
				}
			},
		},

		'/api/job/:id/events': {
			GET: (req) => {
				try {
					const jobId = req.params.id;
					const job = jobStore.get(jobId);

					if (!job) {
						return jsonResponse({ error: 'Job not found' }, { status: 404 });
					}

					const stream = new ReadableStream({
						start(controller) {
							const encoder = new TextEncoder();
							let cleanedUp = false;
							let unsubscribe: (() => void) | null = null;
							let heartbeat: ReturnType<typeof setInterval> | null = null;

							const cleanup = () => {
								if (cleanedUp) return;
								cleanedUp = true;
								if (heartbeat !== null) {
									clearInterval(heartbeat);
									heartbeat = null;
								}
								unsubscribe?.();
								unsubscribe = null;
							};

							const closeStream = () => {
								cleanup();
								try {
									controller.close();
								} catch {
									// Already closed
								}
							};

							const safeEnqueue = (chunk: string): boolean => {
								if (cleanedUp) return false;
								try {
									controller.enqueue(encoder.encode(chunk));
									return true;
								} catch {
									cleanup();
									return false;
								}
							};

							if (!safeEnqueue(`data: ${JSON.stringify(job.progress)}\n\n`)) {
								return;
							}

							// Keep the SSE connection alive during long silent stretches
							// (e.g. yt-dlp downloads up to 10 minutes with no progress events).
							// Bun closes idle connections after idleTimeout (~255s).
							heartbeat = setInterval(() => {
								safeEnqueue(': keepalive\n\n');
							}, 30_000);

							unsubscribe = jobStore.subscribe(jobId, (progress) => {
								if (!safeEnqueue(`data: ${JSON.stringify(progress)}\n\n`)) {
									return;
								}

								if (
									progress.stage === 'ready' ||
									progress.stage === 'error' ||
									progress.stage === 'cancelled'
								) {
									setTimeout(closeStream, 100);
								}
							});

							// subscribe() does not replay — close if the job is already done.
							if (
								job.progress.stage === 'ready' ||
								job.progress.stage === 'error' ||
								job.progress.stage === 'cancelled'
							) {
								setTimeout(closeStream, 100);
							}

							req.signal.addEventListener('abort', closeStream);
						},
					});

					return sseResponse(stream);
				} catch (error) {
					console.error('SSE setup failed:', error);
					return jsonResponse(
						{ error: 'Failed to open event stream' },
						{ status: 500 },
					);
				}
			},
		},

		'/api/job/:id': {
			GET: async (req) => {
				const jobId = req.params.id;
				const job = jobStore.get(jobId);

				if (!job) {
					return jsonResponse({ error: 'Job not found' }, { status: 404 });
				}

				return jsonResponse({
					id: job.id,
					soundcloudUrl: job.soundcloudUrl,
					gateUrl: job.gateUrl,
					hypedditUrl: job.gateUrl,
					bandcampAlbumTracks: job.bandcampAlbumTracks,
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
					hasArtwork: !!job.artworkBuffer,
					hasExistingArtwork: !!job.existingArtworkBuffer,
					error: job.error,
				});
			},
		},

		'/api/job/:id/artwork': {
			GET: (req) => {
				const jobId = req.params.id;
				const job = jobStore.get(jobId);

				if (!job) {
					return jsonResponse({ error: 'Job not found' }, { status: 404 });
				}

				if (!job.artworkBuffer) {
					return jsonResponse(
						{ error: 'Artwork not available' },
						{ status: 404 },
					);
				}

				const extension = job.artworkFileName?.split('.').pop() || 'jpg';
				const mimeType = extension === 'png' ? 'image/png' : 'image/jpeg';

				return fileResponse(job.artworkBuffer, {
					'Content-Type': mimeType,
					'Content-Disposition': `inline; filename="${job.artworkFileName || 'artwork.jpg'}"`,
				});
			},
		},

		'/api/job/:id/existing-artwork': {
			GET: (req) => {
				const jobId = req.params.id;
				const job = jobStore.get(jobId);

				if (!job) {
					return jsonResponse({ error: 'Job not found' }, { status: 404 });
				}

				if (!job.existingArtworkBuffer) {
					return jsonResponse(
						{ error: 'Existing artwork not available' },
						{ status: 404 },
					);
				}

				const extension =
					job.existingArtworkFileName?.split('.').pop() || 'jpg';
				const mimeType = extension === 'png' ? 'image/png' : 'image/jpeg';

				return fileResponse(job.existingArtworkBuffer, {
					'Content-Type': mimeType,
					'Content-Disposition': `inline; filename="${job.existingArtworkFileName || 'existing-cover.jpg'}"`,
				});
			},
		},

		'/api/job/:id/metadata': {
			POST: async (req) => {
				try {
					const jobId = req.params.id;
					const job = jobStore.get(jobId);

					if (!job) {
						return jsonResponse({ error: 'Job not found' }, { status: 404 });
					}

					// Jobs accept tags once: unattended jobs while they wait for them,
					// Web UI jobs once their download is ready.
					const notWaiting = () =>
						job.tagsSubmitted ||
						job.progress.stage !==
							(job.destination ? 'waiting_metadata' : 'ready');
					if (notWaiting()) {
						return jsonResponse(
							{ error: 'Job is not waiting for tags' },
							{ status: 409 },
						);
					}

					if (!job.downloadFilename && !job.outputFilename) {
						return jsonResponse(
							{ error: 'No downloaded file available' },
							{ status: 400 },
						);
					}

					const contentType = req.headers.get('content-type') || '';
					let metadata: Metadata;
					let preserveMetadata = false;
					// Unattended jobs keep their `Artist - Title` name unless told otherwise.
					let nameAsArtistTitle = job.destination !== null;
					let customArtwork: { buffer: ArrayBuffer; fileName: string } | null =
						null;

					if (contentType.includes('multipart/form-data')) {
						const formData = await req.formData();
						metadata = {
							title: formData.get('title')?.toString() || undefined,
							artist: formData.get('artist')?.toString() || undefined,
							album: formData.get('album')?.toString() || undefined,
							genre: formData.get('genre')?.toString() || undefined,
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

					const sourceFilename =
						job.outputFilename || job.downloadFilename || '';
					if (!sourceFilename) {
						return jsonResponse(
							{ error: 'No downloaded file available' },
							{ status: 400 },
						);
					}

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
						jobArtwork(job) ||
						(job.destination ? existingJobArtwork(job) : null);

					// A concurrent submit or cancel may have won while the body was read.
					if (notWaiting()) {
						return jsonResponse(
							{ error: 'Job is not waiting for tags' },
							{ status: 409 },
						);
					}
					jobStore.update(jobId, { tagsSubmitted: true });

					if (job.destination) {
						jobStore.updateProgress(
							jobId,
							'processing_audio',
							'Writing tags...',
							95,
						);
						void finishUnattendedJob(job, metadata, {
							preserveMetadata,
							nameAsArtistTitle,
							artwork,
						}).catch((error) => {
							if (jobStore.isCancelled(jobId)) return;
							jobStore.setError(
								jobId,
								error instanceof Error ? error.message : 'Unknown error',
							);
						});
						return jsonResponse({ success: true });
					}

					let outputFilename: string;
					try {
						outputFilename = await finalizeJobFile(job, metadata, {
							preserveMetadata,
							nameAsArtistTitle,
							artwork,
						});
					} catch (error) {
						// Let the Web UI retry after a failed conversion.
						if (!jobStore.isCancelled(jobId)) {
							jobStore.update(jobId, { tagsSubmitted: false });
							jobStore.updateProgress(
								jobId,
								'ready',
								'Ready for metadata editing',
								100,
							);
						}
						throw error;
					}

					jobStore.updateProgress(
						jobId,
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
				} catch (error) {
					return jsonResponse(
						{
							error: error instanceof Error ? error.message : 'Unknown error',
						},
						{ status: 500 },
					);
				}
			},
		},

		/** Moves a finished Web UI download into the music library. */
		'/api/job/:id/library': {
			POST: async (req) => {
				const job = jobStore.get(req.params.id);
				if (!job) {
					return jsonResponse({ error: 'Job not found' }, { status: 404 });
				}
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
					return jsonResponse(
						{ error: `Could not save to the library: ${errorText(error)}` },
						{ status: 500 },
					);
				}
			},
		},

		'/api/job/:id/file': {
			GET: (req) => {
				const jobId = req.params.id;
				const job = jobStore.get(jobId);

				if (!job) {
					return jsonResponse({ error: 'Job not found' }, { status: 404 });
				}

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
								const current = jobStore.get(jobId);
								if (
									current?.outputFilename === filename ||
									current?.downloadFilename === filename
								) {
									jobStore.update(jobId, {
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
						...corsHeaders(),
						'Content-Type': file.type || 'application/octet-stream',
						'Content-Disposition': attachmentContentDisposition(filename),
					},
				});
			},
		},
	}),
	error: ((err: Error, request?: Request) => {
		console.error('Server error:', err);
		const respond = () =>
			jsonResponse({ error: 'Internal Server Error' }, { status: 500 });
		// Bun may pass Request as a second runtime arg (typed API is 1-arg).
		// Restore ALS so CORS uses the request Origin instead of *.
		if (request instanceof Request) {
			return requestAls.run(request, respond);
		}
		return respond();
	}) as (err: Error) => Response | Promise<Response>,
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`Received ${signal}, closing active browsers...`);
	await closeAllDownloaders();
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
	process.exit(1);
});

process.on('SIGINT', () => {
	void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
	void shutdown('SIGTERM');
});

console.log(`Server is running on ${server.url}`);
