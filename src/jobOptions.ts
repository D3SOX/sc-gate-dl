import {
	type BrowserMode,
	isBrowserMode,
	isJobDestination,
	isOutputFormat,
	type JobDestination,
	OUTPUT_FORMATS,
	type OutputFormat,
} from './types';

/** A requested browser mode, or the error message for a 400 response. */
export function parseBrowserMode(
	value: unknown,
	availableModes: readonly BrowserMode[],
): BrowserMode | string {
	if (!isBrowserMode(value)) return 'Invalid browser mode';
	if (!availableModes.includes(value)) {
		return value === 'headed'
			? 'Headed browser mode needs a display on the server'
			: 'Xvfb browser mode is only available on Linux';
	}
	return value;
}

export interface JobOptions {
	outputFormat?: OutputFormat;
	/** Omitted for a job the Web UI drives. */
	destination?: JobDestination;
	/** Omitted keeps the server default from `BROWSER_HEADLESS`. */
	browserMode?: BrowserMode;
	reviewTags: boolean;
}

/** How `POST /api/job` should run, or the error message for a 400 response. */
export function parseJobOptions(
	body: Record<string, unknown>,
	availableModes: readonly BrowserMode[],
	libraryAvailable: boolean,
): JobOptions | string {
	const { outputFormat, destination, reviewTags = false } = body;
	if (outputFormat !== undefined && !isOutputFormat(outputFormat)) {
		return `outputFormat must be one of ${OUTPUT_FORMATS.map((format) => `"${format}"`).join(', ')}`;
	}
	if (destination !== undefined && !isJobDestination(destination)) {
		return 'destination must be "library" or "client"';
	}
	if (destination === 'library' && !libraryAvailable) {
		return 'Set SC_GATE_DL_LIBRARY_DIR on the server to save downloads into its music folder';
	}
	let browserMode: BrowserMode | undefined;
	if (body.browserMode !== undefined) {
		const parsed = parseBrowserMode(body.browserMode, availableModes);
		if (!isBrowserMode(parsed)) return parsed;
		browserMode = parsed;
	}
	if (typeof reviewTags !== 'boolean') {
		return 'reviewTags must be true or false';
	}
	if (reviewTags && !destination) {
		return 'reviewTags needs a destination. Web UI jobs always stop for tags';
	}
	return { outputFormat, destination, browserMode, reviewTags };
}

/** `SC_GATE_DL_REVIEW_TAGS`: unset or blank means true; anything but true/false throws. */
export function reviewTagsFromEnv(value: string | undefined): boolean {
	const text = value?.trim().toLowerCase() || 'true';
	if (text !== 'true' && text !== 'false') {
		throw new Error(
			`SC_GATE_DL_REVIEW_TAGS=${value?.trim()} is not supported. Use true or false.`,
		);
	}
	return text === 'true';
}
