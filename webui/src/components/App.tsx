import {
	ArrowLeft,
	ArrowUp,
	AudioLines,
	BrushCleaning,
	Check,
	ChevronDown,
	Download,
	Ellipsis,
	Eraser,
	FileCheck,
	History,
	ImageUp,
	ListMusic,
	LockOpen,
	LogIn,
	Monitor,
	Music2,
	Plus,
	RefreshCw,
	RotateCcw,
	Save,
	Search,
	Settings,
	Undo2,
	X,
} from 'lucide-react';
import {
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from 'react';
import { Toaster, toast } from 'sonner';
import { previewProcessedFilename } from '../../../src/outputFormat';
import type {
	BrowserMode,
	OutputFormat,
	PlaylistResponse,
	SearchResponse,
	SearchResult,
} from '../../../src/types';
import './App.css';
import { resolveApiBase } from './apiBase';
import { ConfirmDialog } from './ConfirmDialog';
import {
	parseAvailableBrowserModes,
	parseBrowserViewUrl,
	parseOutdatedServer,
	parseReviewTags,
	parseSignInWarning,
	readRequestedBrowserMode,
	readRequestedOutputFormat,
	readStoredBrowserMode,
	readStoredOutputFormat,
	shouldAutoStartDeepLink,
	shouldUseEmbeddedLayout,
} from './deepLink';
import { GateAttentionMessage } from './GateAttentionMessage';
import { HistoryDialog } from './HistoryDialog';
import { RecordSleeve } from './RecordSleeve';
import { RemoteBrowserPanel } from './RemoteBrowserPanel';
import { REMOTE_POINTER_RELEASE_EVENT } from './remoteBrowser';
import { SettingsDialog } from './SettingsDialog';
import {
	type CleanupResult,
	cleanupSummary,
	type LoginProvider,
	type Logins,
} from './serverTools';
import {
	appendSearchResults,
	formatDuration,
	isPlaylistUrlInput,
	isTrackUrlInput,
	SEARCH_SOURCE_LABELS,
	searchThumbnailUrl,
} from './trackSearch';

type Step = 'url' | 'gate' | 'download' | 'metadata' | 'complete';

interface Metadata {
	title?: string;
	artist?: string;
	album?: string;
	genre?: string;
}

interface TrackInfo {
	title: string;
	artworkUrl: string | null;
	user: { username: string; fullName?: string; avatarUrl: string };
	genre?: string;
}

interface JobProgress {
	stage: string;
	message: string;
	percent: number;
	currentGate?: string;
	downloadBytes?: number;
	totalBytes?: number;
	browserless?: boolean;
	browserActive?: boolean;
	requiresAttention?: boolean;
	attentionId?: string;
	bandcampAlbumTracks?: BandcampAlbumTrackChoice[];
	queuePosition?: number;
}

const GATE_PROGRESS_STAGES = new Set([
	'queued',
	'initializing_browser',
	'preparing_logins',
	'handling_gates',
	'waiting_bandcamp_track',
	'cancelling',
]);

const ACTIVE_JOB_STAGES = new Set([
	'queued',
	'initializing_browser',
	'preparing_logins',
	'handling_gates',
	'waiting_bandcamp_track',
	'downloading',
	'processing_audio',
	'cancelling',
]);

interface BandcampAlbumTrackChoice {
	title: string;
	url: string;
	score: number;
}

interface SearchState {
	query: string;
	results: SearchResult[];
	nextOffset: number | null;
	/** Set when the results are a playlist's tracks. */
	playlist?: Omit<PlaylistResponse, 'results'>;
}

interface JobState {
	jobId: string | null;
	track: TrackInfo | null;
	gateUrl: string | null;
	defaultMetadata: Metadata | null;
	existingMetadata: Metadata | null;
	hasExistingArtwork: boolean;
	outputFormat: OutputFormat;
	progress: JobProgress | null;
	downloadFilename: string | null;
	outputFilename: string | null;
	fileSize: number | null;
	sourceIsLossless: boolean | null;
	warning: string | null;
	error: string | null;
}

const API_BASE = resolveApiBase(
	typeof window === 'undefined' ? undefined : window.location,
	import.meta.env.PUBLIC_API_BASE_URL,
);
const CLEANUP_SOUNDCLOUD_DESCRIPTION =
	'This unfollows, unlikes, and deletes comments and reposts on the account the gates use.';
const BROWSER_MODE_STORAGE_KEY = 'sc-gate-dl-browser-mode';
const OUTPUT_FORMAT_STORAGE_KEY = 'sc-gate-dl-output-format';
const BROWSER_MODE_LABELS: Record<BrowserMode, string> = {
	headless: 'Headless',
	xvfb: 'Hidden window (Xvfb)',
	headed: 'Visible window',
};
const BROWSER_MODE_HINTS: Record<BrowserMode, string> = {
	headless: 'Runs without a window.',
	xvfb: 'Runs a real window on a virtual display. Gates detect it less often than headless.',
	headed: 'Opens a window you can watch and take over when a gate needs you.',
};
const BROWSER_MODE_RETRY_LABELS: Record<BrowserMode, string> = {
	headless: 'Retry headless',
	xvfb: 'Retry in a hidden window',
	headed: 'Retry in a visible window',
};
const BROWSER_MODE_RETRY_HINTS: Record<BrowserMode, string> = {
	headless: 'Runs the gate again without a window.',
	xvfb: 'Gates detect a real window less often than headless.',
	headed: 'Watch the gate and step in when it needs you.',
};
/** Retry options, from the one most likely to get past a gate. */
const RETRY_ORDER: BrowserMode[] = ['headed', 'xvfb', 'headless'];
const NAME_AS_ARTIST_TITLE_STORAGE_KEY = 'sc-gate-dl-name-as-artist-title';
/** The modes the server offered last time, so the first render already lists them. */
const BROWSER_MODES_STORAGE_KEY = 'sc-gate-dl-browser-modes';

/** Storage may be blocked when the Web UI is embedded cross-origin. */
function readStorage(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function writeStorage(key: string, value: string) {
	try {
		localStorage.setItem(key, value);
	} catch {
		// Keep the in-memory choice when persistent storage is unavailable.
	}
}

function readCachedBrowserModes(): BrowserMode[] {
	try {
		return parseAvailableBrowserModes({
			browserModes: JSON.parse(
				readStorage(BROWSER_MODES_STORAGE_KEY) ?? 'null',
			),
		});
	} catch {
		return parseAvailableBrowserModes(null);
	}
}

/** The mode from the URL or the last choice, if the server offers it. */
function readPreferredBrowserMode(modes: BrowserMode[]): BrowserMode | null {
	const requestedMode = readRequestedBrowserMode(window.location.search);
	if (requestedMode && modes.includes(requestedMode)) return requestedMode;
	const storedMode = readStoredBrowserMode(
		{ getItem: readStorage },
		BROWSER_MODE_STORAGE_KEY,
	);
	return storedMode && modes.includes(storedMode) ? storedMode : null;
}

const OUTPUT_FORMAT_OPTIONS: {
	value: OutputFormat;
	label: string;
	hint: string;
}[] = [
	{
		value: 'mp3-320',
		label: 'MP3',
		hint: 'Converts to MP3. MP3 and AAC downloads are only retagged.',
	},
	{
		value: 'm4a-aac',
		label: 'M4A (AAC)',
		hint: 'Converts to AAC in an M4A file, like Apple Music. MP3 and AAC downloads are only retagged.',
	},
	{
		value: 'flac',
		label: 'FLAC',
		hint: 'Converts to FLAC, then lets you check the tags. A lossy source stays lossy.',
	},
	{
		value: 'original',
		label: 'Original',
		hint: 'Keeps the file as downloaded, with no conversion or tag editing.',
	},
];

/** What the user sees as progress: each phase spans one or more steps. */
const PHASES: { label: string; steps: Step[] }[] = [
	{ label: 'Find', steps: ['url'] },
	{ label: 'Unlock', steps: ['gate', 'download'] },
	{ label: 'Save', steps: ['metadata'] },
];

function phaseIndexFor(step: Step): number {
	if (step === 'complete') return PHASES.length;
	return PHASES.findIndex(({ steps }) => steps.includes(step));
}

function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function formatFileSize(bytes: number): string {
	if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const GATE_STEP_LABELS: Record<string, string> = {
	sc: 'SoundCloud',
	soundcloud: 'SoundCloud',
	ig: 'Instagram',
	tt: 'TikTok',
	yt: 'YouTube',
	fb: 'Facebook',
	sp: 'Spotify',
	bc: 'Bandcamp',
	dl: 'Download',
};

function gateStepLabel(gate: string): string {
	return (
		GATE_STEP_LABELS[gate.toLowerCase()] ??
		gate.charAt(0).toUpperCase() + gate.slice(1)
	);
}

/** How far the record has slid out of its sleeve for the current step. */
function recordOutFor(step: Step, progress: JobProgress | null): number {
	if (step === 'url') return 0;
	if (step === 'gate') return 0.14;
	if (step === 'download') {
		if (typeof progress?.totalBytes !== 'number') return 0.3;
		return 0.14 + 0.86 * Math.min(1, (progress.percent || 0) / 100);
	}
	return 1;
}

const ALLOWED_HOST_ORIGINS = new Set([
	'https://soundcloud.com',
	'https://www.soundcloud.com',
	'https://m.soundcloud.com',
	'http://localhost:4321',
	'http://127.0.0.1:4321',
]);

function notifyParent(
	type: 'file-download' | 'new-download' | 'job' | 'cancelled' | 'ready',
	payload?: { jobId?: string },
) {
	if (window.parent === window) return;
	window.parent.postMessage({ source: 'sc-gate-dl', type, ...payload }, '*');
}

/** Promo fluff often glued onto SoundCloud / gate titles. */
const PROMO_TAG = String.raw`free\s*d(?:own)?l(?:oad)?s?|free[\s._-]*dl|freedl|out\s*now|premiere|exclusive`;

export function cleanPromoTags(value: string): string {
	if (!value) return value;

	let result = value;
	result = result.replace(
		new RegExp(
			String.raw`\s*[\[\(\{]\s*(?:${PROMO_TAG})\s*[\]\)\}]\s*(?:[-–—|/:·•]+\s*)?`,
			'gi',
		),
		' ',
	);
	result = result.replace(
		new RegExp(
			String.raw`(?:\s*[-–—|/·•*]+\s*|\s+)(?:${PROMO_TAG})(?:\s*\*+)?\s*$`,
			'gi',
		),
		'',
	);
	result = result.replace(
		// The tag must start a word, or `About Now` would lose `out Now`.
		new RegExp(String.raw`\b(?:${PROMO_TAG})\s*$`, 'gi'),
		'',
	);
	result = result.replace(
		new RegExp(String.raw`^\s*(?:${PROMO_TAG})(?:\s*[-–—|/·•]+\s*|\s+)`, 'gi'),
		'',
	);
	result = result.replace(/\s{2,}/g, ' ');
	result = result.replace(/^[\s\-–—|/·•]+|[\s\-–—|/·•]+$/g, '');
	return result.trim();
}

export function shouldActivateBrowserView(
	browserMode: BrowserMode,
	progress: Pick<JobProgress, 'browserActive'>,
	browserViewUrl: string | null,
): boolean {
	return (
		browserMode === 'headed' &&
		progress.browserActive === true &&
		Boolean(browserViewUrl)
	);
}

export function shouldAutoCloseBrowserView(
	stage: JobProgress['stage'],
	alreadyClosed: boolean,
): boolean {
	return stage === 'downloading' && !alreadyClosed;
}

function normalizedArtistCredits(value: string): string[] {
	return value
		.normalize('NFKD')
		.replace(/\p{M}/gu, '')
		.toLocaleLowerCase()
		.replace(/\b(?:featuring|feat|ft|with|versus|vs)\.?\b/gu, '&')
		.split(/\s*(?:,|&|\+|×)\s*|\s+and\s+/u)
		.map((credit) => credit.replace(/[^\p{L}\p{N}]+/gu, ''))
		.filter(Boolean)
		.sort();
}

function artistCreditsMatch(left: string, right: string): boolean {
	const leftCredits = normalizedArtistCredits(left);
	const rightCredits = normalizedArtistCredits(right);
	return (
		leftCredits.length > 0 &&
		leftCredits.length === rightCredits.length &&
		leftCredits.every((credit, index) => credit === rightCredits[index])
	);
}

/** Strip a leading/trailing artist credit even when its separators differ. */
export function stripDuplicateArtistFromTitle(
	title: string,
	artist: string,
): string {
	const trimmedArtist = artist.trim();
	const trimmedTitle = title.trim();
	if (!trimmedArtist || !trimmedTitle) return trimmedTitle;

	for (const separator of trimmedTitle.matchAll(/\s+[-–—|:]\s+/gu)) {
		const index = separator.index;
		const left = trimmedTitle.slice(0, index).trim();
		const right = trimmedTitle.slice(index + separator[0].length).trim();
		if (artistCreditsMatch(left, trimmedArtist)) return right;
		if (artistCreditsMatch(right, trimmedArtist)) return left;
	}

	return trimmedTitle;
}

export function cleanMetadataFields(meta: Metadata): Metadata {
	const artist = cleanPromoTags(meta.artist || '');
	const title = stripDuplicateArtistFromTitle(
		cleanPromoTags(meta.title || ''),
		artist,
	);
	return {
		title,
		artist,
		album: cleanPromoTags(meta.album || ''),
		genre: cleanPromoTags(meta.genre || ''),
	};
}

function metadataEquals(a: Metadata, b: Metadata): boolean {
	return (
		(a.title || '') === (b.title || '') &&
		(a.artist || '') === (b.artist || '') &&
		(a.album || '') === (b.album || '') &&
		(a.genre || '') === (b.genre || '')
	);
}

export function metadataNeedsCleanup(meta: Metadata): boolean {
	return !metadataEquals(meta, cleanMetadataFields(meta));
}

const SERVER_OUTDATED_TOAST_ID = 'server-outdated';
const VERSION_RECHECK_MS = 15 * 60 * 1000;

export default function App() {
	const [step, setStep] = useState<Step>('url');
	const [soundcloudUrl, setSoundcloudUrl] = useState('');
	const [gateUrlInput, setGateUrlInput] = useState('');
	const [skipAutomaticGateFetch, setSkipAutomaticGateFetch] = useState(false);
	const [browserMode, setBrowserMode] = useState<BrowserMode>(
		() => readPreferredBrowserMode(readCachedBrowserModes()) ?? 'headless',
	);
	const [lastAttemptedBrowserMode, setLastAttemptedBrowserMode] =
		useState<BrowserMode | null>(null);
	const [availableBrowserModes, setAvailableBrowserModes] = useState(
		readCachedBrowserModes,
	);
	const [browserModeHydrated, setBrowserModeHydrated] = useState(false);
	const [browserViewUrl, setBrowserViewUrl] = useState<string | null>(null);
	const [browserViewOpen, setBrowserViewOpen] = useState(false);
	const [embedded] = useState(() =>
		shouldUseEmbeddedLayout(window.location.search),
	);
	const [outputFormat, setOutputFormat] = useState<OutputFormat>(
		() =>
			readRequestedOutputFormat(window.location.search) ??
			readStoredOutputFormat(
				{ getItem: readStorage },
				OUTPUT_FORMAT_STORAGE_KEY,
			) ??
			'mp3-320',
	);
	const [job, setJob] = useState<JobState>({
		jobId: null,
		track: null,
		gateUrl: null,
		defaultMetadata: null,
		existingMetadata: null,
		hasExistingArtwork: false,
		outputFormat: 'mp3-320',
		progress: null,
		downloadFilename: null,
		outputFilename: null,
		fileSize: null,
		sourceIsLossless: null,
		warning: null,
		error: null,
	});
	const [metadata, setMetadata] = useState<Metadata>({
		title: '',
		artist: '',
		album: '',
		genre: '',
	});

	useEffect(() => {
		let cancelled = false;

		const hydrateBrowserModes = async () => {
			let modes: BrowserMode[] = ['headless', 'headed'];
			let viewUrl: string | null = null;
			let signInWarning: string | null = null;
			try {
				const response = await fetch(`${API_BASE}/api/capabilities`);
				if (response.ok) {
					const capabilities = await response.json();
					modes = parseAvailableBrowserModes(capabilities);
					writeStorage(BROWSER_MODES_STORAGE_KEY, JSON.stringify(modes));
					reviewTagsRef.current = parseReviewTags(capabilities);
					signInWarning = parseSignInWarning(capabilities);
					viewUrl = parseBrowserViewUrl(capabilities, window.location.hostname);
				}
			} catch {
				// Keep the portable modes when the API is unavailable.
			}

			if (cancelled) return;
			setAvailableBrowserModes(modes);
			setBrowserViewUrl(viewUrl);
			setSignInWarning(signInWarning);
			const preferredMode = readPreferredBrowserMode(modes);
			if (preferredMode) {
				setBrowserMode(preferredMode);
				if (
					preferredMode === readRequestedBrowserMode(window.location.search)
				) {
					writeStorage(BROWSER_MODE_STORAGE_KEY, preferredMode);
				}
			}
			const requestedFormat = readRequestedOutputFormat(window.location.search);
			if (requestedFormat) {
				writeStorage(OUTPUT_FORMAT_STORAGE_KEY, requestedFormat);
			}
			setBrowserModeHydrated(true);
		};

		void hydrateBrowserModes();
		return () => {
			cancelled = true;
		};
	}, []);

	const updateBrowserMode = (mode: BrowserMode) => {
		setBrowserMode(mode);
		if (mode !== 'headed') {
			setBrowserViewOpen(false);
		}
		writeStorage(BROWSER_MODE_STORAGE_KEY, mode);
	};

	const updateOutputFormat = (format: OutputFormat) => {
		setOutputFormat(format);
		writeStorage(OUTPUT_FORMAT_STORAGE_KEY, format);
	};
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
	const [now, setNow] = useState(() => Date.now());
	const downloadLinkRef = useRef<HTMLAnchorElement>(null);
	const serverMenuRef = useRef<HTMLDivElement>(null);
	const [signInWarning, setSignInWarning] = useState<string | null>(null);
	const initializeLoginsDialogRef = useRef<HTMLDialogElement>(null);
	const cleanupSoundcloudDialogRef = useRef<HTMLDialogElement>(null);
	const [isLoading, setIsLoading] = useState(false);
	/** The job whose finished details are loading, before its save step shows. */
	const [loadingDetailsFor, setLoadingDetailsFor] = useState<string | null>(
		null,
	);
	/** The job shown now, so late answers for an earlier one can be dropped. */
	const jobIdRef = useRef(job.jobId);
	jobIdRef.current = job.jobId;
	const [search, setSearch] = useState<SearchState | null>(null);
	const [searchLoading, setSearchLoading] = useState<'new' | 'more' | null>(
		null,
	);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [historyOpen, setHistoryOpen] = useState(false);
	const [signingIn, setSigningIn] = useState<LoginProvider | null>(null);
	/** A gate ran in the browser, so it may have followed, liked or reposted. */
	const [gateTouchedAccount, setGateTouchedAccount] = useState(false);
	const [trackCleanup, setTrackCleanup] = useState<'idle' | 'working' | 'done'>(
		'idle',
	);
	const artworkInputRef = useRef<HTMLInputElement>(null);
	const soundcloudInputRef = useRef<HTMLInputElement>(null);
	const cleanupToastShownRef = useRef(false);
	/** Counts searches and playlist loads; only the latest may show its results. */
	const searchRequestRef = useRef(0);
	const reviewTagsRef = useRef(true);
	const browserViewAutoClosedRef = useRef(false);
	const browserViewAutoOpenedRef = useRef(false);
	const autoStartedFromQueryRef = useRef(false);
	const eventSourceRef = useRef<EventSource | null>(null);
	const cancelRequestedRef = useRef(false);
	const unloadJobRef = useRef<{ jobId: string | null; stage?: string }>({
		jobId: null,
	});
	const formatPercent = (value?: number) => Math.round(value ?? 0);

	// Told once, by the first page that asks after the service restarted it.
	useEffect(() => {
		void fetch(`${API_BASE}/api/last-crash`)
			.then((response) => (response.ok ? response.json() : null))
			.then(
				(data: { crash?: { message: string; at: string } | null } | null) => {
					const crash = data?.crash;
					if (!crash) return;
					const at = new Date(crash.at);
					toast.warning('The server crashed and was restarted', {
						description: `${Number.isNaN(at.getTime()) ? '' : `${at.toLocaleString()}: `}${crash.message}. Downloads that were running then stopped.`,
						duration: Number.POSITIVE_INFINITY,
					});
				},
			)
			.catch(() => {});
	}, []);

	useEffect(() => {
		let cancelled = false;
		// The latest commit the notice was shown for, so a dismissed notice
		// only comes back for a newer commit.
		let notifiedCommit: string | null = null;
		const checkVersion = async () => {
			try {
				const response = await fetch(`${API_BASE}/api/version`);
				if (!response.ok || cancelled) return;
				const outdated = parseOutdatedServer(await response.json());
				if (cancelled) return;
				if (!outdated) {
					toast.dismiss(SERVER_OUTDATED_TOAST_ID);
					notifiedCommit = null;
					return;
				}
				if (outdated.latestCommit === notifiedCommit) return;
				notifiedCommit = outdated.latestCommit;
				toast.warning('The server is out of date', {
					id: SERVER_OUTDATED_TOAST_ID,
					description: `It runs ${outdated.commit.slice(0, 7)}, but the latest commit is ${outdated.latestCommit.slice(0, 7)}. Update it and restart the server.`,
					duration: Number.POSITIVE_INFINITY,
				});
			} catch {
				// An older server has no version endpoint.
			}
		};
		let lastCheck = Date.now();
		// The server caches its result, so this only limits requests.
		const checkOnReturn = () => {
			if (document.visibilityState !== 'visible') return;
			if (Date.now() - lastCheck < VERSION_RECHECK_MS) return;
			lastCheck = Date.now();
			void checkVersion();
		};
		void checkVersion();
		document.addEventListener('visibilitychange', checkOnReturn);
		return () => {
			cancelled = true;
			document.removeEventListener('visibilitychange', checkOnReturn);
		};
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

	const cleanupSoundcloud = useCallback(async () => {
		const toastId = toast.loading('Cleaning up SoundCloud');

		try {
			const response = await fetch(`${API_BASE}/api/soundcloud/cleanup`, {
				method: 'POST',
			});
			const data = await response.json();

			if (!response.ok) {
				throw new Error(
					data.error || 'The server could not clean up the account.',
				);
			}

			const result = data as CleanupResult;
			const summary = cleanupSummary(result);
			if (result.failed) {
				toast.warning(
					`SoundCloud refused ${result.failed} item${result.failed === 1 ? '' : 's'}`,
					{
						id: toastId,
						description: [summary, result.firstError]
							.filter(Boolean)
							.join('. '),
						duration: 12_000,
					},
				);
				return;
			}

			toast.success('SoundCloud cleaned up', {
				id: toastId,
				description: summary ?? 'Nothing needed cleaning up.',
			});
		} catch (err) {
			toast.error('Cleanup failed', {
				id: toastId,
				description:
					err instanceof Error ? err.message : 'Check the server log.',
			});
		}
	}, []);

	// Suggested after a gated download; the menu asks with a modal instead.
	const showCleanupSoundcloudToast = useCallback(() => {
		toast('Clean up your SoundCloud account?', {
			description: CLEANUP_SOUNDCLOUD_DESCRIPTION,
			closeButton: false,
			duration: Infinity,
			action: {
				label: 'Clean up',
				onClick: () => void cleanupSoundcloud(),
			},
			cancel: {
				label: 'Cancel',
				onClick: () => {},
			},
		});
	}, [cleanupSoundcloud]);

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
								setStep(
									data.outputFormat === 'original' ? 'complete' : 'metadata',
								);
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
		[browserMode, browserViewUrl, showCleanupSoundcloudToast],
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
	}, [job.jobId]);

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

	/** Lists a playlist's tracks where search results go, to pick one. */
	const showPlaylist = useCallback(async (url: string, query: string) => {
		const request = ++searchRequestRef.current;
		const current = () => searchRequestRef.current === request;
		setSearchLoading('new');
		setJob((prev) => ({ ...prev, error: null }));
		try {
			const response = await fetch(
				`${API_BASE}/api/playlist?${new URLSearchParams({ url })}`,
			);
			const data = await response.json();
			if (!response.ok) {
				throw new Error(data.error || 'Could not load the playlist.');
			}
			const { results, ...playlist } = data as PlaylistResponse;
			if (current()) setSearch({ query, results, nextOffset: null, playlist });
		} catch (err) {
			if (!current()) return;
			setJob((prev) => ({
				...prev,
				error:
					err instanceof Error ? err.message : 'The request failed. Try again.',
			}));
		} finally {
			if (current()) setSearchLoading(null);
		}
	}, []);

	const createJob = useCallback(
		async (url: string, formatOverride?: OutputFormat) => {
			const trimmed = url.trim();
			if (!trimmed) return;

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
					await showPlaylist(data.playlistUrl, trimmed);
					return;
				}
				if (!response.ok) {
					throw new Error(
						data.error || 'Could not look up this track. Check the link.',
					);
				}

				setJob((prev) => ({
					...prev,
					jobId: data.jobId,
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
			} catch (err) {
				setJob((prev) => ({
					...prev,
					error:
						err instanceof Error
							? err.message
							: 'The request failed. Try again.',
				}));
			} finally {
				setIsLoading(false);
			}
		},
		[skipAutomaticGateFetch, outputFormat, startDownload, showPlaylist],
	);

	const runSearch = async (query: string, offset = 0) => {
		// More results belong to the search shown; a new search replaces it.
		const request =
			offset > 0 ? searchRequestRef.current : ++searchRequestRef.current;
		const current = () => searchRequestRef.current === request;
		setSearchLoading(offset > 0 ? 'more' : 'new');
		setJob((prev) => ({ ...prev, error: null }));

		try {
			const params = new URLSearchParams({ q: query, offset: String(offset) });
			const response = await fetch(`${API_BASE}/api/search?${params}`);
			const data = await response.json();

			if (!response.ok) {
				throw new Error(data.error || 'The search failed. Try again.');
			}

			const page = data as SearchResponse;
			if (!current()) return;
			setSearch((prev) => {
				if (offset > 0) {
					// The search was cleared while more results loaded.
					if (!prev || prev.query !== query) return prev;
					return {
						query,
						results: appendSearchResults(prev.results, page.results),
						nextOffset: page.nextOffset,
					};
				}
				return { query, results: page.results, nextOffset: page.nextOffset };
			});
		} catch (err) {
			if (!current()) return;
			setJob((prev) => ({
				...prev,
				error:
					err instanceof Error ? err.message : 'The request failed. Try again.',
			}));
		} finally {
			if (current()) setSearchLoading(null);
		}
	};

	// Fetch a SoundCloud URL, or search for anything else
	const handleSoundcloudSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		const value = soundcloudUrl.trim();
		if (isPlaylistUrlInput(value)) {
			void showPlaylist(value, value);
		} else if (isTrackUrlInput(value)) {
			void createJob(value);
		} else if (value) {
			void runSearch(value);
		}
	};

	const loadMoreSearchResults = () => {
		if (search && search.nextOffset !== null) {
			void runSearch(search.query, search.nextOffset);
		}
	};

	const clearSearch = () => {
		// A search or playlist still loading must not bring the results back.
		searchRequestRef.current++;
		setSearchLoading(null);
		setSearch(null);
		setSoundcloudUrl('');
		soundcloudInputRef.current?.focus();
	};

	const handleSearchResultSelect = (result: SearchResult) => {
		// A search still loading would replace the results this one came from.
		searchRequestRef.current++;
		setSearchLoading(null);
		// The gate step's yt-dlp fallback downloads this URL.
		setSoundcloudUrl(result.url);
		void createJob(result.url);
	};

	// A picked track, or the results again, starts at the top of the page.
	const finding = step === 'url';
	const wasFinding = useRef(finding);
	useEffect(() => {
		if (wasFinding.current === finding) return;
		wasFinding.current = finding;
		window.scrollTo(0, 0);
	}, [finding]);

	// Userscript / deep-link: ?url=&outputFormat= pre-fills and starts a job
	useEffect(() => {
		const params = new URLSearchParams(window.location.search);
		let queryUrl = params.get('url') || params.get('soundcloudUrl');
		if (
			!shouldAutoStartDeepLink(
				browserModeHydrated,
				autoStartedFromQueryRef.current,
				queryUrl,
			)
		) {
			return;
		}
		autoStartedFromQueryRef.current = true;

		// New SC listen layout may pass /n/artist/track — normalize to /artist/track
		try {
			const parsed = new URL(queryUrl);
			const parts = parsed.pathname.split('/').filter(Boolean);
			if (parts[0] === 'n' && parts.length >= 3) {
				parsed.pathname = `/${parts[1]}/${parts[2]}`;
				parsed.search = '';
				parsed.hash = '';
				queryUrl = parsed.toString();
			}
		} catch {
			// keep queryUrl as-is
		}

		// Format is already hydrated from the query/localStorage before this runs.
		const format =
			readRequestedOutputFormat(window.location.search) ?? undefined;
		setSoundcloudUrl(queryUrl);
		void createJob(queryUrl, format);
	}, [browserModeHydrated, createJob]);

	// Set gate URL and start download
	const handleGateUrlSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!gateUrlInput.trim() || !job.jobId) return;

		setIsLoading(true);

		try {
			const response = await fetch(`${API_BASE}/api/job/${job.jobId}/gate`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ gateUrl: gateUrlInput }),
			});

			const data = await response.json();

			if (!response.ok) {
				throw new Error(
					data.error || 'The server did not accept this gate link.',
				);
			}

			setJob((prev) => ({ ...prev, gateUrl: gateUrlInput }));
			startDownload(job.jobId);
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

	/** No gate found — download the SoundCloud track itself via yt-dlp. */
	const handleYtdlpSoundcloudDownload = async () => {
		if (!job.jobId || !soundcloudUrl.trim()) return;

		setIsLoading(true);
		setJob((prev) => ({ ...prev, error: null }));

		try {
			const response = await fetch(`${API_BASE}/api/job/${job.jobId}/gate`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ gateUrl: soundcloudUrl }),
			});

			const data = await response.json();

			if (!response.ok) {
				throw new Error(
					data.error || 'The server could not start the yt-dlp download.',
				);
			}

			setJob((prev) => ({ ...prev, gateUrl: soundcloudUrl }));
			startDownload(job.jobId);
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
				formData.append('title', metadata.title || '');
				formData.append('artist', metadata.artist || '');
				formData.append('album', metadata.album || '');
				formData.append('genre', metadata.genre || '');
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
			setStep('complete');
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

	const handleMetadataSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		void processMetadata();
	};

	const defaultMetadataValues: Metadata = job.defaultMetadata ?? {
		title: '',
		artist: '',
		album: '',
		genre: '',
	};
	const canCleanupMetadata = metadataNeedsCleanup(metadata);
	const canUndoCleanup =
		tagCleanup !== null && metadataEquals(metadata, tagCleanup.after);
	const inputIsTrackUrl = isTrackUrlInput(soundcloudUrl);
	const inputIsPlaylistUrl = isPlaylistUrlInput(soundcloudUrl);
	const filenamePreviewFor = (tags: Metadata) =>
		job.downloadFilename
			? previewProcessedFilename(job.downloadFilename, {
					nameAsArtistTitle,
					artist: tags.artist,
					title: tags.title,
					outputFormat: job.outputFormat,
					sourceIsLossless: job.sourceIsLossless,
				})
			: '';
	const outputFilenamePreview = filenamePreviewFor(metadata);
	const isHandlingGate =
		step === 'gate' && GATE_PROGRESS_STAGES.has(job.progress?.stage ?? '');
	const isCancelling = job.progress?.stage === 'cancelling';
	const existingTagRows = (
		[
			{ key: 'title', label: 'Title' },
			{ key: 'artist', label: 'Artist' },
			{ key: 'album', label: 'Album' },
			{ key: 'genre', label: 'Genre' },
		] as const
	)
		.map(({ key, label }) => ({
			key,
			label,
			existingValue: job.existingMetadata?.[key]?.trim() || '',
		}))
		.filter(({ existingValue }) => existingValue);
	const hasExistingMetadata =
		existingTagRows.length > 0 || job.hasExistingArtwork;
	const phaseIndex = phaseIndexFor(step);
	const hasFailed = Boolean(job.jobId) && job.progress?.stage === 'error';
	// Converting the download can fail after the UI reached the save step.
	/** A download is under way or waits for the user, so History cannot start one. */
	const jobIsActive = isLoading || (step !== 'url' && step !== 'complete');
	// While a finished job's details load, the gate step must not offer recovery.
	const showRecovery =
		(step === 'gate' &&
			!isHandlingGate &&
			!(loadingDetailsFor !== null && loadingDetailsFor === job.jobId)) ||
		((step === 'download' || step === 'metadata') && hasFailed);
	const retryModes = hasFailed
		? RETRY_ORDER.filter(
				(mode) =>
					availableBrowserModes.includes(mode) &&
					mode !== (lastAttemptedBrowserMode ?? browserMode),
			)
		: [];
	const isWorking = isHandlingGate || (step === 'download' && !hasFailed);
	const canWatchBrowser =
		isWorking &&
		Boolean(browserViewUrl) &&
		(lastAttemptedBrowserMode ?? browserMode) === 'headed' &&
		!browserViewOpen;
	const outputExtension =
		(job.outputFilename || job.downloadFilename)
			?.match(/\.([^.]+)$/)?.[1]
			?.toUpperCase() ?? null;
	const showTrack = Boolean(job.track) && step !== 'url';
	const trackArtist = job.track
		? job.track.user.fullName || job.track.user.username
		: '';
	const trackArtworkUrl = job.track
		? (job.track.artworkUrl || job.track.user.avatarUrl).replace(
				'large',
				't500x500',
			)
		: null;
	const isEditingTags = step === 'metadata' || step === 'complete';
	const labelTitle = isEditingTags
		? metadata.title || ''
		: metadata.title || job.track?.title || '';
	const labelArtist = isEditingTags
		? metadata.artist || ''
		: metadata.artist || trackArtist;
	const outputFormatHint =
		OUTPUT_FORMAT_OPTIONS.find(({ value }) => value === outputFormat)?.hint ??
		'';
	const hasDownloadTotal = typeof job.progress?.totalBytes === 'number';
	const downloadPercent = formatPercent(job.progress?.percent);
	const toMegabytes = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);

	// Tick the elapsed time only while a job is running.
	useEffect(() => {
		if (!isWorking) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [isWorking]);

	// No automatic download, but the button is one key press away.
	useEffect(() => {
		if (step === 'complete') downloadLinkRef.current?.focus();
	}, [step]);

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

	// Back to the search, keeping the embedded panel open
	const resetToSearch = () => {
		// A search still loading must not replace the results restored here.
		searchRequestRef.current++;
		setSearchLoading(null);
		cancelRequestedRef.current = false;
		setGateTouchedAccount(false);
		setTrackCleanup('idle');
		// Return to the last search so another result can be picked.
		setSoundcloudUrl(search?.query ?? '');
		setGateUrlInput('');
		setSkipAutomaticGateFetch(false);
		setJob({
			jobId: null,
			track: null,
			gateUrl: null,
			defaultMetadata: null,
			existingMetadata: null,
			hasExistingArtwork: false,
			outputFormat,
			progress: null,
			downloadFilename: null,
			outputFilename: null,
			fileSize: null,
			sourceIsLossless: null,
			warning: null,
			error: null,
		});
		setMetadata({ title: '', artist: '', album: '', genre: '' });
		setTagCleanup(null);
		setGateLog([]);
		setStartedAt(null);
		setCustomArtwork(null);
		if (artworkInputRef.current) {
			artworkInputRef.current.value = '';
		}
		setBrowserViewOpen(false);
		setStep('url');
	};

	// Start over; the userscript then moves on to its next track
	const handleReset = () => {
		notifyParent('new-download');
		resetToSearch();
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

	/** Starts a sign-in on the server and waits until it ends. */
	const signIn = async (provider: LoginProvider) => {
		const name = provider === 'soundcloud' ? 'SoundCloud' : 'Spotify';
		setSettingsOpen(false);
		if (browserViewUrl) setBrowserViewOpen(true);
		const toastId = toast.loading(`Signing in to ${name}`, {
			description: browserViewUrl
				? 'Sign in in the remote browser view.'
				: 'Sign in in the browser window on the server.',
		});
		setSigningIn(provider);
		try {
			const response = await fetch(`${API_BASE}/api/logins/${provider}`, {
				method: 'POST',
			});
			if (!response.ok) {
				const data = await response.json().catch(() => ({}));
				throw new Error(
					(data as { error?: string }).error ||
						'The server could not start the sign-in.',
				);
			}
			let logins: Logins | null = null;
			let failedPolls = 0;
			while (!logins || logins.signingIn) {
				await new Promise((resolve) => setTimeout(resolve, 2000));
				const poll = await fetch(`${API_BASE}/api/logins`);
				if (poll.ok) {
					logins = (await poll.json()) as Logins;
					failedPolls = 0;
				} else if (++failedPolls >= 5) {
					throw new Error('The server stopped answering. Check its log.');
				}
			}
			const last = logins.last;
			if (last?.provider === provider && last.ok) {
				toast.success(`Signed in to ${name}`, { id: toastId });
			} else {
				toast.error(`${name} sign-in did not finish`, {
					id: toastId,
					description: last?.message,
				});
			}
		} catch (err) {
			toast.error(`${name} sign-in did not finish`, {
				id: toastId,
				description:
					err instanceof Error ? err.message : 'Check the server log.',
			});
		} finally {
			setSigningIn(null);
			setBrowserViewOpen(false);
		}
	};

	const initializeLogins = async () => {
		if (browserViewUrl) {
			setBrowserViewOpen(true);
		}
		const toastId = toast.loading('Initializing logins');
		let stillRunning = false;

		try {
			const response = await fetch(`${API_BASE}/api/logins/initialize`, {
				method: 'POST',
			});
			const data = await response.json();

			if (response.status === 409) {
				// Still running from an earlier click: show where to finish it.
				stillRunning = true;
				toast.info('Initialize logins is already running', {
					id: toastId,
					description: data.error,
				});
				return;
			}
			if (!response.ok) {
				throw new Error(
					data.error || 'The server could not initialize the logins.',
				);
			}

			toast.success('Logins initialized', {
				id: toastId,
			});
		} catch (err) {
			toast.error('Login initialization failed', {
				id: toastId,
				description:
					err instanceof Error ? err.message : 'Check the server log.',
			});
		} finally {
			if (!stillRunning) setBrowserViewOpen(false);
		}
	};

	const browserOptionsSummary = [
		BROWSER_MODE_LABELS[browserMode],
		skipAutomaticGateFetch ? 'gate link by hand' : null,
	]
		.filter(Boolean)
		.join(', ');
	const closeServerMenu = () => serverMenuRef.current?.hidePopover();
	const headerTitleFor = (tags: Metadata) =>
		tags.title || job.track?.title || '';
	const headerArtistFor = (tags: Metadata) => tags.artist || trackArtist;
	const headerTitle = headerTitleFor(metadata);
	const headerArtist = headerArtistFor(metadata);
	// While a cleanup can be undone, its longer tags hold their lines.
	const tagsBeforeCleanup = tagCleanup?.before;

	return (
		<div
			className={`app${embedded ? ' is-embedded' : ''}${step === 'url' ? ' is-start' : ''}`}
		>
			<Toaster richColors closeButton theme="dark" />
			<ConfirmDialog
				ref={initializeLoginsDialogRef}
				title="Initialize logins?"
				confirmLabel={
					<>
						<LogIn />
						Initialize
					</>
				}
				onConfirm={() => void initializeLogins()}
			>
				<p>
					Opens a browser on the server to sign in to SoundCloud and Spotify.
					Use the remote browser button to watch it or solve a captcha.
				</p>
				{signInWarning && <p>{signInWarning}</p>}
			</ConfirmDialog>
			<ConfirmDialog
				ref={cleanupSoundcloudDialogRef}
				title="Clean up your SoundCloud account?"
				confirmLabel={
					<>
						<BrushCleaning />
						Clean up
					</>
				}
				onConfirm={() => void cleanupSoundcloud()}
			>
				<p>{CLEANUP_SOUNDCLOUD_DESCRIPTION}</p>
			</ConfirmDialog>
			<SettingsDialog
				open={settingsOpen}
				apiBase={API_BASE}
				onClose={() => setSettingsOpen(false)}
				onSignIn={(provider) => void signIn(provider)}
				signingIn={signingIn}
			/>
			<HistoryDialog
				open={historyOpen}
				apiBase={API_BASE}
				onClose={() => setHistoryOpen(false)}
				onDownloadAgain={
					jobIsActive
						? null
						: (url) => {
								setHistoryOpen(false);
								handleReset();
								setSoundcloudUrl(url);
								void createJob(url);
							}
				}
			/>
			{browserViewUrl ? (
				<RemoteBrowserPanel
					open={browserViewOpen}
					viewUrl={browserViewUrl}
					onOpen={() => setBrowserViewOpen(true)}
					onClose={() => setBrowserViewOpen(false)}
				/>
			) : null}

			<div className="app-object">
				<RecordSleeve
					out={recordOutFor(step, job.progress)}
					spinning={
						step === 'download' && job.progress?.stage === 'downloading'
					}
					artworkUrl={showTrack ? (customArtworkUrl ?? trackArtworkUrl) : null}
					title={labelTitle}
					artist={labelArtist}
					catalogNumber={
						job.jobId ? `SCG-${job.jobId.slice(0, 4).toUpperCase()}` : null
					}
				/>
			</div>

			<div className="app-notes">
				{!embedded && (
					<header className="masthead">
						<div className="masthead-text">
							<p className="masthead-name">
								<img
									className="masthead-logo"
									src="/favicon.svg"
									alt=""
									width={24}
									height={24}
								/>
								sc-gate-dl
							</p>
							<p className="masthead-tagline">
								Unlocks gated SoundCloud downloads and tags them.
							</p>
						</div>
						<button
							type="button"
							className="btn-icon masthead-menu-button"
							popoverTarget="server-menu"
							aria-label="Server tools"
							title="Server tools"
						>
							<Ellipsis size={20} />
						</button>
						<div
							id="server-menu"
							ref={serverMenuRef}
							popover="auto"
							className="menu"
						>
							<button
								type="button"
								className="menu-item"
								onClick={() => {
									closeServerMenu();
									setHistoryOpen(true);
								}}
							>
								<History />
								History
								<span className="menu-hint">
									Finished, failed and cancelled downloads.
								</span>
							</button>
							<button
								type="button"
								className="menu-item"
								onClick={() => {
									closeServerMenu();
									setSettingsOpen(true);
								}}
							>
								<Settings />
								Settings
								<span className="menu-hint">
									Accounts, gate details, bitrate and proxies.
								</span>
							</button>
							<button
								type="button"
								className="menu-item"
								onClick={() => {
									closeServerMenu();
									initializeLoginsDialogRef.current?.showModal();
								}}
							>
								<LogIn />
								Initialize logins
								<span className="menu-hint">
									Sign in to SoundCloud and Spotify on the server.
								</span>
							</button>
							<button
								type="button"
								className="menu-item"
								onClick={() => {
									closeServerMenu();
									cleanupSoundcloudDialogRef.current?.showModal();
								}}
							>
								<BrushCleaning />
								Clean up SoundCloud
								<span className="menu-hint">
									Undo the follows, likes, comments and reposts the gates left.
								</span>
							</button>
						</div>
					</header>
				)}

				{showTrack && job.track && (
					<div className="title-block">
						<h1 className="title">
							<KeepHeight
								reserve={tagsBeforeCleanup && headerTitleFor(tagsBeforeCleanup)}
							>
								{headerTitle}
							</KeepHeight>
						</h1>
						<p className="title-artist">
							<KeepHeight
								reserve={
									tagsBeforeCleanup && headerArtistFor(tagsBeforeCleanup)
								}
							>
								{headerArtist}
							</KeepHeight>
						</p>
					</div>
				)}

				<ol className="tracklist" aria-label="Progress">
					{PHASES.map(({ label }, index) => (
						<li
							key={label}
							className={`tracklist-item${index < phaseIndex ? ' is-done' : ''}${index === phaseIndex ? ' is-current' : ''}`}
							aria-current={index === phaseIndex ? 'step' : undefined}
						>
							<span className="tracklist-number">{index + 1}</span>
							<span className="tracklist-label">{label}</span>
						</li>
					))}
				</ol>

				<GateAttentionMessage
					attention={
						job.progress?.requiresAttention && job.progress.attentionId
							? { id: job.progress.attentionId, message: job.progress.message }
							: undefined
					}
					onShowBrowser={
						browserViewUrl && browserMode === 'headed'
							? () => setBrowserViewOpen(true)
							: undefined
					}
				/>
				{job.error && (
					<Banner
						kind="error"
						message={job.error}
						onDismiss={() => setJob((prev) => ({ ...prev, error: null }))}
					/>
				)}
				{job.warning && (
					<Banner
						kind="warning"
						message={job.warning}
						onDismiss={() => setJob((prev) => ({ ...prev, warning: null }))}
					/>
				)}

				<div className="notes">
					{/* Find: SoundCloud link or search */}
					{step === 'url' && (
						<form onSubmit={handleSoundcloudSubmit} className="step-block">
							<div className="field">
								<label htmlFor="soundcloud-url">
									SoundCloud link or search
								</label>
								<div className="input-row">
									<input
										ref={soundcloudInputRef}
										id="soundcloud-url"
										type="text"
										name="soundcloud-track-url"
										value={soundcloudUrl}
										onChange={(e) => setSoundcloudUrl(e.target.value)}
										onKeyDown={(e) => {
											if (e.key === 'Escape' && search) {
												e.preventDefault();
												clearSearch();
											}
										}}
										placeholder="Paste a track or playlist link, or search"
										autoComplete="off"
										required
										disabled={isLoading}
									/>
									<button
										type="submit"
										className="btn-primary"
										disabled={isLoading || searchLoading !== null}
									>
										{isLoading ? (
											<>
												<span className="spinner" aria-hidden="true" />
												Looking up
											</>
										) : searchLoading === 'new' ? (
											<>
												<span className="spinner" aria-hidden="true" />
												{inputIsTrackUrl ? 'Loading' : 'Searching'}
											</>
										) : inputIsPlaylistUrl ? (
											<>
												<ListMusic />
												Show tracks
											</>
										) : inputIsTrackUrl ? (
											<>
												<Download />
												Get download
											</>
										) : (
											<>
												<Search />
												Search
											</>
										)}
									</button>
								</div>
							</div>
							<OptionsDisclosure
								title="Options"
								storageKey="sc-gate-dl-options-open"
								current={`${OUTPUT_FORMAT_OPTIONS.find(({ value }) => value === outputFormat)?.label ?? outputFormat} · ${browserOptionsSummary}`}
							>
								<fieldset className="field">
									<legend>Format</legend>
									<div className="choices">
										{OUTPUT_FORMAT_OPTIONS.map(({ value, label }) => (
											<label key={value} className="choice">
												<input
													type="radio"
													name="output-format"
													value={value}
													checked={outputFormat === value}
													onChange={() => updateOutputFormat(value)}
													disabled={isLoading || isCancelling}
												/>
												<span>{label}</span>
											</label>
										))}
									</div>
									<p className="field-hint">{outputFormatHint}</p>
								</fieldset>
								<BrowserModeField
									name="browser-mode"
									browserMode={browserMode}
									availableBrowserModes={availableBrowserModes}
									disabled={isLoading}
									onChange={updateBrowserMode}
								/>
								<label className="checkbox-row" htmlFor="skip-gate-fetch">
									<input
										id="skip-gate-fetch"
										type="checkbox"
										checked={skipAutomaticGateFetch}
										onChange={(e) =>
											setSkipAutomaticGateFetch(e.target.checked)
										}
										disabled={isLoading}
									/>
									<span>
										Enter the gate link myself
										<span className="checkbox-hint">
											Skips the automatic search on the SoundCloud page.
										</span>
									</span>
								</label>
							</OptionsDisclosure>
						</form>
					)}
					{step === 'url' && !search && searchLoading === 'new' && (
						<ul className="search-result-list is-loading" aria-hidden="true">
							{[62, 44, 70, 52, 58].map((width) => (
								<li key={width}>
									<span className="search-result">
										<span className="search-result-artwork" />
										<span className="search-result-info">
											<span
												className="skeleton"
												style={{ width: `${width}%` }}
											/>
											<span className="skeleton" style={{ width: '24%' }} />
										</span>
									</span>
								</li>
							))}
						</ul>
					)}
					{step === 'url' && search && (
						<section className="search-results" aria-label="Search results">
							<div className="search-results-header">
								{search.playlist ? (
									<div>
										<h2 className="step-heading search-results-heading">
											{search.playlist.title}
										</h2>
										<p className="field-hint">
											{[
												search.playlist.uploader,
												`${search.playlist.trackCount} track${search.playlist.trackCount === 1 ? '' : 's'}`,
												search.playlist.trackCount > search.results.length
													? `${search.playlist.trackCount - search.results.length} not available`
													: null,
											]
												.filter(Boolean)
												.join(' · ')}
										</p>
									</div>
								) : (
									<h2 className="step-heading search-results-heading">
										{search.results.length > 0
											? `Results for “${search.query}”`
											: `No tracks found for “${search.query}”`}
									</h2>
								)}
								<button
									type="button"
									className="btn-text"
									disabled={isLoading}
									onClick={clearSearch}
								>
									<X />
									Clear
								</button>
							</div>
							{search.results.length > 0 ? (
								<ul
									className="search-result-list"
									data-stale={searchLoading === 'new' || undefined}
								>
									{search.results.map((result) => (
										<li key={result.id}>
											<button
												type="button"
												className="search-result"
												disabled={isLoading}
												onClick={() => handleSearchResultSelect(result)}
											>
												{result.artworkUrl ? (
													<img
														src={searchThumbnailUrl(
															API_BASE,
															result.artworkUrl,
														)}
														alt=""
														className="search-result-artwork"
														loading="lazy"
													/>
												) : (
													<span className="search-result-artwork">
														<Music2 aria-hidden="true" />
													</span>
												)}
												<span className="search-result-info">
													<span className="search-result-title">
														{result.title}
													</span>
													<span className="search-result-artist">
														{result.artist}
													</span>
												</span>
												<span className="search-result-meta">
													{SEARCH_SOURCE_LABELS[result.source] ? (
														<span
															className={`search-result-source search-result-source-${result.source}`}
														>
															{SEARCH_SOURCE_LABELS[result.source]}
														</span>
													) : null}
													<span className="search-result-duration">
														{formatDuration(result.durationMs)}
													</span>
												</span>
											</button>
										</li>
									))}
								</ul>
							) : (
								<p className="step-text">
									{search.playlist
										? 'None of its tracks can be loaded. They may be private or removed.'
										: 'Try other words, or paste the track link.'}
								</p>
							)}
							{search.nextOffset !== null ? (
								<button
									type="button"
									className="btn-secondary"
									disabled={isLoading || searchLoading !== null}
									onClick={loadMoreSearchResults}
								>
									{searchLoading === 'more' ? (
										<>
											<span className="spinner" aria-hidden="true" />
											Loading
										</>
									) : (
										<>
											<ChevronDown />
											Load more results
										</>
									)}
								</button>
							) : null}
						</section>
					)}

					{/* Unlock: no gate link found, or the gate failed */}
					{showRecovery && (
						<div className="step-block">
							<div>
								<h2 className="step-heading">
									{hasFailed ? 'Try another way' : 'Add the gate link'}
								</h2>
								<p className="step-text">
									{hasFailed
										? 'These are ordered from the most likely to work.'
										: skipAutomaticGateFetch
											? 'Automatic lookup is off. Paste the gate link, or get the SoundCloud stream instead.'
											: 'Could not find a gate link on this track. Paste one from Hypeddit, Droploud, GateRush, DownloadGater, StillHype, PumpYourSound, MyPressKit, Fangate, Backyard Mix, Artistfy or Bandcamp, or a direct file link.'}
								</p>
							</div>
							<ol className="recovery">
								{retryModes.map((mode, index) => (
									<li key={mode} className="recovery-option">
										<div className="recovery-text">
											<p className="recovery-title">
												{BROWSER_MODE_RETRY_LABELS[mode]}
											</p>
											<p className="recovery-hint">
												{BROWSER_MODE_RETRY_HINTS[mode]}
											</p>
										</div>
										<button
											type="button"
											className={index === 0 ? 'btn-primary' : 'btn-secondary'}
											disabled={isLoading}
											onClick={() => {
												updateBrowserMode(mode);
												void startDownload(job.jobId as string, mode);
											}}
										>
											<RefreshCw />
											Retry
										</button>
									</li>
								))}
								<li className="recovery-option is-wide">
									<form
										onSubmit={handleGateUrlSubmit}
										className="recovery-form"
									>
										<div className="field">
											<label htmlFor="gate-url" className="recovery-title">
												{hasFailed
													? 'Paste a different gate link'
													: 'Paste the gate link'}
											</label>
											<div className="input-row">
												<input
													id="gate-url"
													type="url"
													name="gate-url"
													value={gateUrlInput}
													onChange={(e) => setGateUrlInput(e.target.value)}
													placeholder="https://hypeddit.com/…"
													autoComplete="off"
													required
													disabled={isLoading}
												/>
												<button
													type="submit"
													className={
														retryModes.length > 0
															? 'btn-secondary'
															: 'btn-primary'
													}
													disabled={isLoading}
												>
													{isLoading ? (
														<>
															<span className="spinner" aria-hidden="true" />
															Starting
														</>
													) : (
														<>
															<LockOpen />
															Start
														</>
													)}
												</button>
											</div>
										</div>
										<OptionsDisclosure
											title="Browser options"
											storageKey="sc-gate-dl-browser-options-open"
											current={BROWSER_MODE_LABELS[browserMode]}
										>
											<BrowserModeField
												name="browser-mode-gate"
												browserMode={browserMode}
												availableBrowserModes={availableBrowserModes}
												disabled={isLoading}
												onChange={updateBrowserMode}
											/>
										</OptionsDisclosure>
									</form>
								</li>
								<li className="recovery-option">
									<div className="recovery-text">
										<p className="recovery-title">
											Get the SoundCloud stream instead
										</p>
										<p className="recovery-hint">
											Skips the gate and saves the audio SoundCloud plays, which
											is usually lower quality than the gated file.
										</p>
									</div>
									<button
										type="button"
										className="btn-secondary"
										disabled={isLoading || !soundcloudUrl.trim()}
										onClick={handleYtdlpSoundcloudDownload}
									>
										<AudioLines />
										Get the stream
									</button>
								</li>
							</ol>
							<button
								type="button"
								className="btn-text search-again"
								disabled={isLoading}
								onClick={() => {
									// Only clears the job on the page; `new-download` would
									// advance the userscript's queue or close its panel.
									notifyParent('cancelled');
									resetToSearch();
								}}
							>
								<ArrowLeft />
								{search ? 'Back to the results' : 'Pick another track'}
							</button>
						</div>
					)}

					{/* Unlock: gate handling, then download progress */}
					{(isHandlingGate || step === 'download') && !hasFailed && (
						<div className="step-block">
							{job.progress?.stage === 'waiting_bandcamp_track' ? (
								<>
									<p className="step-text">
										{job.progress.message ||
											'No track on this Bandcamp album matched. Pick the one to download.'}
									</p>
									<ol className="picklist">
										{(job.progress.bandcampAlbumTracks ?? []).map((track) => (
											<li key={track.url}>
												<button
													type="button"
													className="picklist-option"
													disabled={isLoading}
													onClick={() =>
														void handleBandcampTrackSelect(track.url)
													}
												>
													<span className="picklist-title">{track.title}</span>
													{track.score > 0 ? (
														<span className="picklist-score">
															{Math.round(track.score * 100)}% match
														</span>
													) : null}
												</button>
											</li>
										))}
									</ol>
									<button
										type="button"
										className="btn-secondary"
										onClick={() => void cancelDownload()}
										disabled={isLoading || isCancelling}
									>
										<X />
										Cancel download
									</button>
								</>
							) : (
								<>
									<div>
										<h2 className="step-heading" aria-live="polite">
											{job.progress?.requiresAttention &&
											job.progress.attentionId
												? 'Waiting for you'
												: isHandlingGate &&
														job.progress?.stage === 'handling_gates' &&
														gateLog.length > 0
													? 'Unlocking the download'
													: job.progress?.message ||
														(job.progress?.downloadBytes !== undefined
															? 'Downloading'
															: 'Starting')}
										</h2>
										{job.progress?.currentGate && (
											<p className="step-text">
												Gate: {gateStepLabel(job.progress.currentGate)}
											</p>
										)}
									</div>
									{isHandlingGate && gateLog.length > 0 && (
										<ol className="gate-log" aria-label="Gate actions">
											{gateLog.map((entry, index) => {
												const isRunning =
													index === gateLog.length - 1 &&
													job.progress?.stage === 'handling_gates';
												return (
													<li
														key={entry}
														className={`gate-log-item${isRunning ? ' is-running' : ' is-done'}`}
													>
														<span className="gate-log-mark" aria-hidden="true">
															{isRunning ? (
																<span className="spinner" />
															) : (
																<Check size={16} strokeWidth={2.5} />
															)}
														</span>
														<span>{entry}</span>
														<span className="visually-hidden">
															{isRunning ? ' (running)' : ' (done)'}
														</span>
													</li>
												);
											})}
										</ol>
									)}
									{isHandlingGate && (
										<div className="meter-group">
											<div
												className="meter"
												role="progressbar"
												aria-label="Gate progress"
												aria-valuetext={
													job.progress?.message || 'Handling gate'
												}
											>
												<div className="meter-fill is-indeterminate" />
											</div>
											{startedAt !== null ? (
												<p className="meter-stats">
													<span />
													<span>{formatElapsed(now - startedAt)} elapsed</span>
												</p>
											) : null}
										</div>
									)}
									{step === 'download' && (
										<div className="meter-group">
											{hasDownloadTotal ? (
												<div
													className="meter"
													role="progressbar"
													aria-label="Download progress"
													aria-valuemin={0}
													aria-valuemax={100}
													aria-valuenow={downloadPercent}
												>
													<div
														className="meter-fill"
														style={{ width: `${job.progress?.percent || 0}%` }}
													/>
												</div>
											) : (
												<div
													className="meter"
													role="progressbar"
													aria-label="Download progress"
													aria-valuetext={
														job.progress?.message || 'Downloading'
													}
												>
													<div className="meter-fill is-indeterminate" />
												</div>
											)}
											<p className="meter-stats">
												{hasDownloadTotal ? (
													<span>{downloadPercent}%</span>
												) : (
													<span />
												)}
												<span>
													{job.progress?.downloadBytes !== undefined
														? `${toMegabytes(job.progress.downloadBytes)}${
																typeof job.progress.totalBytes === 'number'
																	? ` of ${toMegabytes(job.progress.totalBytes)}`
																	: ''
															} MB`
														: null}
													{job.progress?.downloadBytes !== undefined &&
													startedAt !== null
														? ' · '
														: null}
													{startedAt !== null
														? `${formatElapsed(now - startedAt)} elapsed`
														: null}
												</span>
											</p>
										</div>
									)}
									<div className="actions">
										{canWatchBrowser ? (
											<button
												type="button"
												className="btn-secondary"
												onClick={() => setBrowserViewOpen(true)}
											>
												<Monitor />
												Watch the browser
											</button>
										) : null}
										<button
											type="button"
											className="btn-secondary"
											onClick={() => void cancelDownload()}
											disabled={isCancelling}
										>
											<X />
											Cancel download
										</button>
									</div>
								</>
							)}
						</div>
					)}

					{/* Save: audio processing */}
					{step === 'metadata' &&
						!hasFailed &&
						job.progress?.stage === 'processing_audio' && (
							<div className="step-block">
								<h2 className="step-heading" aria-live="polite">
									{job.progress.message}
								</h2>
								<div
									className="meter"
									role="progressbar"
									aria-label="Processing audio"
									aria-valuetext={job.progress.message}
								>
									<div className="meter-fill is-indeterminate" />
								</div>
							</div>
						)}
					{/* Save: tags */}
					{step === 'metadata' &&
						!hasFailed &&
						job.progress?.stage !== 'processing_audio' && (
							<form onSubmit={handleMetadataSubmit} className="step-block">
								{job.outputFormat === 'flac' &&
								job.sourceIsLossless === false ? (
									<p className="note">
										The downloaded source is lossy. Saving it as FLAC cannot
										bring back the lost quality.
									</p>
								) : null}
								<div className="artwork-row">
									<div className="artwork-thumb">
										{customArtworkUrl ? (
											<img
												key={customArtworkUrl}
												src={customArtworkUrl}
												alt="Custom artwork"
											/>
										) : job.jobId ? (
											<img
												src={`${API_BASE}/api/job/${job.jobId}/artwork`}
												alt="Track artwork"
											/>
										) : (
											<span>No artwork</span>
										)}
									</div>
									<div className="artwork-actions">
										<label className="btn-secondary btn-small artwork-upload">
											<input
												ref={artworkInputRef}
												type="file"
												accept="image/*"
												disabled={isLoading}
												onChange={(e) =>
													setCustomArtwork(e.target.files?.[0] || null)
												}
											/>
											<ImageUp />
											<span>Change artwork</span>
										</label>
										{customArtwork ? (
											<button
												type="button"
												className="btn-text"
												disabled={isLoading}
												onClick={() => {
													setCustomArtwork(null);
													if (artworkInputRef.current) {
														artworkInputRef.current.value = '';
													}
												}}
											>
												<RotateCcw />
												Reset artwork
											</button>
										) : job.hasExistingArtwork && job.jobId ? (
											<button
												type="button"
												className="btn-text existing-cover-button"
												disabled={isLoading}
												onClick={() => void copyExistingArtwork()}
											>
												<img
													src={`${API_BASE}/api/job/${job.jobId}/existing-artwork`}
													alt=""
													className="existing-cover"
												/>
												Use the file's cover
											</button>
										) : null}
									</div>
								</div>

								<div className="tag-fields">
									{(
										[
											{
												key: 'title',
												label: 'Title',
												placeholder: 'Track title',
											},
											{
												key: 'artist',
												label: 'Artist',
												placeholder: 'Artist name',
											},
											{
												key: 'album',
												label: 'Album',
												placeholder: 'Album name',
											},
											{ key: 'genre', label: 'Genre', placeholder: 'Genre' },
										] as const
									).map(({ key, label, placeholder }) => {
										const currentValue = metadata[key] || '';
										const defaultValue = defaultMetadataValues[key] || '';
										const isDirty = currentValue !== defaultValue;
										const existingValue =
											existingTagRows.find((row) => row.key === key)
												?.existingValue ?? '';
										return (
											<div className={`field field-${key}`} key={key}>
												<label htmlFor={`meta-${key}`}>{label}</label>
												<div
													className={`field-with-reset${isDirty ? ' has-reset' : ''}`}
												>
													<input
														id={`meta-${key}`}
														type="text"
														value={currentValue}
														disabled={isLoading}
														onChange={(e) =>
															setMetadata((prev) => ({
																...prev,
																[key]: e.target.value,
															}))
														}
														placeholder={placeholder}
													/>
													{isDirty ? (
														<button
															type="button"
															className="btn-reset-field"
															disabled={isLoading}
															title={`Reset ${label.toLowerCase()} to SoundCloud's`}
															aria-label={`Reset ${label.toLowerCase()} to SoundCloud's`}
															onClick={() =>
																setMetadata((prev) => ({
																	...prev,
																	[key]: defaultValue,
																}))
															}
														>
															<RotateCcw size={16} />
														</button>
													) : null}
												</div>
												{existingValue && existingValue !== currentValue ? (
													<p className="field-existing">
														<span className="field-existing-value">
															In the file: {existingValue}
														</span>
														<button
															type="button"
															className="btn-text"
															disabled={isLoading}
															aria-label={`Use the file's ${label.toLowerCase()}`}
															onClick={() =>
																setMetadata((prev) => ({
																	...prev,
																	[key]: existingValue,
																}))
															}
														>
															<ArrowUp />
															Use
														</button>
													</p>
												) : null}
											</div>
										);
									})}
								</div>

								<div className="filename-block">
									<p className="filename-preview">
										<KeepHeight
											reserve={
												tagsBeforeCleanup && (
													<FilenamePreview
														filename={filenamePreviewFor(tagsBeforeCleanup)}
													/>
												)
											}
										>
											<FilenamePreview filename={outputFilenamePreview} />
										</KeepHeight>
									</p>
									<label
										className="checkbox-row"
										htmlFor="name-as-artist-title"
									>
										<input
											id="name-as-artist-title"
											type="checkbox"
											checked={nameAsArtistTitle}
											disabled={isLoading}
											onChange={(e) =>
												updateNameAsArtistTitle(e.target.checked)
											}
										/>
										<span>Name the file "Artist - Title"</span>
									</label>
								</div>

								<div className="form-actions">
									<button
										type="submit"
										className="btn-primary"
										disabled={isLoading}
									>
										{isLoading ? (
											<>
												<span className="spinner" aria-hidden="true" />
												Writing tags
											</>
										) : (
											<>
												<Save />
												Write tags
											</>
										)}
									</button>
									{hasExistingMetadata ? (
										<button
											type="button"
											className="btn-secondary"
											disabled={isLoading}
											title="Save the file with the tags it came with"
											onClick={() => void processMetadata(true)}
										>
											<FileCheck />
											Keep the file's tags
										</button>
									) : null}
									{canUndoCleanup ? (
										<button
											type="button"
											className="btn-text btn-cleanup"
											disabled={isLoading}
											title="Put back the tags as they were before the cleanup"
											onClick={() => {
												setMetadata(tagCleanup.before);
												setTagCleanup(null);
											}}
										>
											<Undo2 />
											<span className="btn-cleanup-label">Undo cleanup</span>
										</button>
									) : canCleanupMetadata ? (
										<button
											type="button"
											className="btn-text btn-cleanup"
											disabled={isLoading}
											title="Remove promo text like [FREE DL] and artist names repeated in the title"
											onClick={() => {
												const cleaned = cleanMetadataFields(metadata);
												setTagCleanup({ before: metadata, after: cleaned });
												setMetadata(cleaned);
											}}
										>
											<Eraser />
											<span className="btn-cleanup-label">Clean up tags</span>
										</button>
									) : null}
								</div>
							</form>
						)}

					{/* Done */}
					{step === 'complete' && (
						<div className="step-block">
							<div>
								<p className="filename">
									{job.outputFilename || job.downloadFilename}
								</p>
								{outputExtension || job.fileSize !== null ? (
									<p className="file-facts">
										{[
											outputExtension,
											job.fileSize !== null
												? formatFileSize(job.fileSize)
												: null,
										]
											.filter(Boolean)
											.join(' · ')}
									</p>
								) : null}
							</div>
							<div className="actions">
								{/* Navigate independently of the panel; the API serves an attachment. */}
								<a
									ref={downloadLinkRef}
									href={`${API_BASE}/api/job/${job.jobId}/file`}
									target="_blank"
									rel="noopener noreferrer"
									className="btn-primary"
									onClick={() => notifyParent('file-download')}
								>
									<Download />
									Download
								</a>
								<button
									type="button"
									onClick={handleReset}
									className="btn-secondary"
								>
									<Plus />
									Get another track
								</button>
							</div>
							{gateTouchedAccount && trackCleanup !== 'done' ? (
								<div className="track-cleanup">
									<button
										type="button"
										className="btn-text"
										disabled={trackCleanup === 'working'}
										onClick={() => void cleanupTrack()}
									>
										{trackCleanup === 'working' ? (
											<span className="spinner" aria-hidden="true" />
										) : (
											<Undo2 />
										)}
										Undo this gate on SoundCloud
									</button>
									<p className="field-hint">
										Unfollows whom this gate followed, and removes your like,
										repost and comments on this track.
									</p>
								</div>
							) : null}
						</div>
					)}
				</div>

				{!embedded && (
					<footer className="credits">
						<p>
							Built for personal use.{' '}
							<a
								href="https://github.com/D3SOX/sc-gate-dl"
								target="_blank"
								rel="noopener noreferrer"
							>
								Source on GitHub
							</a>
						</p>
					</footer>
				)}
			</div>
		</div>
	);
}

/**
 * Lays `children` over a hidden copy of `reserve`, so the element keeps the
 * taller height of both and shorter text doesn't pull up what follows.
 */
function KeepHeight({
	children,
	reserve,
}: {
	children: ReactNode;
	reserve?: ReactNode;
}) {
	return (
		<span className="keep-height">
			<span>{children}</span>
			{reserve ? (
				<span className="keep-height-reserve" aria-hidden="true">
					{reserve}
				</span>
			) : null}
		</span>
	);
}

function FilenamePreview({ filename }: { filename: string }) {
	return (
		<>
			<span className="filename-preview-label">Saves as</span>{' '}
			<span className="filename-preview-name">{filename}</span>
		</>
	);
}

function Banner({
	kind,
	message,
	onDismiss,
}: {
	kind: 'error' | 'warning';
	message: string;
	onDismiss: () => void;
}) {
	return (
		<div
			className={`banner banner-${kind}`}
			role={kind === 'error' ? 'alert' : 'status'}
		>
			<span className="banner-icon" aria-hidden="true">
				!
			</span>
			<p className="banner-message">{message}</p>
			<button
				type="button"
				className="btn-icon banner-dismiss"
				aria-label="Dismiss"
				title="Dismiss"
				onClick={onDismiss}
			>
				<X size={16} />
			</button>
		</div>
	);
}

/** Settings tucked behind a disclosure whose summary shows the current choice. */
function OptionsDisclosure({
	title,
	current,
	storageKey,
	children,
}: {
	title: string;
	current: string;
	/** Remembers whether the disclosure was left open. */
	storageKey: string;
	children: React.ReactNode;
}) {
	// Only the initial state comes from React, so toggling stays with the browser.
	const [initiallyOpen] = useState(() => readStorage(storageKey) === 'true');
	return (
		<details
			className="options"
			open={initiallyOpen}
			onToggle={(event) =>
				writeStorage(storageKey, String(event.currentTarget.open))
			}
		>
			<summary>
				<span className="options-title">{title}</span>
				<span className="options-current">{current}</span>
			</summary>
			<div className="options-body">{children}</div>
		</details>
	);
}

type BrowserModeFieldProps = {
	name: string;
	browserMode: BrowserMode;
	availableBrowserModes: BrowserMode[];
	disabled: boolean;
	onChange: (mode: BrowserMode) => void;
};

function BrowserModeField({
	name,
	browserMode,
	availableBrowserModes,
	disabled,
	onChange,
}: BrowserModeFieldProps) {
	return (
		<fieldset className="field">
			<legend>Browser</legend>
			<div className="modes">
				{availableBrowserModes.map((mode) => (
					<label key={mode} className="mode">
						<input
							type="radio"
							name={name}
							value={mode}
							checked={browserMode === mode}
							onChange={() => onChange(mode)}
							disabled={disabled}
						/>
						<span>
							{BROWSER_MODE_LABELS[mode]}
							<span className="mode-hint">{BROWSER_MODE_HINTS[mode]}</span>
						</span>
					</label>
				))}
			</div>
		</fieldset>
	);
}
