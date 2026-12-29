import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
	cleanMetadataFields,
	metadataNeedsCleanup,
} from '../../../src/tagCleanup';
import type {
	BrowserMode,
	JobProgress,
	Metadata,
	OutputFormat,
} from '../../../src/types';
import { API_BASE, errorMessage, readAnswer } from './apiBase';
import {
	ACTIVE_JOB_STAGES,
	EMPTY_TAGS,
	emptyJob,
	GATE_PROGRESS_STAGES,
	type JobState,
	type Step,
	shouldActivateBrowserView,
	shouldAutoCloseBrowserView,
} from './jobState';
import { REMOTE_POINTER_RELEASE_EVENT } from './remoteBrowser';
import type { ServerOptions } from './serverOptions';
import { type CleanupResult, cleanupSummary } from './serverTools';
import { readStorage, writeStorage } from './storage';

const NAME_AS_ARTIST_TITLE_STORAGE_KEY = 'sc-gate-dl-name-as-artist-title';

const ALLOWED_HOST_ORIGINS = new Set([
	'https://soundcloud.com',
	'https://www.soundcloud.com',
	'https://m.soundcloud.com',
	'http://localhost:4321',
	'http://127.0.0.1:4321',
]);

export function notifyParent(
	type: 'file-download' | 'new-download' | 'job' | 'cancelled' | 'ready',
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
	showCleanupSoundcloudToast,
}: {
	options: ServerOptions;
	setBrowserViewOpen: (open: boolean) => void;
	showCleanupSoundcloudToast: () => void;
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
	/** The job whose finished details are loading, before its save step shows. */
	const [loadingDetailsFor, setLoadingDetailsFor] = useState<string | null>(
		null,
	);
	/** The job shown now, so late answers for an earlier one can be dropped. */
	const jobIdRef = useRef(job.jobId);
	jobIdRef.current = job.jobId;
	/** A gate ran in the browser, so it may have followed, liked or reposted. */
	const [gateTouchedAccount, setGateTouchedAccount] = useState(false);
	const [trackCleanup, setTrackCleanup] = useState<'idle' | 'working' | 'done'>(
		'idle',
	);
	const cleanupToastShownRef = useRef(false);
	const reviewTagsRef = useRef(true);
	reviewTagsRef.current = options.reviewTags;
	const browserViewAutoClosedRef = useRef(false);
	const browserViewAutoOpenedRef = useRef(false);
	const eventSourceRef = useRef<EventSource | null>(null);
	const cancelRequestedRef = useRef(false);
	const unloadJobRef = useRef<{ jobId: string | null; stage?: string }>({
		jobId: null,
	});

	const setError = useCallback((error: string | null) => {
		setJob((prev) => ({ ...prev, error }));
	}, []);

	useEffect(() => {
		unloadJobRef.current = {
			jobId: job.jobId,
			stage: job.progress?.stage,
		};
	}, [job.jobId, job.progress?.stage]);

	useEffect(() => {
		const cancelJobOnUnload = () => {
			if (cancelRequestedRef.current) return;
			const { jobId, stage } = unloadJobRef.current;
			if (!jobId || !stage || !ACTIVE_JOB_STAGES.has(stage)) return;
			cancelRequestedRef.current = true;
			const url = `${API_BASE}/api/job/${encodeURIComponent(jobId)}/cancel`;
			// Prefer keepalive fetch: sendBeacon is easy to drop for cross-origin
			// POSTs, and pagehide is more reliable than beforeunload for iframes/tabs.
			void fetch(url, { method: 'POST', keepalive: true }).catch(() => {});
		};
		window.addEventListener('pagehide', cancelJobOnUnload);
		window.addEventListener('beforeunload', cancelJobOnUnload);
		return () => {
			window.removeEventListener('pagehide', cancelJobOnUnload);
			window.removeEventListener('beforeunload', cancelJobOnUnload);
		};
	}, []);

	// Start download process
	const startDownload = useCallback(
		async (jobId: string, retryBrowserMode?: BrowserMode) => {
			const effectiveBrowserMode = retryBrowserMode ?? browserMode;
			setLastAttemptedBrowserMode(effectiveBrowserMode);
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
			cleanupToastShownRef.current = false;
			eventSourceRef.current?.close();
			eventSourceRef.current = null;
			notifyParent('job', { jobId });

			try {
				const response = await fetch(`${API_BASE}/api/job/${jobId}/start`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						browserMode: effectiveBrowserMode,
					}),
				});

				if (!response.ok) {
					const data = await response.json();
					throw new Error(
						data.error || 'The server could not start the download.',
					);
				}

				// Connect to SSE for progress updates
				const eventSource = new EventSource(
					`${API_BASE}/api/job/${jobId}/events`,
				);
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
							prev.includes(progress.message)
								? prev
								: [...prev, progress.message],
						);
					}
					if (
						progress.stage !== 'downloading' &&
						!browserViewAutoOpenedRef.current &&
						shouldActivateBrowserView(
							effectiveBrowserMode,
							progress,
							browserViewUrl,
						)
					) {
						browserViewAutoOpenedRef.current = true;
						setBrowserViewOpen(true);
					}

					if (progress.stage === 'downloading') {
						if (
							shouldAutoCloseBrowserView(
								progress.stage,
								browserViewAutoClosedRef.current,
							)
						) {
							browserViewAutoClosedRef.current = true;
							setBrowserViewOpen(false);
						}
						setStep('download');
					} else if (progress.stage === 'processing_audio') {
						setStep('metadata');
					} else if (GATE_PROGRESS_STAGES.has(progress.stage)) {
						setStep('gate');
					}

					// Browserless downloads never touch the SoundCloud account, so there
					// is nothing to clean up afterwards.
					if (
						progress.stage === 'downloading' &&
						(progress.downloadBytes || progress.totalBytes) &&
						!progress.browserless &&
						!cleanupToastShownRef.current
					) {
						showCleanupSoundcloudToast();
						cleanupToastShownRef.current = true;
						setGateTouchedAccount(true);
					}

					if (progress.stage === 'ready') {
						setBrowserViewOpen(false);
						eventSource.close();
						eventSourceRef.current = null;
						notifyParent('ready');
						setLoadingDetailsFor(jobId);
						// Answers for a job cancelled or replaced meanwhile are dropped.
						const stale = () =>
							jobIdRef.current !== jobId || cancelRequestedRef.current;
						fetch(`${API_BASE}/api/job/${jobId}`)
							.then(async (res) => {
								const data = await res.json();
								if (!res.ok) {
									throw new Error(
										data.error ||
											'Could not load the finished job. Reload the page to try again.',
									);
								}
								return data;
							})
							.then((data) => {
								if (stale()) return;
								setJob((prev) => ({
									...prev,
									downloadFilename: data.downloadFilename,
									outputFilename: data.outputFilename,
									fileSize: data.fileSize ?? null,
									existingMetadata: data.existingMetadata,
									hasExistingArtwork: !!data.hasExistingArtwork,
									outputFormat: data.outputFormat,
									sourceIsLossless: data.sourceIsLossless,
								}));
								if (data.outputFormat === 'original') {
									void finishRef.current(jobId);
								} else {
									setStep('metadata');
								}
								// SC_GATE_DL_REVIEW_TAGS=false saves the SoundCloud tags at once.
								if (
									data.outputFormat !== 'original' &&
									!reviewTagsRef.current
								) {
									void processMetadataRef.current();
								}
							})
							.catch((err) => {
								if (stale()) return;
								setJob((prev) => ({
									...prev,
									error:
										err instanceof Error
											? err.message
											: 'Could not load the finished job. Reload the page to try again.',
								}));
							})
							.finally(() =>
								setLoadingDetailsFor((current) =>
									current === jobId ? null : current,
								),
							);
					} else if (progress.stage === 'waiting_bandcamp_track') {
						setJob((prev) => ({
							...prev,
							progress,
							error: null,
						}));
					} else if (progress.stage === 'error') {
						setBrowserViewOpen(false);
						eventSource.close();
						eventSourceRef.current = null;
						setJob((prev) => ({ ...prev, error: progress.message }));
					} else if (progress.stage === 'cancelled') {
						setBrowserViewOpen(false);
						eventSource.close();
						eventSourceRef.current = null;
						setJob((prev) => ({
							...prev,
							progress,
							error: null,
						}));
						setStep('url');
						notifyParent('cancelled');
					}
				};

				eventSource.onerror = () => {
					if (eventSource.readyState === EventSource.CONNECTING) return;
					eventSource.close();
					if (eventSourceRef.current === eventSource) {
						eventSourceRef.current = null;
					}
					setJob((prev) => ({
						...prev,
						error:
							'Lost the connection to the server. Check that it is running, then start again.',
					}));
				};
			} catch (err) {
				setJob((prev) => ({
					...prev,
					error:
						err instanceof Error
							? err.message
							: 'The request failed. Try again.',
					progress: {
						stage: 'error',
						message:
							err instanceof Error
								? err.message
								: 'The request failed. Try again.',
						percent: 0,
					},
				}));
			}
		},
		[
			browserMode,
			browserViewUrl,
			showCleanupSoundcloudToast,
			setBrowserViewOpen,
		],
	);

	const cancelDownload = useCallback(async () => {
		const jobId = job.jobId;
		if (!jobId || cancelRequestedRef.current) return;
		cancelRequestedRef.current = true;

		try {
			const response = await fetch(`${API_BASE}/api/job/${jobId}/cancel`, {
				method: 'POST',
			});
			// Another job took its place meanwhile; leave that one alone.
			if (jobIdRef.current !== jobId) return;
			if (!response.ok) {
				cancelRequestedRef.current = false;
				const data = await response.json().catch(() => ({}));
				setJob((prev) => ({
					...prev,
					error:
						(data as { error?: string }).error ||
						'The server did not cancel the download. Try again.',
				}));
				return;
			}
			// 202: teardown is still running. The event stream shows `cancelling`
			// and then delivers `cancelled`, which resets the UI.
			if (response.status === 202 && eventSourceRef.current) return;
		} catch (err) {
			if (jobIdRef.current !== jobId) return;
			cancelRequestedRef.current = false;
			setJob((prev) => ({
				...prev,
				error:
					err instanceof Error
						? err.message
						: 'The server did not cancel the download. Try again.',
			}));
			return;
		}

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
		setStep('url');
		setBrowserViewOpen(false);
		notifyParent('cancelled');
	}, [job.jobId, setBrowserViewOpen]);

	// Parent userscript panel X → cancel in-progress job
	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			if (!ALLOWED_HOST_ORIGINS.has(event.origin)) return;
			const data = event.data;
			if (data?.source !== 'sc-gate-dl-host') return;
			if (data.type === 'cancel') {
				void cancelDownload();
			} else if (data.type === 'release-remote-pointer') {
				window.dispatchEvent(new Event(REMOTE_POINTER_RELEASE_EVENT));
			}
		};
		window.addEventListener('message', onMessage);
		return () => window.removeEventListener('message', onMessage);
	}, [cancelDownload]);

	/** Looks a track up and starts it. Says whether that worked, or that the link is a playlist. */
	const createJob = useCallback(
		async (
			url: string,
			formatOverride?: OutputFormat,
		): Promise<{ started: boolean; playlistUrl?: string }> => {
			const trimmed = url.trim();
			if (!trimmed) return { started: false };

			const format = formatOverride ?? outputFormat;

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
						outputFormat: format,
					}),
				});

				const data = await response.json();

				// A share link can turn out to be a playlist.
				if (!response.ok && typeof data.playlistUrl === 'string') {
					return { started: false, playlistUrl: data.playlistUrl };
				}
				if (!response.ok) {
					throw new Error(
						data.error || 'Could not look up this track. Check the link.',
					);
				}

				setJob((prev) => ({
					...prev,
					jobId: data.jobId,
					soundcloudUrl: trimmed,
					libraryFilename: null,
					track: data.track,
					gateUrl: data.gateUrl ?? null,
					defaultMetadata: data.defaultMetadata,
					existingMetadata: null,
					hasExistingArtwork: false,
					outputFormat: format,
					warning: data.soundcloudDownloadWarning ?? null,
					error: null,
				}));

				if (data.defaultMetadata) {
					// Promo text like [FREE DL] is almost never wanted; undo is one click.
					const cleaned = cleanMetadataFields(data.defaultMetadata);
					setMetadata(cleaned);
					setTagCleanup(
						metadataNeedsCleanup(data.defaultMetadata)
							? { before: data.defaultMetadata, after: cleaned }
							: null,
					);
				}

				if (skipAutomaticGateFetch || data.needsGateUrl) {
					setStep('gate');
				} else {
					startDownload(data.jobId);
				}
				return { started: true };
			} catch (err) {
				setJob((prev) => ({
					...prev,
					error:
						err instanceof Error
							? err.message
							: 'The request failed. Try again.',
				}));
				return { started: false };
			} finally {
				setIsLoading(false);
			}
		},
		[skipAutomaticGateFetch, outputFormat, startDownload],
	);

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
			setJob((prev) => ({ ...prev, gateUrl }));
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
		setJob((prev) => ({ ...prev, error: null }));

		try {
			const response = await fetch(
				`${API_BASE}/api/job/${job.jobId}/bandcamp-track`,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ trackUrl }),
				},
			);
			const data = await response.json();
			if (!response.ok) {
				throw new Error(
					data.error || 'The server did not accept this Bandcamp track.',
				);
			}
		} catch (err) {
			setJob((prev) => ({
				...prev,
				error:
					err instanceof Error ? err.message : 'The request failed. Try again.',
			}));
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
		if (jobIdRef.current === jobId) setStep('complete');
	};
	const finishRef = useRef(finish);
	finishRef.current = finish;

	// Process metadata and finalize
	const processMetadata = async (preserveMetadata = false) => {
		if (!job.jobId) return;

		setIsLoading(true);

		try {
			let response: Response;

			if (preserveMetadata) {
				response = await fetch(`${API_BASE}/api/job/${job.jobId}/metadata`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						preserveMetadata: true,
						nameAsArtistTitle,
						title: metadata.title,
						artist: metadata.artist,
						album: metadata.album,
						genre: metadata.genre,
					}),
				});
			} else if (customArtwork) {
				const formData = new FormData();
				for (const key of ['title', 'artist', 'album', 'genre'] as const) {
					// An empty value removes the tag; a missing one keeps it.
					const value = metadata[key];
					if (value !== undefined) formData.append(key, value);
				}
				formData.append('nameAsArtistTitle', String(nameAsArtistTitle));
				formData.append('artwork', customArtwork);

				response = await fetch(`${API_BASE}/api/job/${job.jobId}/metadata`, {
					method: 'POST',
					body: formData,
				});
			} else {
				response = await fetch(`${API_BASE}/api/job/${job.jobId}/metadata`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ ...metadata, nameAsArtistTitle }),
				});
			}

			const data = await response.json();

			if (!response.ok) {
				throw new Error(
					data.error || 'The server could not write the tags. Try again.',
				);
			}

			setJob((prev) => ({
				...prev,
				outputFilename: data.outputFilename,
				fileSize: data.fileSize ?? null,
			}));
			await finish(job.jobId);
		} catch (err) {
			setJob((prev) => ({
				...prev,
				error:
					err instanceof Error ? err.message : 'The request failed. Try again.',
			}));
		} finally {
			setIsLoading(false);
		}
	};

	const processMetadataRef = useRef(processMetadata);
	processMetadataRef.current = processMetadata;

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
				description: err instanceof Error ? err.message : 'Try again.',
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
		setCustomArtwork(null);
		setBrowserViewOpen(false);
		setStep('url');
	};

	/** Undoes this track's gate on SoundCloud: its follows, like, repost and comments. */
	const cleanupTrack = async () => {
		const jobId = job.jobId;
		if (!jobId || trackCleanup === 'working') return;
		setTrackCleanup('working');
		// Another track may have started meanwhile; its state stays its own.
		const settle = (state: 'idle' | 'done') => {
			if (unloadJobRef.current.jobId === jobId) setTrackCleanup(state);
		};
		const toastId = toast.loading('Undoing the gate on SoundCloud');
		try {
			const response = await fetch(
				`${API_BASE}/api/job/${encodeURIComponent(jobId)}/soundcloud-cleanup`,
				{ method: 'POST' },
			);
			const data = await response.json();
			if (!response.ok) {
				throw new Error(data.error || 'The server could not undo the gate.');
			}
			const result = data as CleanupResult;
			const summary = cleanupSummary(result);
			const skipped = result.unfollowsSkipped
				? 'Nobody was unfollowed: the server could not tell whom this gate followed.'
				: null;
			if (result.failed) {
				toast.warning(
					`SoundCloud refused ${result.failed} item${result.failed === 1 ? '' : 's'}`,
					{
						id: toastId,
						description: [summary, result.firstError, skipped]
							.filter(Boolean)
							.join('. '),
						duration: 12_000,
					},
				);
				settle('idle');
				return;
			}
			toast.success('Gate undone on SoundCloud', {
				id: toastId,
				description: [summary ?? 'Nothing was left to undo.', skipped]
					.filter(Boolean)
					.join('. '),
			});
			settle('done');
		} catch (err) {
			toast.error('Could not undo the gate', {
				id: toastId,
				description:
					err instanceof Error ? err.message : 'Check the server log.',
			});
			settle('idle');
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
		/** While a finished job's details load, the gate step must not offer recovery. */
		isLoadingDetails:
			loadingDetailsFor !== null && loadingDetailsFor === job.jobId,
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
