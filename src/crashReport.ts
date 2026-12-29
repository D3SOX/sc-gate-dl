import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const CRASH_FILE = join('data', 'last-crash.json');

/**
 * Why the server last crashed, kept in a file so the Web UI can say so once
 * the service has started it again. Written synchronously, because it runs
 * while the process goes down.
 */
export interface CrashReport {
	message: string;
	at: string;
}

export function writeCrashReport(error: unknown): void {
	const message =
		error instanceof Error ? error.message || error.name : String(error);
	try {
		mkdirSync(dirname(CRASH_FILE), { recursive: true });
		writeFileSync(
			CRASH_FILE,
			JSON.stringify({
				message: message.slice(0, 500),
				at: new Date().toISOString(),
			}),
			{ mode: 0o600 },
		);
	} catch {
		// Nothing more to do while crashing.
	}
}

export function readCrashReport(): CrashReport | null {
	try {
		return JSON.parse(readFileSync(CRASH_FILE, 'utf8'));
	} catch {
		return null;
	}
}

/** Removes the report and returns it, so only one caller gets each report. */
export function takeCrashReport(): CrashReport | null {
	const report = readCrashReport();
	rmSync(CRASH_FILE, { force: true });
	return report;
}
