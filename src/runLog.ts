import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { formatWithOptions } from 'node:util';

/**
 * A copy of the CLI's console output in a file, so an error stays readable
 * after the terminal is redrawn by a prompt or progress bar, or after the
 * window closes (as a double-clicked window on Windows does).
 */

export const DEFAULT_RUN_LOG = 'logs/last-run.log';

const LEVELS = ['log', 'info', 'warn', 'error', 'debug'] as const;
type Level = (typeof LEVELS)[number];

// biome-ignore lint/suspicious/noControlCharactersInRegex: matches ANSI escape sequences.
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;

/** OAuth popup URLs can carry codes and tokens; the file never keeps them. */
const SECRET_PARAM_RE =
	/([?&#](?:code|state|secret_token|access_token|refresh_token|oauth_token|id_token|token|client_secret|password)=)[^&#\s"']+/gi;

/** A private SoundCloud link carries its token as a path segment: /artist/track/s-XyZ. */
const PRIVATE_LINK_RE =
	/(soundcloud\.com(?::\d+)?\/[^\s/?#]+\/[^\s/?#]+\/)s-[A-Za-z0-9]+/gi;

/** One console call as plain text: no colours, no secrets in URLs. */
export function formatLogEntry(args: unknown[]): string {
	return formatWithOptions({ colors: false, depth: 4 }, ...args)
		.replace(ANSI_RE, '')
		.replace(SECRET_PARAM_RE, '$1[redacted]')
		.replace(PRIVATE_LINK_RE, '$1s-[redacted]');
}

/** Set by the Windows launcher (src/cli.ts) so it can find this run's log. */
export const RUN_ID_ENV = 'SC_GATE_DL_RUN_ID';

export interface RunLog {
	/** Absolute path of the log file. */
	path: string;
	/** Adds text to the file only, such as a stack trace the screen leaves out. */
	write(text: string): void;
}

type ConsoleLike = Pick<Console, Level>;

/**
 * Starts a fresh log at `path` and copies every console call into it.
 * Returns null when the file cannot be written; the run goes on without it.
 */
export function startRunLog(
	path: string = DEFAULT_RUN_LOG,
	header: string[] = [],
	target: ConsoleLike = console,
): RunLog | null {
	const file = resolve(path);
	try {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			`${[`sc-gate-dl run started ${new Date().toISOString()}`, ...header.map((line) => formatLogEntry([line]))].join('\n')}\n\n`,
		);
	} catch {
		return null;
	}

	let broken = false;
	const append = (text: string) => {
		if (broken) return;
		try {
			appendFileSync(file, text.endsWith('\n') ? text : `${text}\n`);
		} catch {
			// A full disk or a removed folder must not stop the download.
			broken = true;
		}
	};

	for (const level of LEVELS) {
		const original = target[level].bind(target);
		target[level] = (...args: unknown[]) => {
			original(...args);
			const time = new Date().toISOString().slice(11, 19);
			const tag = level === 'warn' || level === 'error' ? ` ${level}` : '';
			append(`[${time}${tag}] ${formatLogEntry(args)}`);
		};
	}

	return {
		path: file,
		write: (text) => append(formatLogEntry([text])),
	};
}
