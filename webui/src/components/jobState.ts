import type {
	Job,
	JobProgress,
	Metadata,
	OutputFormat,
} from '../../../src/types';

export type Step = 'url' | 'gate' | 'download' | 'metadata' | 'complete';

export const GATE_PROGRESS_STAGES = new Set<string>([
	'queued',
	'initializing_browser',
	'handling_gates',
	'waiting_bandcamp_track',
	'cancelling',
]);

export const ACTIVE_JOB_STAGES = new Set<string>([
	...GATE_PROGRESS_STAGES,
	'downloading',
	'processing_audio',
]);

export interface JobState {
	jobId: string | null;
	soundcloudUrl: string;
	track: Job['track'];
	defaultMetadata: Metadata | null;
	existingMetadata: Metadata | null;
	hasExistingArtwork: boolean;
	outputFormat: OutputFormat;
	progress: JobProgress | null;
	downloadFilename: string | null;
	outputFilename: string | null;
	/** Set once the file moved into the server's music library. */
	libraryFilename: string | null;
	fileSize: number | null;
	sourceIsLossless: boolean | null;
	warning: string | null;
	error: string | null;
}

export function emptyJob(outputFormat: OutputFormat): JobState {
	return {
		jobId: null,
		soundcloudUrl: '',
		track: null,
		defaultMetadata: null,
		existingMetadata: null,
		hasExistingArtwork: false,
		outputFormat,
		progress: null,
		downloadFilename: null,
		outputFilename: null,
		libraryFilename: null,
		fileSize: null,
		sourceIsLossless: null,
		warning: null,
		error: null,
	};
}

export const EMPTY_TAGS: Metadata = {
	title: '',
	artist: '',
	album: '',
	genre: '',
};

/** What the user sees as progress: each phase spans one or more steps. */
export const PHASES: { label: string; steps: Step[] }[] = [
	{ label: 'Find', steps: ['url'] },
	{ label: 'Unlock', steps: ['gate', 'download'] },
	{ label: 'Save', steps: ['metadata'] },
];

export function phaseIndexFor(step: Step): number {
	if (step === 'complete') return PHASES.length;
	return PHASES.findIndex(({ steps }) => steps.includes(step));
}

export function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Hypeddit's own short codes, and the platform names of the other gates. */
const GATE_STEP_LABELS: Record<string, string> = {
	sc: 'SoundCloud',
	soundcloud: 'SoundCloud',
	ig: 'Instagram',
	tk: 'TikTok',
	tiktok: 'TikTok',
	yt: 'YouTube',
	youtube: 'YouTube',
	fb: 'Facebook',
	tw: 'X (Twitter)',
	dn: 'Donation',
	ap: 'Apple Music',
	dz: 'Deezer',
	sp: 'Spotify',
	bc: 'Bandcamp',
	dw: 'Download',
};

/** Artistfy names its steps like `soundcloud_follow`. */
export function gateStepLabel(gate: string): string {
	return (
		GATE_STEP_LABELS[gate.toLowerCase().split('_')[0] ?? ''] ??
		gate.charAt(0).toUpperCase() + gate.slice(1)
	);
}

/** How far the record has slid out of its sleeve for the current step. */
export function recordOutFor(step: Step, progress: JobProgress | null): number {
	if (step === 'url') return 0;
	if (step === 'gate') return 0.14;
	if (step === 'download') {
		if (typeof progress?.totalBytes !== 'number') return 0.3;
		return 0.14 + 0.86 * Math.min(1, (progress.percent || 0) / 100);
	}
	return 1;
}
