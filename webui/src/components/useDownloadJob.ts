import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
	cleanMetadataFields,
	metadataNeedsCleanup,
} from '../../../src/tagCleanup';
import type { BrowserMode, JobProgress, Metadata } from '../../../src/types';
import { API_BASE, errorMessage, readAnswer } from './apiBase';
import {
	ACTIVE_JOB_STAGES,
	EMPTY_TAGS,
	emptyJob,
	GATE_PROGRESS_STAGES,
	type JobState,
	type Step,
} from './jobState';
import { REMOTE_POINTER_RELEASE_EVENT } from './remoteBrowser';
import type { ServerOptions } from './serverOptions';
import { readStorage, writeStorage } from './storage';
import { runCleanup } from './useSoundcloudAccount';

const NAME_AS_ARTIST_TITLE_STORAGE_KEY = 'sc-gate-dl-name-as-artist-title';

const ALLOWED_HOST_ORIGINS = new Set([
	'https://soundcloud.com',
	'https://www.soundcloud.com',
	'https://m.soundcloud.com',
	'http://localhost:4321',
	'http://127.0.0.1:4321',
]);

/** `failed` also covers a step that needs the user, such as a missing gate link. */
export function notifyParent(
	type:
		| 'file-download'
		| 'new-download'
		| 'job'
		| 'cancelled'
		| 'failed'
		| 'ready',
	payload?: { jobId?: string },
) {
	if (window.parent === window) return;
	window.parent.postMessage({ source: 'sc-gate-dl', type, ...payload }, '*');
}

export type DownloadJob = ReturnType<typeof useDownloadJob>;

