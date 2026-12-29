import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { CliError, EXIT } from './cliErrors';
import { CLI_FORMATS } from './cliOutput';
import { BROWSER_MODES, type BrowserMode, isBrowserMode } from './types';
import { errorMessage } from './utils';

/**
 * `SC_GATE_DL_CLI_BROWSER`: the gate browser mode the CLI uses without
 * `--browser`. Unset, blank or `ask` means the CLI asks.
 */
export function browserModeFromEnv(
	env: Record<string, string | undefined> = process.env,
): BrowserMode | undefined {
	const value = env.SC_GATE_DL_CLI_BROWSER?.trim().toLowerCase();
	if (!value || value === 'ask') return undefined;
	if (isBrowserMode(value)) return value;
	throw new CliError(
		`SC_GATE_DL_CLI_BROWSER=${value} is not supported. Use ${BROWSER_MODES.join(', ')} or ask.`,
		{
			code: 'CONFIG_INVALID',
			exitCode: EXIT.config,
			fix: 'Fix SC_GATE_DL_CLI_BROWSER in .env, or pick it in the menu under Settings.',
		},
	);
}

/** Questions whose answer can be saved in `.env`. */
export const SAVED_ANSWERS = [
	'SC_GATE_DL_CLI_CLEANUP',
	'SC_GATE_DL_CLI_DELETE_SOURCE',
	'SC_GATE_DL_CLI_SIGN_IN',
] as const;
export type SavedAnswers = Partial<
	Record<(typeof SAVED_ANSWERS)[number], boolean>
>;

/** The saved answers; one that is unset, blank or `ask` is left out. */
export function savedAnswersFromEnv(
	env: Record<string, string | undefined> = process.env,
): SavedAnswers {
	const answers: SavedAnswers = {};
	for (const key of SAVED_ANSWERS) {
		const value = env[key]?.trim().toLowerCase();
		if (!value || value === 'ask') continue;
		if (value !== 'true' && value !== 'false') {
			throw new CliError(
				`${key}=${value} is not supported. Use true, false or ask.`,
				{
					code: 'CONFIG_INVALID',
					exitCode: EXIT.config,
					fix: `Fix ${key} in .env, or pick it in the menu under Settings.`,
				},
			);
		}
		answers[key] = value === 'true';
	}
	return answers;
}

const FALLBACKS = ['ytdlp', 'skip'] as const;
export type CliFallback = (typeof FALLBACKS)[number];

export interface CliArgs {
	login: boolean;
	help: boolean;
	version: boolean;
	debug: boolean;
	/** Track and playlist URLs from the command line, in order. */
	urls: string[];
	/** File with one track URL per line; `-` reads standard input. */
	input: string | undefined;
	/** Overrides `SC_GATE_DL_CLI_FORMAT`. */
	format: string | undefined;
	/** Overrides `SC_GATE_DL_CLI_DIR`. */
	outputDir: string | undefined;
	/** Overrides `SC_GATE_DL_CLI_BROWSER`. */
	browser: BrowserMode | undefined;
	/** Print one JSON result on stdout; never ask anything. */
	json: boolean;
	/** Only print the result and errors. */
	quiet: boolean;
	/** Never ask anything, even in a terminal. */
	noInput: boolean;
	/** Answer yes to confirmations (the SoundCloud account cleanup). */
	yes: boolean;
	/** Find each track's gate, download nothing. */
	dryRun: boolean;
	/** What to do with a track that has no gate, instead of asking. */
	fallback: CliFallback | undefined;
}

export const CLI_USAGE = `Usage: bun start [options] [url ...]

Downloads SoundCloud tracks through their download gates. A playlist or
album link downloads all of its tracks. Without a URL, in a terminal, the
CLI opens a menu: paste a link or search SoundCloud, queue several tracks,
change the output settings, or log in again.

Examples:
  bun start                                  Open the menu
  bun start https://soundcloud.com/artist/track
  bun start -f flac -o ~/Music URL           FLAC into ~/Music
  bun start -i tracks.txt -b headed          A list of tracks, browser shown
  bun start --dry-run URL                    Show which gate a track uses
  bun start --json --yes -i - < tracks.txt   For scripts: no questions,
                                             one JSON result on stdout

Options:
  -i, --input <file>       Read track URLs from a file, one per line (- reads
                           stdin; blank lines and lines starting with # are
                           skipped)
  -f, --format <format>    Output format: ${Object.keys(CLI_FORMATS).join(', ')}
                           (default: SC_GATE_DL_CLI_FORMAT, else mp3)
  -o, --output-dir <dir>   Move finished files to this folder
                           (default: SC_GATE_DL_CLI_DIR, else ./downloads)
  -b, --browser <mode>     Gate browser: ${BROWSER_MODES.join(', ')}
                           (default: SC_GATE_DL_CLI_BROWSER, else
                           the CLI asks)
      --fallback <action>  For a track without a gate: ytdlp (download
                           SoundCloud's stream) or skip (default: ask)
  -y, --yes                Clean up the SoundCloud account without asking
      --dry-run            Find each track's gate; download nothing
      --json               Print one JSON result on stdout; never ask
  -q, --quiet              Only print the result and errors
      --no-input           Never ask anything (also SC_GATE_DL_NO_INPUT=1
                           or CI=true); questions take their safe default
      --login              Log in to SoundCloud and Spotify first; without a
                           URL, only log in
      --debug              Show the full stack trace of errors
                           (it always goes to logs/last-run.log)
  -V, --version            Show the version
  -h, --help               Show this help

Output:
  In a terminal, progress and a result card. When stdout is a pipe or a
  file, progress goes to stderr and stdout gets only the paths of the
  finished files, one per line (or the JSON result with --json).

Exit codes:
  0 done   1 failed   2 bad arguments
  4 login needed, or the output folder is not writable
  66 track, gate or file not found   75 network or rate limit (try again)
  78 bad setting in .env   130 cancelled

Every run writes its output to logs/last-run.log, so an error stays
readable after the screen is redrawn or the window closes.`;

