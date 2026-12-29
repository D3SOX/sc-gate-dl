export interface LocalCookieData {
	name: string;
	value: string;
	domain: string;
	path?: string;
	expirationDate?: number;
	httpOnly?: boolean;
	secure?: boolean;
	sameSite?: string;
}

export const BROWSER_MODES = ['headless', 'xvfb', 'headed'] as const;
export type BrowserMode = (typeof BROWSER_MODES)[number];

export function isBrowserMode(value: unknown): value is BrowserMode {
	return (BROWSER_MODES as readonly unknown[]).includes(value);
}

export interface GateConfig {
	/** Optional — only needed for gates that ask for a name. */
	name?: string;
	/** Optional — only needed for gates that ask for an email. */
	email?: string;
	comment: string;
	browserMode: BrowserMode;
	/** Persistent Chromium profile. Defaults to `./browser-data`. */
	userDataDir?: string;
}

export interface Metadata {
	title?: string;
	artist?: string;
	album?: string;
	genre?: string;
}

/** `mp3-320` keeps its name for API clients; its bitrate is `SC_GATE_DL_BITRATE`. */
export const OUTPUT_FORMATS = [
	'original',
	'mp3-320',
	'm4a-aac',
	'flac',
] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export function isOutputFormat(value: unknown): value is OutputFormat {
	return OUTPUT_FORMATS.includes(value as OutputFormat);
}

/**
 * Unattended jobs finish without the Web UI: `library` moves the tagged file
 * into `SC_GATE_DL_LIBRARY_DIR`, `client` keeps it for `/api/job/:id/file`.
 */
export type JobDestination = 'library' | 'client';

export function isJobDestination(value: unknown): value is JobDestination {
	return value === 'library' || value === 'client';
}

/**
 * Where a download would most likely come from, judged only from the search
 * listing. `none` does not rule out a gate behind a short link.
 */
export type SearchSource = 'download' | 'gate' | 'none';

/** What `/api/stream` plays: the track, a 30-second preview, or nothing. */
export type TrackPlayback = 'full' | 'preview' | 'none';

export interface SearchResult {
	id: number;
	url: string;
	title: string;
	artist: string;
	uploader: string;
	artworkUrl: string | null;
	durationMs: number;
	genre: string | null;
	tags: string[];
	description: string | null;
	source: SearchSource;
	playback: TrackPlayback;
	/** The server's history has it as downloaded. */
	downloaded?: boolean;
}

export interface SearchResponse {
	results: SearchResult[];
	nextOffset: number | null;
}

/** A track of the feed and why it is there. */
export interface FeedItem extends SearchResult {
	postedAt: string | null;
	/** Who reposted it; null when its own uploader posted it. */
	repostedBy: string | null;
}

/** `GET /api/feed` */
export interface FeedResponse {
	results: FeedItem[];
	nextCursor: string | null;
}

/** `GET /api/playlist`: a SoundCloud playlist or album and its tracks. */
export interface PlaylistResponse {
	title: string;
	url: string;
	uploader: string;
	/** Tracks SoundCloud lists, including private or removed ones not in [results]. */
	trackCount: number;
	results: SearchResult[];
}

export type JobStage =
	| 'pending'
	| 'queued'
	| 'fetching_track'
	| 'waiting_gate'
	| 'waiting_bandcamp_track'
	| 'initializing_browser'
	| 'handling_gates'
	| 'downloading'
	| 'processing_audio'
	/** An unattended job with `reviewTags` waits for `/api/job/:id/metadata`. */
	| 'waiting_metadata'
	| 'ready'
	| 'error'
	| 'cancelling'
	| 'cancelled';

/** A Bandcamp album track to pick when the title does not name exactly one. */
export interface BandcampAlbumTrackChoice {
	title: string;
	url: string;
}

export interface JobProgress {
	stage: JobStage;
	message: string;
	percent: number;
	currentGate?: string;
	downloadBytes?: number;
	totalBytes?: number;
	// True when the download was handled without a browser. Such downloads never
	// touch the SoundCloud account, so the UI can skip the cleanup prompt.
	browserless?: boolean;
	/** True once a visible headed browser is running and can be viewed remotely. */
	browserActive?: boolean;
	/** A manual action is needed in the gate browser. Cleared by normal progress. */
	requiresAttention?: boolean;
	/** Stable for one uninterrupted wait, so clients alert only once. */
	attentionId?: string;
	/** Present while stage is `waiting_bandcamp_track`. */
	bandcampAlbumTracks?: BandcampAlbumTrackChoice[];
	/** One-based position among jobs waiting for the server's download slot. */
	queuePosition?: number;
}

export type ProgressCallback = (
	stage: JobStage,
	message: string,
	percent: number,
	extra?: Partial<JobProgress>,
) => void;

export interface Artwork {
	buffer: ArrayBuffer;
	fileName: string;
}

/** The account a job's gates ran on and the users they made it follow. */
export interface GateFollows {
	accountId: string | null;
	/** Null when an attempt could not tell whom its gate followed. */
	followed: Set<number> | null;
}