/** The one download this page follows, from its link to the saved file. */
export function useDownloadJob({
	options,
	setBrowserViewOpen,
}: {
	options: ServerOptions;
	setBrowserViewOpen: (open: boolean) => void;
}) {
	const {
		browserMode,
		browserViewUrl,
		outputFormat,
		saveTo,
		skipAutomaticGateFetch,
	} = options;
	const [step, setStep] = useState<Step>('url');
	const [gateUrlInput, setGateUrlInput] = useState('');
	const [lastAttemptedBrowserMode, setLastAttemptedBrowserMode] =
		useState<BrowserMode | null>(null);
	const [job, setJob] = useState<JobState>(() => emptyJob('mp3-320'));
	const [metadata, setMetadata] = useState<Metadata>(EMPTY_TAGS);
	const [customArtwork, setCustomArtwork] = useState<File | null>(null);
	const [customArtworkUrl, setCustomArtworkUrl] = useState<string | null>(null);
	useEffect(() => {
		if (!customArtwork) {
			setCustomArtworkUrl(null);
			return;
		}
		const url = URL.createObjectURL(customArtwork);
		setCustomArtworkUrl(url);
		return () => URL.revokeObjectURL(url);
	}, [customArtwork]);
	const [nameAsArtistTitle, setNameAsArtistTitle] = useState(
		() => readStorage(NAME_AS_ARTIST_TITLE_STORAGE_KEY) === 'true',
	);
	const updateNameAsArtistTitle = (value: boolean) => {
		setNameAsArtistTitle(value);
		writeStorage(NAME_AS_ARTIST_TITLE_STORAGE_KEY, String(value));
	};
	/** The tags before and after the last cleanup, so it can be undone until they are edited. */
	const [tagCleanup, setTagCleanup] = useState<{
		before: Metadata;
		after: Metadata;
	} | null>(null);
	/** Gate actions reported so far, in order; the last one is running. */
	const [gateLog, setGateLog] = useState<string[]>([]);
	const [startedAt, setStartedAt] = useState<number | null>(null);
	const [isLoading, setIsLoading] = useState(false);
	/** Set between a finished download and its save step, which needs its details. */
	const [details, setDetails] = useState<'loading' | 'failed' | null>(null);
	/** The job shown now, so late answers for an earlier one can be dropped. */
	const jobRef = useRef(job);
	jobRef.current = job;
	/** A gate ran in the browser, so it may have followed, liked or reposted. */
	const [gateTouchedAccount, setGateTouchedAccount] = useState(false);
	const [trackCleanup, setTrackCleanup] = useState<'idle' | 'working' | 'done'>(
		'idle',
	);
	const browserViewAutoClosedRef = useRef(false);
	const browserViewAutoOpenedRef = useRef(false);
	const eventSourceRef = useRef<EventSource | null>(null);
	const cancelRequestedRef = useRef(false);

	const setError = (error: string | null) =>
		setJob((prev) => ({ ...prev, error }));

	const showCancelled = () => {
		eventSourceRef.current?.close();
		eventSourceRef.current = null;
		setJob((prev) => ({
			...prev,
			progress: {
				stage: 'cancelled',
				message: 'Download cancelled',
				percent: prev.progress?.percent ?? 0,
			},
			error: null,
		}));
		setDetails(null);
		setStep('url');
		setBrowserViewOpen(false);
		notifyParent('cancelled');
	};

	useEffect(() => {
		const cancelJobOnUnload = () => {
			if (cancelRequestedRef.current) return;
			const { jobId, progress } = jobRef.current;
			if (!jobId || !ACTIVE_JOB_STAGES.has(progress?.stage ?? '')) return;
			cancelRequestedRef.current = true;
			const url = `${API_BASE}/api/job/${encodeURIComponent(jobId)}/cancel`;
			// Browsers easily drop sendBeacon for cross-origin POSTs.
			void fetch(url, { method: 'POST', keepalive: true }).catch(() => {});
		};
		window.addEventListener('pagehide', cancelJobOnUnload);
		return () => window.removeEventListener('pagehide', cancelJobOnUnload);
	}, []);

	const failJob = (jobId: string, message: string) => {
		eventSourceRef.current?.close();
		eventSourceRef.current = null;
		setBrowserViewOpen(false);
		setJob((prev) => ({
			...prev,
			error: message,
			progress: { stage: 'error', message, percent: 0 },
		}));
		notifyParent('failed', { jobId });
	};

	/** Loads what the save step needs to know about a finished download. */
	const loadDetails = async (jobId: string) => {
		setDetails('loading');
		setError(null);
		// Answers for a job cancelled or replaced meanwhile are dropped.
		const stale = () =>
			jobRef.current.jobId !== jobId || cancelRequestedRef.current;
		type Details = Pick<
			JobState,
			| 'downloadFilename'
			| 'outputFilename'
			| 'fileSize'
			| 'existingMetadata'
			| 'hasExistingArtwork'
			| 'outputFormat'
			| 'sourceIsLossless'
		>;
		let answer: Details | undefined;
		for (let attempt = 1; !answer; attempt++) {
			try {
				answer = await readAnswer<Details>(
					await fetch(`${API_BASE}/api/job/${jobId}`),
					'The server did not answer.',
				);
			} catch (err) {
				if (stale()) return;
				if (attempt === 3) {
					setDetails('failed');
					setError(errorMessage(err));
					return;
				}
				await new Promise((resolve) => setTimeout(resolve, 1000));
			}
		}
		if (stale()) return;
		const {
			downloadFilename,
			outputFilename,
			fileSize,
			existingMetadata,
			hasExistingArtwork,
			outputFormat,
			sourceIsLossless,
		} = answer;
		setJob((prev) => ({
			...prev,
			downloadFilename,
			outputFilename,
			fileSize,
			existingMetadata,
			hasExistingArtwork,
			outputFormat,
			sourceIsLossless,
		}));
		setDetails(null);
		if (outputFormat === 'original') {
			await finish(jobId);
			return;
		}
		setStep('metadata');
		// SC_GATE_DL_REVIEW_TAGS=false saves the SoundCloud tags at once.
		if (!options.reviewTags) await processMetadata();
	};
	/** The event stream outlives the render that opened it. */
	const loadDetailsRef = useRef(loadDetails);
	loadDetailsRef.current = loadDetails;

	/** Follows a started job until it ends. */
	const followJob = (
		jobId: string,
		attemptedMode: BrowserMode,
		reconnects = 5,
	) => {
		const eventSource = new EventSource(`${API_BASE}/api/job/${jobId}/events`);
		eventSourceRef.current = eventSource;

		eventSource.onmessage = (event) => {
			const progress: JobProgress = JSON.parse(event.data);
			setJob((prev) => ({ ...prev, progress }));
			if (
				progress.stage === 'handling_gates' &&
				progress.message &&
				!progress.requiresAttention
			) {
				setGateLog((prev) =>
					prev.includes(progress.message) ? prev : [...prev, progress.message],
				);
			}
			if (
				progress.stage !== 'downloading' &&
				!browserViewAutoOpenedRef.current &&
				attemptedMode === 'headed' &&
				progress.browserActive &&
				browserViewUrl
			) {
				browserViewAutoOpenedRef.current = true;
				setBrowserViewOpen(true);
			}

			if (progress.stage === 'downloading') {
				if (!browserViewAutoClosedRef.current) {
					browserViewAutoClosedRef.current = true;
					setBrowserViewOpen(false);
				}
				setStep('download');
				// Browserless downloads never touch the SoundCloud account, so there
				// is nothing to undo afterwards.
				if (
					(progress.downloadBytes || progress.totalBytes) &&
					!progress.browserless
				) {
					setGateTouchedAccount(true);
				}
			} else if (progress.stage === 'processing_audio') {
				setStep('metadata');
			} else if (GATE_PROGRESS_STAGES.has(progress.stage)) {
				setStep('gate');
			}

			if (progress.stage === 'ready') {
				setBrowserViewOpen(false);
				eventSource.close();
				eventSourceRef.current = null;
				notifyParent('ready');
				void loadDetailsRef.current(jobId);
			} else if (progress.stage === 'waiting_bandcamp_track') {
				setError(null);
			} else if (progress.stage === 'error') {
				failJob(jobId, progress.message);
			} else if (progress.stage === 'cancelled') {
				showCancelled();
			}
		};

		eventSource.onerror = async () => {
			if (
				eventSource.readyState === EventSource.CONNECTING ||
				eventSourceRef.current !== eventSource
			) {
				return;
			}
			// The browser gives up for good once the stream is refused.
			eventSourceRef.current = null;
			if (cancelRequestedRef.current) {
				showCancelled();
				return;
			}
			const stale = () =>
				jobRef.current.jobId !== jobId || cancelRequestedRef.current;
			const response = await fetch(`${API_BASE}/api/job/${jobId}`).catch(
				() => null,
			);
			if (response?.ok && reconnects > 0) {
				// Only a proxy failed; the download goes on.
				await new Promise((resolve) => setTimeout(resolve, 1000));
				if (!stale()) followJob(jobId, attemptedMode, reconnects - 1);
				return;
			}
			if (stale()) return;
			if (response?.status === 404) {
				failJob(
					jobId,
					'The server restarted and lost this download. Start it again.',
				);
				setStep('url');
				return;
			}
			failJob(
				jobId,
				'Lost the connection to the server. Check that it is running, then start again.',
			);
		};
	};

	const startDownload = async (
		jobId: string,
		attemptedMode: BrowserMode = browserMode,
	) => {
		setLastAttemptedBrowserMode(attemptedMode);
		setGateLog([]);
		setStartedAt(Date.now());
		cancelRequestedRef.current = false;
		browserViewAutoClosedRef.current = false;
		browserViewAutoOpenedRef.current = false;
		setStep('gate');
		setJob((prev) => ({
			...prev,
			error: null,
			progress: {
				stage: 'handling_gates',
				message: 'Opening the gate',
				percent: 0,
			},
		}));
		eventSourceRef.current?.close();
		eventSourceRef.current = null;
		notifyParent('job', { jobId });

		// The user can cancel before the server answers.
		const left = () =>
			jobRef.current.jobId !== jobId ||
			jobRef.current.progress?.stage === 'cancelled';
		try {
			await readAnswer(
				await fetch(`${API_BASE}/api/job/${jobId}/start`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ browserMode: attemptedMode }),
				}),
				'The server could not start the download.',
			);
			if (!left()) followJob(jobId, attemptedMode);
		} catch (err) {
			if (!left()) failJob(jobId, errorMessage(err));
		}
	};

	const cancelDownload = async () => {
		const { jobId } = jobRef.current;
		if (!jobId || cancelRequestedRef.current) return;
		cancelRequestedRef.current = true;

		try {
			const response = await fetch(`${API_BASE}/api/job/${jobId}/cancel`, {
				method: 'POST',
			});
			// 404: the server restarted, so there is nothing left to cancel.
			if (response.status !== 404) {
				await readAnswer(
					response,
					'The server did not cancel the download. Try again.',
				);
			}
			// Another job took its place meanwhile; leave that one alone.
			if (jobRef.current.jobId !== jobId) return;
			// 202: teardown is still running. The event stream shows `cancelling`
			// and then delivers `cancelled`, which resets the UI.
			if (response.status === 202 && eventSourceRef.current) return;
		} catch (err) {
			if (jobRef.current.jobId !== jobId) return;
			cancelRequestedRef.current = false;
			// Details that arrived meanwhile were dropped.
			setDetails((prev) => prev && 'failed');
			setError(errorMessage(err));
			return;
		}
		showCancelled();
	};

	// A mouse button released over SoundCloud, outside the userscript's panel
	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			if (!ALLOWED_HOST_ORIGINS.has(event.origin)) return;
			const data = event.data;
			if (data?.source !== 'sc-gate-dl-host') return;
			if (data.type === 'release-remote-pointer') {
				window.dispatchEvent(new Event(REMOTE_POINTER_RELEASE_EVENT));
			}
		};
		window.addEventListener('message', onMessage);
		return () => window.removeEventListener('message', onMessage);
	}, []);

	/** Looks a track up and starts it. Says whether that worked, or that the link is a playlist. */
	const createJob = async (
		url: string,
	): Promise<{ started: boolean; playlistUrl?: string }> => {
		const trimmed = url.trim();
		if (!trimmed) return { started: false };

		setIsLoading(true);
		setGateTouchedAccount(false);
		setTrackCleanup('idle');
		setJob((prev) => ({ ...prev, warning: null, error: null }));

		try {
			const response = await fetch(`${API_BASE}/api/job`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					soundcloudUrl: trimmed,
					skipAutomaticGateFetch,
					outputFormat,
				}),
			});
			const data = await response.json().catch(() => null);

			// A share link can turn out to be a playlist.
			if (!response.ok && typeof data?.playlistUrl === 'string') {
				notifyParent('failed');
				return { started: false, playlistUrl: data.playlistUrl };
			}
			if (!response.ok || !data) {
				throw new Error(
					data?.error || 'Could not look up this track. Check the link.',
				);
			}

			setJob({
				...emptyJob(outputFormat),
				jobId: data.jobId,
				soundcloudUrl: data.soundcloudUrl,
				track: data.track,
				defaultMetadata: data.defaultMetadata,
				warning: data.soundcloudDownloadWarning ?? null,
			});
			setGateUrlInput('');

			// Promo text like [FREE DL] is almost never wanted; undo is one click.
			const cleaned = cleanMetadataFields(data.defaultMetadata);
			setMetadata(cleaned);
			setTagCleanup(
				metadataNeedsCleanup(data.defaultMetadata)
					? { before: data.defaultMetadata, after: cleaned }
					: null,
			);

			if (skipAutomaticGateFetch || data.needsGateUrl) {
				setStep('gate');
				notifyParent('failed', { jobId: data.jobId });
			} else {
				void startDownload(data.jobId);
			}
			return { started: true };
		} catch (err) {
			setError(errorMessage(err));
			notifyParent('failed');
			return { started: false };
		} finally {
			setIsLoading(false);
		}
	};

	/** Continues with a gate link, or with the track's own link for the stream. */
	const startWithGate = async (gateUrl: string) => {
		if (!job.jobId || !gateUrl.trim()) return;
		setIsLoading(true);
		setError(null);
		try {
			await readAnswer(
				await fetch(`${API_BASE}/api/job/${job.jobId}/gate`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ gateUrl }),
				}),
				'The server did not accept this gate link.',
			);
			void startDownload(job.jobId);
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setIsLoading(false);
		}
	};

	const handleBandcampTrackSelect = async (trackUrl: string) => {
		if (!job.jobId) return;
		setIsLoading(true);
		setError(null);
		try {
			await readAnswer(
				await fetch(`${API_BASE}/api/job/${job.jobId}/bandcamp-track`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ trackUrl }),
				}),
				'The server did not accept this Bandcamp track.',
			);
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setIsLoading(false);
		}
	};

	/** Moves the finished file into the server's music library. */
	const saveToLibrary = async (jobId: string) => {
		setIsLoading(true);
		try {
			const { libraryFilename } = await readAnswer<{ libraryFilename: string }>(
				await fetch(`${API_BASE}/api/job/${jobId}/library`, { method: 'POST' }),
				'The server could not save the file to its music folder.',
			);
			setJob((prev) => ({ ...prev, libraryFilename, error: null }));
			notifyParent('file-download');
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setIsLoading(false);
		}
	};

	/** Shows the finished file, after saving it to the library when chosen. */
	const finish = async (jobId: string) => {
		if (saveTo === 'library') await saveToLibrary(jobId);
		if (jobRef.current.jobId === jobId) setStep('complete');
	};

	/** Writes the tags, or keeps the file's own, and finishes the file. */
	const processMetadata = async (preserveMetadata = false) => {
		if (!job.jobId) return;
		setIsLoading(true);
		try {
			const formData = new FormData();
			for (const key of ['title', 'artist', 'album', 'genre'] as const) {
				// An empty field removes the tag, but only if the user could see it.
				const value = metadata[key] ?? (options.reviewTags ? '' : null);
				if (value !== null) formData.append(key, value);
			}
			formData.append('nameAsArtistTitle', String(nameAsArtistTitle));
			if (preserveMetadata) formData.append('preserveMetadata', 'true');
			else if (customArtwork) formData.append('artwork', customArtwork);

			const { outputFilename, fileSize } = await readAnswer<{
				outputFilename: string;
				fileSize: number | null;
			}>(
				await fetch(`${API_BASE}/api/job/${job.jobId}/metadata`, {
					method: 'POST',
					body: formData,
				}),
				'The server could not write the tags. Try again.',
			);
			setJob((prev) => ({ ...prev, outputFilename, fileSize }));
			await finish(job.jobId);
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setIsLoading(false);
		}
	};

	const copyExistingArtwork = async () => {
		if (!job.jobId || !job.hasExistingArtwork) return;
		try {
			const response = await fetch(
				`${API_BASE}/api/job/${job.jobId}/existing-artwork`,
			);
			if (!response.ok) {
				throw new Error('The server did not return the cover.');
			}
			const blob = await response.blob();
			const extension = blob.type === 'image/png' ? 'png' : 'jpg';
			setCustomArtwork(
				new File([blob], `existing-cover.${extension}`, {
					type: blob.type || 'image/jpeg',
				}),
			);
		} catch (err) {
			toast.error('Could not copy the cover', {
				description: errorMessage(err),
			});
		}
	};

	/** Forgets the job, so another track can be picked. */
	const resetJob = () => {
		cancelRequestedRef.current = false;
		setGateTouchedAccount(false);
		setTrackCleanup('idle');
		setGateUrlInput('');
		setJob(emptyJob(outputFormat));
		setMetadata(EMPTY_TAGS);
		setTagCleanup(null);
		setGateLog([]);
		setStartedAt(null);
		setDetails(null);
		setCustomArtwork(null);
		setBrowserViewOpen(false);
		setStep('url');
	};

	/** Undoes this track's gate on SoundCloud: its follows, like, repost and comments. */
	const cleanupTrack = async () => {
		const jobId = job.jobId;
		if (!jobId || trackCleanup === 'working') return;
		setTrackCleanup('working');
		const clean = await runCleanup(
			`/api/job/${encodeURIComponent(jobId)}/soundcloud-cleanup`,
			{
				loading: 'Undoing the gate on SoundCloud',
				done: 'Gate undone on SoundCloud',
				nothing: 'Nothing was left to undo.',
				failed: 'Could not undo the gate',
			},
		);
		// Another track may have started meanwhile; its state stays its own.
		if (jobRef.current.jobId === jobId) {
			setTrackCleanup(clean ? 'done' : 'idle');
		}
	};

	const isHandlingGate =
		step === 'gate' && GATE_PROGRESS_STAGES.has(job.progress?.stage ?? '');
	const hasFailed = Boolean(job.jobId) && job.progress?.stage === 'error';

	return {
		step,
		job,
		setError,
		dismissWarning: () => setJob((prev) => ({ ...prev, warning: null })),
		metadata,
		setMetadata,
		tagCleanup,
		setTagCleanup,
		customArtwork,
		setCustomArtwork,
		customArtworkUrl,
		copyExistingArtwork,
		nameAsArtistTitle,
		updateNameAsArtistTitle,
		gateLog,
		startedAt,
		gateUrlInput,
		setGateUrlInput,
		isLoading,
		isHandlingGate,
		isWorking: isHandlingGate || (step === 'download' && !hasFailed),
		isCancelling: job.progress?.stage === 'cancelling',
		hasFailed,
		details,
		loadDetails,
		attemptedBrowserMode: lastAttemptedBrowserMode ?? browserMode,
		gateTouchedAccount,
		trackCleanup,
		cleanupTrack,
		createJob,
		startDownload,
		startWithGate,
		cancelDownload,
		handleBandcampTrackSelect,
		processMetadata,
		saveToLibrary,
		resetJob,
	};
}
