import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Why the server last crashed, kept in a file so the Web UI can say so once
 * the service has started it again. Written synchronously, because it runs
 * while the process goes down.
 */
export interface CrashReport {
	message: string;
	at: string;
}

export const CRASH_FILE = join('data', 'last-crash.json');

export function writeCrashReport(
	error: unknown,
	file = CRASH_FILE,
	now = new Date(),
): void {
	const message =
		error instanceof Error ? error.message || error.name : String(error);
	try {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			JSON.stringify({ message: message.slice(0, 500), at: now.toISOString() }),
			{ mode: 0o600 },
		);
	} catch {
		// Nothing more to do while crashing.
	}
}

/** Reads the report and removes it, so it is shown once. */
export function takeCrashReport(file = CRASH_FILE): CrashReport | null {
	let report: CrashReport | null = null;
	try {
		const data = JSON.parse(readFileSync(file, 'utf8')) as Partial<CrashReport>;
		if (typeof data.message === 'string' && typeof data.at === 'string') {
			report = { message: data.message, at: data.at };
		}
	} catch {
		return null;
	}
	rmSync(file, { force: true });
	return report;
}