export interface Job {
	id: string;
	soundcloudUrl: string;
	gateUrl: string | null;
	browserMode: BrowserMode;
	outputFormat: OutputFormat;
	/** Set for unattended jobs; null for jobs driven by the Web UI. */
	destination: JobDestination | null;
	/** File name inside the library folder once a `library` job is ready. */
	libraryFilename: string | null;
	/** An unattended job stops at `waiting_metadata` instead of tagging itself. */
	reviewTags: boolean;
	/** Part of a batch: it looks for its gate when its turn comes and never waits for a person. */
	batch: boolean;
	/** A batch job without a gate takes the SoundCloud stream instead of `waiting_gate`. */
	streamFallback: boolean;
	/** Set when the user cancels; download loop should stop and close the browser. */
	cancelled: boolean;
	/** How often the server crashed while this job ran. */
	crashes: number;
	/** Started or retried by the user, so it does not wait like the rest of its batch. */
	startedByHand: boolean;
	/** Set while a gate runs, with the SoundCloud account it acts on, if known. */
	openGate: { accountId: string | null } | null;
	/** What undoing this job's gates needs, across every attempt. */
	gateFollows: GateFollows | null;
	track: {
		title: string;
		artworkUrl: string | null;
		user: {
			username: string;
			fullName?: string;
			avatarUrl: string;
		};
	} | null;
	defaultMetadata: Metadata | null;
	existingMetadata: Metadata | null;
	progress: JobProgress;
	downloadFilename: string | null;
	outputFilename: string | null;
	/** Whether the source codec is lossless; null for original output. */
	sourceIsLossless: boolean | null;
	/** The probed codec, such as `aac`; null for original output. */
	sourceCodec: string | null;
	artwork: Artwork | null;
	/** Cover art embedded in the downloaded MP3, when present. */
	existingArtwork: Artwork | null;
	/** Set once `/api/job/:id/metadata` started finalizing the file. */
	tagsSubmitted: boolean;
	error: string | null;
	createdAt: Date;
	updatedAt: Date;
}

/** A job in `GET /api/jobs`. */
export interface QueueItem {
	id: string;
	soundcloudUrl: string;
	title: string;
	artist: string | null;
	artworkUrl: string | null;
	batch: boolean;
	destination: JobDestination | null;
	progress: JobProgress;
	/** The finished file's name, in the library or ready at `/api/job/:id/file`. */
	filename: string | null;
	/** Whether `/api/job/:id/file` still has the file. */
	downloadable: boolean;
	/** A browser gate ran, so it may have followed, liked or reposted. */
	usedAccount: boolean;
}

/** A `.env` setting the Web UI's Settings can change (`GET /api/settings`). */
export interface SettingField {
	key: string;
	group: 'gate' | 'handles' | 'audio' | 'network' | 'history';
	label: string;
	kind: 'text' | 'email' | 'proxy' | 'switch' | 'bitrate';
	hint?: string;
	placeholder?: string;
	/** A switch's state while the key is unset. */
	defaultOn?: boolean;
	/** Needed before a gate can run. */
	required?: boolean;
}

/** A setting's current value. A proxy's value is never sent, only whether it is set. */
export interface SettingValue {
	key: string;
	value: string | boolean | null;
	set: boolean;
}

/** `feed` is the user's own SoundCloud account; see `managedAccount.ts`. */
export type LoginProvider = 'soundcloud' | 'feed' | 'spotify';
export type SoundcloudLoginState =
	'valid' | 'missing' | 'invalid' | 'unverifiable';
export type SpotifyLoginState = 'present' | 'missing' | 'invalid' | 'expired';

/** `GET /api/logins` */
export interface Logins {
	soundcloud: SoundcloudLoginState;
	spotify: SpotifyLoginState;
	/** The user's own SoundCloud account and its name. */
	feed: SoundcloudLoginState;
	feedAccount: string | null;
	signingIn: LoginProvider | null;
	last: { provider: LoginProvider; ok: boolean; message: string } | null;
	warning: string | null;
}

/** What an account cleanup did, and how many items SoundCloud refused. */
export interface CleanupResult {
	unfollowed: number;
	unliked: number;
	deletedComments: number;
	deletedReposts: number;
	failed: number;
	/** Why the first refused item failed. */
	firstError: string | null;
	/** One track's cleanup could not tell whom its gate followed, so it unfollowed nobody. */
	unfollowsSkipped?: boolean;
}

/** `GET /api/capabilities` */
export interface Capabilities {
	browserModes: BrowserMode[];
	/** The remote browser's viewer; `{host}` stands for the Web UI's own host. */
	browserViewUrl: string | null;
	search: boolean;
	libraryDestination: boolean;
	reviewTags: boolean;
	stream: boolean;
	feed: boolean;
	/** Why signing in to SoundCloud is limited here. Nevumi shows it. */
	signInWarning: string | null;
}

export type HistoryStatus = 'ready' | 'error' | 'cancelled';

/** A finished download in `GET /api/history`. */
export interface HistoryEntry {
	/** The job's id; a job that finishes again replaces its entry. */
	id: string;
	soundcloudUrl: string;
	title: string | null;
	artist: string | null;
	artworkUrl: string | null;
	status: HistoryStatus;
	error: string | null;
	/** ISO time the job finished. */
	finishedAt: string;
}
