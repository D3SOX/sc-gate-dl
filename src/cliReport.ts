/**
 * What a CLI run reports: the per-track results, the JSON envelope printed
 * with --json, and the exit code. Pure, so scripts can rely on its shape.
 */
import { type CliErrorInfo, EXIT } from './cliErrors';

export interface TrackResult {
	url: string;
	/** Where the finished file is; null when nothing was downloaded. */
	path: string | null;
	/** Set when the track failed. */
	error?: Omit<CliErrorInfo, 'exitCode'> & { exitCode?: number };
	/** "Artist – Title", once the track was found. */
	track?: string;
	size?: number;
	/** The gate the track goes through, once found. */
	gate?: { provider: string; url: string } | null;
	/** --dry-run: the gate was found and nothing was downloaded. */
	planned?: boolean;
}

export const succeeded = (result: TrackResult) =>
	Boolean(result.path) || Boolean(result.planned);

/** The error for a run with failed tracks, or null when all succeeded. */
export function runError(
	results: TrackResult[],
	retryCommand: string,
): (CliErrorInfo & { exitCode: number }) | null {
	const failed = results.filter((result) => !succeeded(result));
	const [only] = failed;
	if (!only) return null;
	if (results.length === 1 && only.error) {
		return { exitCode: EXIT.failure, ...only.error };
	}
	const transient = failed.every((result) => result.error?.transient);
	return {
		code: 'TRACKS_FAILED',
		message: `${failed.length} of ${results.length} tracks failed.`,
		fix: `Retry the failed tracks: ${retryCommand}`,
		transient,
		exitCode: transient ? EXIT.transient : EXIT.failure,
	};
}

export interface JsonTrack {
	url: string;
	status: 'downloaded' | 'planned' | 'failed';
	title: string | null;
	path: string | null;
	size_bytes: number | null;
	format: string | null;
	gate: { provider: string; url: string } | null;
	error: {
		code: string;
		message: string;
		fix: string;
		transient: boolean;
	} | null;
}

/** The one JSON object `--json` prints on stdout. Fields are only ever added. */
export function jsonEnvelope({
	results,
	format,
	dryRun,
	warnings,
	retryCommand,
}: {
	results: TrackResult[];
	format: string;
	dryRun: boolean;
	warnings: string[];
	retryCommand: string;
}) {
	const tracks: JsonTrack[] = results.map((result) => ({
		url: result.url,
		status: result.planned ? 'planned' : result.path ? 'downloaded' : 'failed',
		title: result.track ?? null,
		path: result.path,
		size_bytes: result.size ?? null,
		format: result.path ? format : null,
		gate: result.gate ?? null,
		error: result.error
			? {
					code: result.error.code,
					message: result.error.message,
					fix: result.error.fix,
					transient: result.error.transient,
				}
			: null,
	}));
	const error = runError(results, retryCommand);
	return {
		status: error ? ('error' as const) : ('ok' as const),
		data: {
			dry_run: dryRun,
			downloaded: tracks.filter((track) => track.status === 'downloaded')
				.length,
			failed: tracks.filter((track) => track.status === 'failed').length,
			tracks,
		},
		...(error
			? {
					error: {
						code: error.code,
						message: error.message,
						fix: error.fix,
						transient: error.transient,
					},
				}
			: {}),
		warnings,
	};
}

/** The JSON envelope for a run that ended before any track. */
export function jsonError(error: CliErrorInfo, warnings: string[] = []) {
	return {
		status: 'error' as const,
		error: {
			code: error.code,
			message: error.message,
			fix: error.fix,
			transient: error.transient,
		},
		warnings,
	};
}

/** A command that opens a folder in the platform's file manager. */
export function openFolderCommand(
	dir: string,
	platform: NodeJS.Platform = process.platform,
): string[] {
	if (platform === 'win32') return ['explorer', dir];
	if (platform === 'darwin') return ['open', dir];
	return ['xdg-open', dir];
}

/**
 * The same command, for a person to copy into a POSIX shell, or PowerShell
 * on Windows. Both keep single-quoted text literal, so `$` stays as typed.
 */
export function shellCommand(
	parts: string[],
	platform: NodeJS.Platform = process.platform,
): string {
	return parts
		.map((part) => {
			// No `@`: PowerShell reads a bare @name as splatting.
			if (/^[\w./:=-]+$/.test(part)) return part;
			if (platform === 'win32') return `'${part.replaceAll("'", "''")}'`;
			return `'${part.replaceAll("'", "'\\''")}'`;
		})
		.join(' ');
}
