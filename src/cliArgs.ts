import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { CLI_FORMATS } from './cliOutput';

export const BROWSER_MODES = ['headless', 'xvfb', 'headed'] as const;
export type CliBrowserMode = (typeof BROWSER_MODES)[number];

/**
 * `SC_GATE_DL_CLI_BROWSER`: the gate browser mode the CLI uses without
 * `--browser`. Unset, blank or `ask` means config.json, else the CLI asks.
 */
export function browserModeFromEnv(
	env: Record<string, string | undefined> = process.env,
): CliBrowserMode | undefined {
	const value = env.SC_GATE_DL_CLI_BROWSER?.trim().toLowerCase();
	if (!value || value === 'ask') return undefined;
	if ((BROWSER_MODES as readonly string[]).includes(value)) {
		return value as CliBrowserMode;
	}
	throw new Error(
		`SC_GATE_DL_CLI_BROWSER=${value} is not supported. Use ${BROWSER_MODES.join(', ')} or ask.`,
	);
}

export interface CliArgs {
	login: boolean;
	help: boolean;
	debug: boolean;
	/** Track URLs from the command line, in order. */
	urls: string[];
	/** File with one track URL per line. */
	input: string | undefined;
	/** Overrides `SC_GATE_DL_CLI_FORMAT`. */
	format: string | undefined;
	/** Overrides `SC_GATE_DL_CLI_DIR`. */
	outputDir: string | undefined;
	/** Overrides config.json and the browser questions. */
	browser: CliBrowserMode | undefined;
}

export const CLI_USAGE = `Usage: bun start [options] [url ...]

Downloads SoundCloud tracks through their download gates. Without a URL,
the CLI opens a menu: paste a link or search SoundCloud, queue several
tracks, change the output settings, or log in again.

Options:
  -i, --input <file>       Read track URLs from a file, one per line
                           (blank lines and lines starting with # are skipped)
  -f, --format <format>    Output format: ${Object.keys(CLI_FORMATS).join(', ')}
                           (default: SC_GATE_DL_CLI_FORMAT, else mp3)
  -o, --output-dir <dir>   Move finished files to this folder
                           (default: SC_GATE_DL_CLI_DIR, else ./downloads)
  -b, --browser <mode>     Gate browser: ${BROWSER_MODES.join(', ')}
                           (default: SC_GATE_DL_CLI_BROWSER, then
                           config.json, else the CLI asks)
      --login              Log in to SoundCloud and Spotify first; without a
                           URL, only log in
      --debug              Show the full stack trace of errors
                           (it always goes to logs/last-run.log)
  -h, --help               Show this help

Every run writes its output to logs/last-run.log, so an error stays
readable after the screen is redrawn or the window closes.

Examples:
  bun start
  bun start https://soundcloud.com/artist/track
  bun start -f flac -o ~/Music https://soundcloud.com/artist/track
  bun start -b headed -i tracks.txt`;

/** A mistake in the command line itself; the CLI prints it without a trace. */
export class CliUsageError extends Error {
	override name = 'CliUsageError';
}

/** Parse `bun start` arguments; unknown options and bad values throw. */
export function parseCliArgs(args: string[]): CliArgs {
	let parsed: ReturnType<typeof parseCliOptions>;
	try {
		parsed = parseCliOptions(args);
	} catch (error) {
		// Keep parseArgs' first sentence, which names the problem.
		const message = (error instanceof Error ? error.message : String(error))
			.split('. ')[0]
			?.replace(/\.?$/, '.');
		throw new CliUsageError(
			`${message} Run "bun start --help" for the options.`,
		);
	}
	const { values, positionals } = parsed;

	const format = values.format?.trim().toLowerCase();
	if (format !== undefined && !Object.hasOwn(CLI_FORMATS, format)) {
		throw new CliUsageError(
			`--format ${format} is not supported. Use ${Object.keys(CLI_FORMATS).join(', ')}.`,
		);
	}
	const browser = values.browser?.trim().toLowerCase();
	if (
		browser !== undefined &&
		!(BROWSER_MODES as readonly string[]).includes(browser)
	) {
		throw new CliUsageError(
			`--browser ${browser} is not supported. Use ${BROWSER_MODES.join(', ')}.`,
		);
	}

	return {
		login: values.login ?? false,
		help: values.help ?? false,
		debug: values.debug ?? false,
		urls: positionals.map((url) => url.trim()).filter(Boolean),
		input: values.input,
		format,
		outputDir: values['output-dir'],
		browser: browser as CliBrowserMode | undefined,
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
			debug: { type: 'boolean' },
			input: { type: 'string', short: 'i' },
			format: { type: 'string', short: 'f' },
			'output-dir': { type: 'string', short: 'o' },
			browser: { type: 'string', short: 'b' },
		},
	});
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
	read: (path: string) => Promise<string> = (path) => readFile(path, 'utf8'),
): Promise<string[]> {
	let fromFile: string[] = [];
	if (args.input) {
		try {
			fromFile = parseUrlList(await read(args.input));
		} catch (error) {
			throw new Error(
				`Could not read ${args.input}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (fromFile.length === 0) {
			throw new Error(`${args.input} contains no URLs.`);
		}
	}
	return [...new Set([...args.urls, ...fromFile])];
}