/** A mistake in the command line itself; the CLI prints it without a trace. */
export class CliUsageError extends CliError {
	override name = 'CliUsageError';
	constructor(message: string) {
		super(message, {
			code: 'USAGE',
			exitCode: EXIT.usage,
			fix: 'Run: bun start --help',
		});
	}
}

const pick = <T extends string>(
	flag: string,
	value: string | undefined,
	allowed: readonly T[],
): T | undefined => {
	const normalized = value?.trim().toLowerCase();
	if (normalized === undefined) return undefined;
	if (!(allowed as readonly string[]).includes(normalized)) {
		throw new CliUsageError(
			`--${flag} ${normalized} is not supported. Use ${allowed.join(', ')}.`,
		);
	}
	return normalized as T;
};

/** Parse `bun start` arguments; unknown options and bad values throw. */
export function parseCliArgs(args: string[]): CliArgs {
	let parsed: ReturnType<typeof parseCliOptions>;
	try {
		parsed = parseCliOptions(args);
	} catch (error) {
		// Keep parseArgs' first sentence, which names the problem.
		const message = errorMessage(error).split('. ')[0]?.replace(/\.?$/, '.');
		throw new CliUsageError(message ?? 'Bad arguments.');
	}
	const { values, positionals } = parsed;

	return {
		login: values.login ?? false,
		help: values.help ?? false,
		version: values.version ?? false,
		debug: values.debug ?? false,
		urls: positionals.map((url) => url.trim()).filter(Boolean),
		input: values.input,
		format: pick('format', values.format, Object.keys(CLI_FORMATS)),
		outputDir: values['output-dir'],
		browser: pick('browser', values.browser, BROWSER_MODES),
		json: values.json ?? false,
		quiet: values.quiet ?? false,
		noInput: values['no-input'] ?? false,
		yes: values.yes ?? false,
		dryRun: values['dry-run'] ?? false,
		fallback: pick('fallback', values.fallback, FALLBACKS),
	};
}

function parseCliOptions(args: string[]) {
	return parseArgs({
		args,
		allowPositionals: true,
		strict: true,
		options: {
			login: { type: 'boolean' },
			help: { type: 'boolean', short: 'h' },
			version: { type: 'boolean', short: 'V' },
			debug: { type: 'boolean' },
			input: { type: 'string', short: 'i' },
			format: { type: 'string', short: 'f' },
			'output-dir': { type: 'string', short: 'o' },
			browser: { type: 'string', short: 'b' },
			json: { type: 'boolean' },
			quiet: { type: 'boolean', short: 'q' },
			'no-input': { type: 'boolean' },
			yes: { type: 'boolean', short: 'y' },
			'dry-run': { type: 'boolean' },
			fallback: { type: 'string' },
		},
	});
}

export interface CliMode {
	/** Questions and the menu are allowed. */
	interactive: boolean;
	/** stdout is a terminal: progress and result cards go there. */
	terminal: boolean;
	json: boolean;
	quiet: boolean;
}

const isSet = (value: string | undefined) =>
	value !== undefined && value !== '' && value !== '0' && value !== 'false';

/**
 * How the CLI talks: a person at a terminal gets questions and cards; a pipe,
 * CI or --json gets no questions and clean stdout.
 */
export function resolveCliMode(
	args: Pick<CliArgs, 'json' | 'quiet' | 'noInput'>,
	env: Record<string, string | undefined> = process.env,
	tty: { stdin?: boolean; stdout?: boolean } = {
		stdin: process.stdin.isTTY,
		stdout: process.stdout.isTTY,
	},
): CliMode {
	const terminal = Boolean(tty.stdout) && !args.json;
	return {
		terminal,
		json: args.json,
		quiet: args.quiet,
		interactive:
			terminal &&
			Boolean(tty.stdin) &&
			!args.noInput &&
			!isSet(env.CI) &&
			!isSet(env.SC_GATE_DL_NO_INPUT),
	};
}

/** URLs from an input file: one per line, `#` starts a comment line. */
export function parseUrlList(text: string): string[] {
	return text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith('#'));
}

/** Command-line URLs followed by those in `--input`, without duplicates. */
export async function collectCliUrls(
	args: Pick<CliArgs, 'urls' | 'input'>,
	read: (path: string) => Promise<string> = (path) =>
		path === '-' ? Bun.stdin.text() : readFile(path, 'utf8'),
): Promise<string[]> {
	let fromFile: string[] = [];
	if (args.input) {
		const name = args.input === '-' ? 'standard input' : args.input;
		try {
			fromFile = parseUrlList(await read(args.input));
		} catch (error) {
			const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
			throw new CliError(`Could not read ${name}: ${errorMessage(error)}`, {
				code: missing ? 'INPUT_NOT_FOUND' : 'INPUT_UNREADABLE',
				exitCode: missing ? EXIT.notFound : EXIT.failure,
				fix: 'Check the path given to --input.',
			});
		}
		if (fromFile.length === 0) {
			throw new CliError(`${name} contains no URLs.`, {
				code: 'INPUT_EMPTY',
				exitCode: EXIT.usage,
				fix: 'Put one SoundCloud link per line in the file.',
			});
		}
	}
	return [...new Set([...args.urls, ...fromFile])];
}
