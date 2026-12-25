import { useEffect, useState } from 'react';
import type {
	BrowserMode,
	JobDestination,
	OutputFormat,
} from '../../../src/types';
import { API_BASE } from './apiBase';
import {
	parseAvailableBrowserModes,
	parseBrowserViewUrl,
	parseReviewTags,
	parseSignInWarning,
	readRequestedBrowserMode,
	readRequestedOutputFormat,
	readStoredBrowserMode,
	readStoredOutputFormat,
} from './deepLink';
import { readStorage, writeStorage } from './storage';

const BROWSER_MODE_STORAGE_KEY = 'sc-gate-dl-browser-mode';
const OUTPUT_FORMAT_STORAGE_KEY = 'sc-gate-dl-output-format';
export const BROWSER_MODE_LABELS: Record<BrowserMode, string> = {
	headless: 'Headless',
	xvfb: 'Hidden window (Xvfb)',
	headed: 'Visible window',
};
export const BROWSER_MODE_HINTS: Record<BrowserMode, string> = {
	headless: 'Runs without a window.',
	xvfb: 'Runs a real window on a virtual display. Gates detect it less often than headless.',
	headed: 'Opens a window you can watch and take over when a gate needs you.',
};
export const BROWSER_MODE_RETRY_LABELS: Record<BrowserMode, string> = {
	headless: 'Retry headless',
	xvfb: 'Retry in a hidden window',
	headed: 'Retry in a visible window',
};
export const BROWSER_MODE_RETRY_HINTS: Record<BrowserMode, string> = {
	headless: 'Runs the gate again without a window.',
	xvfb: 'Gates detect a real window less often than headless.',
	headed: 'Watch the gate and step in when it needs you.',
};
/** Retry options, from the one most likely to get past a gate. */
export const RETRY_ORDER: BrowserMode[] = ['headed', 'xvfb', 'headless'];
/** The modes the server offered last time, so the first render already lists them. */
const BROWSER_MODES_STORAGE_KEY = 'sc-gate-dl-browser-modes';
const SAVE_TO_STORAGE_KEY = 'sc-gate-dl-save-to';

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

/** The mode from the URL or the last choice, else a visible window, if the server offers it. */
function readPreferredBrowserMode(modes: BrowserMode[]): BrowserMode {
	const requestedMode = readRequestedBrowserMode(window.location.search);
	if (requestedMode && modes.includes(requestedMode)) return requestedMode;
	const storedMode = readStoredBrowserMode(
		{ getItem: readStorage },
		BROWSER_MODE_STORAGE_KEY,
	);
	if (storedMode && modes.includes(storedMode)) return storedMode;
	return modes.includes('headed') ? 'headed' : 'headless';
}

export const OUTPUT_FORMAT_OPTIONS: {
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

export type ServerOptions = ReturnType<typeof useServerOptions>;

/** What the server offers, and the choices for the next download. */
export function useServerOptions() {
	const [browserMode, setBrowserMode] = useState<BrowserMode>(() =>
		readPreferredBrowserMode(readCachedBrowserModes()),
	);
	const [availableBrowserModes, setAvailableBrowserModes] = useState(
		readCachedBrowserModes,
	);
	const [browserModeHydrated, setBrowserModeHydrated] = useState(false);
	const [browserViewUrl, setBrowserViewUrl] = useState<string | null>(null);
	const [libraryAvailable, setLibraryAvailable] = useState(false);
	/** Whether finished tags stop for a review; off with SC_GATE_DL_REVIEW_TAGS=false. */
	const [reviewTags, setReviewTags] = useState(true);
	const [signInWarning, setSignInWarning] = useState<string | null>(null);
	const [saveToChoice, setSaveToChoice] = useState<JobDestination>(() =>
		readStorage(SAVE_TO_STORAGE_KEY) === 'library' ? 'library' : 'client',
	);
	const [skipAutomaticGateFetch, setSkipAutomaticGateFetch] = useState(false);
	const [outputFormat, setOutputFormat] = useState<OutputFormat>(
		() =>
			readRequestedOutputFormat(window.location.search) ??
			readStoredOutputFormat(
				{ getItem: readStorage },
				OUTPUT_FORMAT_STORAGE_KEY,
			) ??
			'mp3-320',
	);

	useEffect(() => {
		let cancelled = false;

		const hydrateBrowserModes = async () => {
			let modes: BrowserMode[] = ['headless', 'headed'];
			let viewUrl: string | null = null;
			let signInWarning: string | null = null;
			let libraryAvailable = false;
			let reviewTags = true;
			try {
				const response = await fetch(`${API_BASE}/api/capabilities`);
				if (response.ok) {
					const capabilities = await response.json();
					modes = parseAvailableBrowserModes(capabilities);
					writeStorage(BROWSER_MODES_STORAGE_KEY, JSON.stringify(modes));
					reviewTags = parseReviewTags(capabilities);
					libraryAvailable = capabilities.libraryDestination === true;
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
			setLibraryAvailable(libraryAvailable);
			setReviewTags(reviewTags);
			const preferredMode = readPreferredBrowserMode(modes);
			setBrowserMode(preferredMode);
			if (preferredMode === readRequestedBrowserMode(window.location.search)) {
				writeStorage(BROWSER_MODE_STORAGE_KEY, preferredMode);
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
		writeStorage(BROWSER_MODE_STORAGE_KEY, mode);
	};

	const updateOutputFormat = (format: OutputFormat) => {
		setOutputFormat(format);
		writeStorage(OUTPUT_FORMAT_STORAGE_KEY, format);
	};

	const updateSaveTo = (destination: JobDestination) => {
		setSaveToChoice(destination);
		writeStorage(SAVE_TO_STORAGE_KEY, destination);
	};

	return {
		skipAutomaticGateFetch,
		setSkipAutomaticGateFetch,
		browserMode,
		updateBrowserMode,
		availableBrowserModes,
		browserModeHydrated,
		browserViewUrl,
		outputFormat,
		updateOutputFormat,
		saveTo: libraryAvailable ? saveToChoice : 'client',
		updateSaveTo,
		libraryAvailable,
		reviewTags,
		signInWarning,
	};
}
