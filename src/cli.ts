import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EXIT } from './cliErrors';
import { DEFAULT_RUN_LOG, RUN_ID_ENV } from './runLog';

/**
 * On Windows, `bun start` runs the CLI (src/index.ts) in a child process and
 * watches it. When Bun itself crashes, as it can there while it drives a browser,
 * no JavaScript runs to report it, and the crash text can scroll away or
 * vanish with the window. This parent survives the crash, so it can still
 * say how the run ended, on screen and in logs/last-run.log.
 */

/** Exit codes the CLI itself chooses (see EXIT in cliErrors.ts). */
const CLI_EXIT_CODES = new Set<number>(Object.values(EXIT));

/** Windows status codes a crashed process ends with. */
const WINDOWS_STATUS: Record<number, string> = {
	3221225477: 'access violation',
	3221225725: 'stack overflow',
	3221226505: 'fail-fast / stack buffer overrun',
	3221226356: 'heap corruption',
	3221225786: 'closed with Ctrl+C',
	3: 'aborted (a Bun panic ends this way)',
};

/** Why the run ended, or null when the CLI ended it on purpose. */
export function describeUnexpectedExit(
	exitCode: number | null,
	signalCode: string | null,
): string | null {
	if (signalCode) {
		return signalCode === 'SIGINT' || signalCode === 'SIGTERM'
			? null
			: `killed by ${signalCode}`;
	}
	if (exitCode === null || CLI_EXIT_CODES.has(exitCode)) return null;
	const status = exitCode >>> 0;
	if (status === 0xc000013a) return null;
	const hex = `0x${status.toString(16).toUpperCase().padStart(8, '0')}`;
	const meaning = WINDOWS_STATUS[status];
	return `exit code ${exitCode} (${hex}${meaning ? `, ${meaning}` : ''})`;
}

if (import.meta.main && process.platform !== 'win32') {
	await import('./index');
} else if (import.meta.main) {
	const entry = resolve(import.meta.dir, 'index.ts');
	const runId = crypto.randomUUID();
	const child = Bun.spawn([process.execPath, entry, ...process.argv.slice(2)], {
		stdin: 'inherit',
		stdout: 'inherit',
		stderr: 'inherit',
		env: { ...process.env, [RUN_ID_ENV]: runId },
	});
	// Ctrl+C in the console reaches the CLI too; it decides how to stop.
	process.on('SIGINT', () => {});
	process.on('SIGTERM', () => child.kill('SIGTERM'));

	const exitCode = await child.exited;
	const reason = describeUnexpectedExit(
		child.exitCode,
		child.signalCode === null ? null : String(child.signalCode),
	);
	if (reason) {
		const message = [
			'',
			`✗ sc-gate-dl stopped unexpectedly: ${reason}.`,
			'  Bun crashed outside the app code, so the app could not report it.',
			`  Your Bun is ${Bun.version}; "bun upgrade" fixes many such crashes.`,
		];
		const log = resolve(DEFAULT_RUN_LOG);
		try {
			// Only this run's log: a crash before the CLI started its log must not
			// end up in an older run's file.
			const header = readFileSync(log, 'utf8').slice(0, 2_000);
			if (header.includes(`Run: ${runId}`)) {
				appendFileSync(log, `${message.join('\n')}\n`);
				message.push(`  Full log: ${log}`);
			}
		} catch {
			// No log yet; the message on screen still says what happened.
		}
		console.error(message.join('\n'));
	}
	process.exit(exitCode);
}
