import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { confirm, input, Separator, select } from '@inquirer/prompts';
import type { CookieData } from 'puppeteer';
import { version } from '../package.json';
import { resolveDownloadedAudio } from './archiveAudio';
import { ArtistfyDownloader } from './artistfy';
import { AudioProcessor } from './audioProcessor';
import { BackyardmixDownloader } from './backyardmix';
import type { BandcampGateOptions } from './bandcampGate';
import {
	BROWSER_MODES,
	browserModeFromEnv,
	CLI_USAGE,
	type CliArgs,
	type CliBrowserMode,
	type CliMode,
	CliUsageError,
	collectCliUrls,
	parseCliArgs,
	resolveCliMode,
} from './cliArgs';
import { CliError, classifyError, EXIT, GATE_FIX } from './cliErrors';
import { CLI_FORMATS, type CliOutput, cliOutputFromEnv } from './cliOutput';
import {
	jsonEnvelope,
	jsonError,
	openFolderCommand,
	runError,
	shellCommand,
	succeeded,
	type TrackResult,
} from './cliReport';
import {
	banner,
	box,
	c,
	formatBytes,
	formatDuration,
	keyValueLines,
	loginStatusLine,
	looksLikeUrl,
	normalizeUrlInput,
	searchResultLabel,
	splitUrls,
	symbols,
} from './cliUi';
import { type AppConfig, loadConfig, saveConfig } from './config';
import { DirectDownloader } from './directDownload';
import { DownloadgaterDownloader } from './downloadgater';
import { silenceProgressBars } from './downloadStream';
import { DroploudDownloader } from './droploud';
import { resolveGateIdentityEnv, setEnvValues } from './envFile';
import { FangateDownloader } from './fangate';
import { GaterushDownloader } from './gaterush';
import { prepareCliLogins } from './guidedLogin';
import { HypedditDownloader } from './hypeddit';
import { HypedditHttpDownloader } from './hypedditHttp';
import { moveIntoLibrary } from './libraryDestination';
import { MypresskitDownloader } from './mypresskit';
import { PumpyoursoundDownloader } from './pumpyoursound';
import { RUN_ID_ENV, type RunLog, startRunLog } from './runLog';
import {
	isSoundcloudPlaylistUrl,
	playlistTracks,
	searchSoundcloud,
} from './search';
import { type CleanupResult, SoundcloudClient } from './soundcloud';
import { tokenAccount } from './soundcloudAuth';
import { checkCreatorDownload } from './soundcloudDownload';
import { soundcloudSessionFromFirefox } from './soundcloudLogin';
import { StillhypeDownloader } from './stillhype';
import type { GateConfig } from './types';
import {
	type GateProvider,
	type GateUrlMatch,
	getDefaultMetadata,
	getFfmpegBin,
	getFfprobeBin,
	resolveGateUrlOrFollow,
	resolveSoundcloudUrl,
	validateSoundcloudUrl,
} from './utils';
import { YtDlpDownloader, type YtDlpDownloadOptions } from './ytdlp';

const SUPPORTED_SOURCES =
	'Hypeddit, Droploud, GateRush, DownloadGater, StillHype, PumpYourSound, MyPressKit, Fangate, Backyard Mix, Artistfy, Bandcamp, direct download, or smart-link URL';

/** What every browser gate downloader offers the CLI. */
interface GateDownloader {
	initialize(): Promise<unknown>;
	prepareLogins(signInCookies?: CookieData[]): Promise<unknown>;
	downloadAudio(
		url: string,
		options?: BandcampGateOptions,
	): Promise<string | null>;
	close(): Promise<unknown>;
	/** Backyard Mix and Artistfy only use the SoundCloud account for some gates. */
	usedSoundcloudAccount?: boolean;
}

const PROVIDER_LABELS: Record<GateProvider, string> = {
	hypeddit: 'Hypeddit',
	droploud: 'Droploud',
	fangate: 'Fangate',
	backyardmix: 'Backyard Mix',
	artistfy: 'Artistfy',
	gaterush: 'GateRush',
	downloadgater: 'DownloadGater',
	stillhype: 'StillHype',
	pumpyoursound: 'PumpYourSound',
	mypresskit: 'MyPressKit',
	direct: 'direct download',
	bandcamp: 'Bandcamp',
	soundcloud: 'SoundCloud',
};

/** Gates that always run in the gate browser. Hypeddit and Backyard Mix have their own paths. */
const BROWSER_GATES: Partial<
	Record<GateProvider, (config: GateConfig) => GateDownloader>
> = {
	droploud: (config) => new DroploudDownloader(config),
	gaterush: (config) => new GaterushDownloader(config),
	downloadgater: (config) => new DownloadgaterDownloader(config),
	stillhype: (config) => new StillhypeDownloader(config),
	pumpyoursound: (config) => new PumpyoursoundDownloader(config),
	mypresskit: (config) => new MypresskitDownloader(config),
	fangate: (config) => new FangateDownloader(config),
};

/** Settings shared by every track of one run. */
interface RunContext {
	args: CliArgs;
	config: AppConfig | null;
	output: CliOutput;
	ffmpegBin: string;
	ffprobeBin: string;
	gateIdentity: { name?: string; email?: string; comment: string };
	soundcloudClient: SoundcloudClient;
	/** --browser, else SC_GATE_DL_CLI_BROWSER; undefined means config.json or ask. */
	browserMode: CliBrowserMode | undefined;
	/** Browser answers, asked at most once per run. */
	browser?: { mode: CliBrowserMode; initializeLogins: boolean };
	/** Set once the gate browser has signed in again in this run. */
	loginsInitialized: boolean;
	signInCookies?: CookieData[];
	usedBrowser: boolean;
}

const errorMessage = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

const isPromptAbort = (error: unknown) =>
	error instanceof Error && error.name === 'ExitPromptError';

const printError = (message: string, fix?: string) => {
	console.error(`${c.red(symbols.fail)} ${c.red(message)}`);
	if (fix) console.error(`  ${c.bold('Fix:')} ${fix}`);
};

const FAILED_URLS = join('logs', 'failed-urls.txt');

let debug = process.argv.includes('--debug');
let runLog: RunLog | null = null;
let mode: CliMode = resolveCliMode({
	json: process.argv.includes('--json'),
	quiet: false,
	noInput: false,
});
/** console.warn lines, for the JSON result. */
const warnings: string[] = [];

/** Data for scripts: the only thing the CLI writes to stdout off a terminal. */
const emit = (text: string) => process.stdout.write(`${text}\n`);
/** Results on a terminal; unlike console.log, --quiet keeps them. */
let say: (...args: unknown[]) => void = console.log;

/** The stack goes to the log file always, and to the screen with --debug. */
function reportStack(error: unknown): void {
	if (!(error instanceof Error) || !error.stack) return;
	if (debug) console.error(c.dim(error.stack));
	else runLog?.write(error.stack);
}

/** Ends the run on an error, with the message and its fix last on screen. */
function exitWithError(error: unknown): never {
	if (isPromptAbort(error)) {
		console.error(c.dim('\nAborted by user.'));
		process.exit(EXIT.aborted);
	}
	const info = classifyError(error);
	if (info.exitCode !== EXIT.usage) reportStack(error);
	if (mode.json) {
		emit(JSON.stringify(jsonError(info, warnings)));
		process.exit(info.exitCode);
	}
	console.error('');
	printError(info.message, info.fix);
	if (info.exitCode !== EXIT.usage) {
		if (runLog) console.error(c.dim(`  Full log: ${runLog.path}`));
		if (!debug) {
			console.error(c.dim('  Run with --debug to see where it failed.'));
		}
	}
	process.exit(info.exitCode);
}

/**
 * Off a terminal, progress goes to stderr so stdout stays clean for data;
 * --quiet drops it from the screen (the log file still gets it).
 */
function configureConsole(current: CliMode): void {
	const show = console.log.bind(console);
	// The run log starts later and wraps console.log; results reach it here.
	say = (...args: unknown[]) => {
		show(...args);
		runLog?.write(args.map(String).join(' '));
	};
	const toStderr = console.error.bind(console);
	if (!current.terminal) {
		console.log = toStderr;
		console.info = toStderr;
		console.debug = toStderr;
	}
	if (current.quiet) {
		silenceProgressBars();
		const silent = () => {};
		console.log = silent;
		console.info = silent;
		console.debug = silent;
	}
	const warn = console.warn.bind(console);
	console.warn = (...args: unknown[]) => {
		warnings.push(args.map(String).join(' '));
		warn(...args);
	};
}

function versionText(): string {
	let commit = 'unknown';
	try {
		const git = Bun.spawnSync(['git', 'rev-parse', '--short', 'HEAD'], {
			cwd: import.meta.dir,
			stdout: 'pipe',
			stderr: 'ignore',
		});
		if (git.exitCode === 0) commit = git.stdout.toString().trim() || commit;
	} catch {
		// No git: the commit stays unknown.
	}
	return `sc-gate-dl ${version} (commit ${commit}, Bun ${Bun.version}, ${process.platform} ${process.arch})`;
}

// Errors outside the awaited flow, such as from a browser event handler,
// would otherwise end the run with output nobody can scroll back to.
process.on('uncaughtException', exitWithError);
process.on('unhandledRejection', exitWithError);

const configError = (message: string, fix: string) =>
	new CliError(message, { code: 'CONFIG_INVALID', exitCode: EXIT.config, fix });

async function main(args: CliArgs): Promise<number> {
	if (mode.terminal && !mode.quiet) console.log(banner());

	const ffmpegBin = await getFfmpegBin();
	const ffprobeBin = await getFfprobeBin();

	const SC_COMMENT = process.env.SC_COMMENT;
	if (!SC_COMMENT || SC_COMMENT.trim().length < 2) {
		throw configError(
			SC_COMMENT
				? 'SC_COMMENT must be at least 2 characters (Droploud disables Connect otherwise).'
				: 'SC_COMMENT is not set.',
			'Add a line like SC_COMMENT="Great track!" to .env (see .env.example).',
		);
	}
	// Optional — only required when a gate actually asks for name/email.
	const { name, email } = await resolveGateIdentityEnv();

	const config = await loadConfig();
	let output: CliOutput;
	try {
		output = cliOutputFromEnv({
			...process.env,
			...(args.format ? { SC_GATE_DL_CLI_FORMAT: args.format } : {}),
			...(args.outputDir ? { SC_GATE_DL_CLI_DIR: args.outputDir } : {}),
		});
	} catch (error) {
		throw configError(
			errorMessage(error),
			'Fix the value in .env, or pick it in the menu under Settings.',
		);
	}
	if (output.dir) await ensureOutputDir(output.dir);
	const browserMode = args.browser ?? browserModeFromEnv();

	// Read --input before logging in, so a typo fails right away.
	const urls = await collectCliUrls(args);
	if (urls.length === 0 && !mode.interactive && !args.login) {
		// Without a terminal there is nobody to answer a menu.
		throw new CliUsageError(
			'No track URL given. Pass one or more URLs, or --input <file>.',
		);
	}

	const soundcloudLogin = await checkLogins(args.login);
	const loggedOut =
		soundcloudLogin === 'missing' || soundcloudLogin === 'invalid';
	// `bun start --login` without a URL only logs in.
	if (args.login && urls.length === 0) {
		if (mode.json) {
			emit(
				JSON.stringify(
					loggedOut
						? jsonError(loginError(soundcloudLogin), warnings)
						: {
								status: 'ok',
								data: { soundcloud_login: soundcloudLogin },
								warnings,
							},
				),
			);
		}
		return loggedOut ? EXIT.auth : EXIT.ok;
	}
	if (loggedOut) throw loginError(soundcloudLogin);

	const context: RunContext = {
		args,
		config,
		output,
		ffmpegBin,
		ffprobeBin,
		gateIdentity: { name, email, comment: SC_COMMENT },
		soundcloudClient: new SoundcloudClient(),
		browserMode,
		loginsInitialized: false,
		usedBrowser: false,
	};

	if (urls.length === 0) return runMenu(context);
	const results = await runQueue(urls, context);
	return reportRun(results, context);
}

function loginError(state: string): CliError {
	return new CliError(`The SoundCloud login is ${state}.`, {
		code: 'AUTH_MISSING',
		exitCode: EXIT.auth,
		fix: 'Run: bun start --login',
	});
}

/** Fail before the download, not after it, when the folder is unusable. */
async function ensureOutputDir(dir: string): Promise<void> {
	try {
		await mkdir(dir, { recursive: true });
		// mkdir succeeds on an existing folder this run cannot write to.
		const probe = join(dir, `.sc-gate-dl-${crypto.randomUUID()}.tmp`);
		await writeFile(probe, '', { flag: 'wx' });
		await rm(probe, { force: true });
	} catch (error) {
		const denied = ['EACCES', 'EPERM', 'EROFS'].includes(
			(error as NodeJS.ErrnoException).code ?? '',
		);
		throw new CliError(
			`The output folder ${dir} cannot be used: ${errorMessage(error)}`,
			{
				code: denied ? 'OUTPUT_DIR_DENIED' : 'OUTPUT_DIR_UNUSABLE',
				exitCode: denied ? EXIT.auth : EXIT.config,
				fix: 'Pick another folder with -o <folder>, or change SC_GATE_DL_CLI_DIR in .env.',
			},
		);
	}
}

function checkLogins(force: boolean) {
	return prepareCliLogins({
		force,
		interactive: mode.interactive,
		confirm: (message, defaultValue) =>
			confirm({ message, default: defaultValue }),
		showStatus: (state) => console.log(loginStatusLine(state)),
		// Warnings, so --json lists a login that still needs someone at the screen.
		log: (line) => console.warn(`${c.yellow(symbols.warn)} ${line}`),
	});
}

/**
 * Replaces playlist and album links with their tracks, each track once. Links
 * that cannot be loaded become failed results.
 */
async function expandPlaylists(
	links: string[],
	{ soundcloudClient }: RunContext,
): Promise<{ urls: string[]; failed: TrackResult[] }> {
	/** The links to download by the track they lead to, so none runs twice. */
	const urls = new Map<string, string>();
	const add = (track: string, link: string) => {
		if (!urls.has(track)) urls.set(track, link);
	};
	const failed: TrackResult[] = [];
	for (const link of links) {
		// runQueue reports links it cannot use.
		if (validateSoundcloudUrl(link) !== true) {
			add(link, link);
			continue;
		}
		try {
			// A share link only shows what it is once it is resolved.
			const url = await resolveSoundcloudUrl(link);
			if (!isSoundcloudPlaylistUrl(url)) {
				add(url, link);
				continue;
			}
			const playlist = await soundcloudClient.getPlaylist(url);
			const { tracks, trackCount } = playlistTracks(playlist);
			if (tracks.length === 0) {
				throw new CliError('None of the playlist’s tracks can be loaded.', {
					code: 'PLAYLIST_EMPTY',
					exitCode: EXIT.notFound,
				});
			}
			const missing = trackCount - tracks.length;
			console.log(
				`\n${c.magenta(symbols.note)} ${c.bold(playlist.title)} ${c.dim(
					`— ${tracks.length} track${tracks.length === 1 ? '' : 's'}${missing > 0 ? `, ${missing} not available` : ''}`,
				)}`,
			);
			for (const { permalink_url } of tracks) add(permalink_url, permalink_url);
		} catch (error) {
			const info = classifyError(error);
			printError(`${link}: ${info.message}`, info.fix);
			reportStack(error);
			failed.push({ url: link, path: null, error: info });
		}
	}
	return { urls: [...urls.values()], failed };
}

/** Downloads the tracks in order; one failure does not stop the rest. */
async function runQueue(
	links: string[],
	context: RunContext,
): Promise<TrackResult[]> {
	const { urls, failed: results } = await expandPlaylists(links, context);
	for (const [index, url] of urls.entries()) {
		if (urls.length > 1) {
			console.log(
				`\n${c.magenta(`━━ ${index + 1}/${urls.length}`)} ${c.dim(url)}`,
			);
		}
		const validation = validateSoundcloudUrl(url);
		if (validation !== true) {
			const fix =
				'Use a track or playlist link like https://soundcloud.com/artist/track.';
			printError(validation, fix);
			results.push({
				url,
				path: null,
				error: {
					code: 'INVALID_URL',
					message: validation,
					fix,
					transient: false,
					exitCode: EXIT.usage,
				},
			});
			continue;
		}
		try {
			results.push(await downloadTrack(url, context));
		} catch (error) {
			if (isPromptAbort(error)) throw error;
			const info = classifyError(error);
			printError(info.message, info.fix);
			reportStack(error);
			results.push({ url, path: null, error: info });
		}
	}
	try {
		await cleanupAccount(context);
	} catch (error) {
		// The downloads are done; a failed cleanup must not lose their results.
		const info = classifyError(error);
		console.warn(
			`${c.yellow(symbols.warn)} The SoundCloud account cleanup failed: ${info.message}${info.fix ? ` Fix: ${info.fix}` : ''}`,
		);
		reportStack(error);
	}
	return results;
}

/** Prints the run's result for the reader at hand and returns the exit code. */
async function reportRun(
	results: TrackResult[],
	context: RunContext,
): Promise<number> {
	const retryCommand = await saveFailures(results);
	const error = runError(results, retryCommand);

	if (mode.json) {
		emit(
			JSON.stringify(
				jsonEnvelope({
					results,
					format: cliFormatName(context.output.format),
					dryRun: context.args.dryRun,
					warnings,
					retryCommand,
				}),
			),
		);
	} else if (!mode.terminal) {
		// Paths for the next command in the pipe; everything else went to stderr.
		for (const result of results) if (result.path) emit(result.path);
		if (error) printError(error.message, error.fix);
	} else {
		printResults(results, context.output);
		printNextSteps(results, context, error?.fix);
	}
	return error?.exitCode ?? EXIT.ok;
}

/**
 * The command that retries this run's failures. Several go to
 * logs/failed-urls.txt, which then holds only this run's failures.
 */
async function saveFailures(results: TrackResult[]): Promise<string> {
	const failed = results.filter((result) => !succeeded(result));
	if (failed.length <= 1) {
		return failed[0]
			? shellCommand(['bun', 'start', failed[0].url])
			: 'bun start <url>';
	}
	try {
		await mkdir(dirname(FAILED_URLS), { recursive: true });
		await Bun.write(
			FAILED_URLS,
			`${failed.map((result) => result.url).join('\n')}\n`,
		);
	} catch (error) {
		// The run's results matter more than the retry list.
		console.warn(
			`${c.yellow(symbols.warn)} Could not save the failed links to ${FAILED_URLS}: ${errorMessage(error)}`,
		);
		return shellCommand([
			'bun',
			'start',
			...failed.map((result) => result.url),
		]);
	}
	return `bun start -i ${FAILED_URLS}`;
}

/** A card for one track, a summary for several. */
function printResults(results: TrackResult[], output: CliOutput): void {
	const [only] = results;
	if (results.length === 1 && only) {
		if (only.planned) say(`\n${planCard(only)}`);
		else if (only.path) say(`\n${resultCard(only, output)}`);
		// A failed track already printed its error and fix.
		return;
	}
	printSummary(results);
}

function resultCard(result: TrackResult, output: CliOutput): string {
	const rows: [string, string][] = [];
	if (result.track) rows.push(['Track', c.bold(result.track)]);
	rows.push(['File', basename(result.path ?? '')]);
	rows.push(['Folder', dirname(resolve(result.path ?? '.'))]);
	rows.push(['Format', cliFormatName(output.format)]);
	if (result.size !== undefined) rows.push(['Size', formatBytes(result.size)]);
	return box(keyValueLines(rows), {
		title: c.bold(c.green(`${symbols.ok} Downloaded`)),
		color: c.green,
	});
}

function planCard(result: TrackResult): string {
	const rows: [string, string][] = [];
	if (result.track) rows.push(['Track', c.bold(result.track)]);
	rows.push([
		'Gate',
		result.gate
			? `${PROVIDER_LABELS[result.gate.provider as GateProvider] ?? result.gate.provider}`
			: 'none',
	]);
	if (result.gate) rows.push(['Link', c.dim(result.gate.url)]);
	return box(keyValueLines(rows), {
		title: c.bold(c.cyan('Dry run: nothing downloaded')),
		color: c.cyan,
	});
}

/** The commands that make sense after this run, ready to copy. */
function printNextSteps(
	results: TrackResult[],
	context: RunContext,
	fix: string | undefined,
): void {
	if (mode.quiet) return;
	const steps: [string, string][] = [];
	const [only] = results;
	if (context.args.dryRun && only?.planned) {
		steps.push([
			'Download it',
			shellCommand([
				'bun',
				'start',
				...process.argv.slice(2).filter((arg) => arg !== '--dry-run'),
			]),
		]);
	} else if (results.some((result) => result.path)) {
		const dir = resolve(context.output.dir ?? 'downloads');
		steps.push(['Open the folder', shellCommand(openFolderCommand(dir))]);
	}
	if (fix && results.length > 1) steps.push(['Retry the failures', fix]);
	steps.push(['More tracks', 'bun start  (menu)  or  bun start <url>']);
	console.log(`\n${c.bold('Next steps:')}`);
	for (const line of keyValueLines(
		steps.map(([label, command]) => [label, c.cyan(command)]),
	)) {
		console.log(`  ${line}`);
	}
}

function printSummary(results: TrackResult[], title = 'Finished'): void {
	const done = results.filter((result) => result.path);
	const planned = results.filter((result) => result.planned);
	const failed = results.filter((result) => !succeeded(result));
	const counts = [
		planned.length
			? c.cyan(`${planned.length} planned`)
			: c.green(`${symbols.ok} ${done.length} downloaded`),
		failed.length
			? c.red(`${symbols.fail} ${failed.length} failed`)
			: c.dim('0 failed'),
	];
	const lines = [counts.join('   '), ''];
	for (const result of done) {
		lines.push(`${c.green(symbols.ok)} ${result.track ?? result.url}`);
		lines.push(`  ${c.dim(result.path ?? '')}`);
	}
	for (const result of planned) {
		const provider = result.gate?.provider as GateProvider | undefined;
		lines.push(
			`${c.cyan(symbols.arrow)} ${result.track ?? result.url} ${c.dim(
				`via ${provider ? PROVIDER_LABELS[provider] : 'no gate'}`,
			)}`,
		);
	}
	for (const result of failed) {
		lines.push(`${c.red(symbols.fail)} ${result.track ?? result.url}`);
		lines.push(`  ${c.dim(result.error?.message ?? 'No file')}`);
	}
	say(
		`\n${box(lines, { title: c.bold(title), color: failed.length ? c.yellow : c.green })}`,
	);
}

/** `mp3`, `flac`, … as the CLI options name the format. */
function cliFormatName(format: CliOutput['format']): string {
	return (
		Object.entries(CLI_FORMATS).find(([, value]) => value === format)?.[0] ??
		format
	);
}

type MenuAction =
	| 'download'
	| 'queue'
	| 'file'
	| 'settings'
	| 'open'
	| 'login'
	| 'help'
	| 'exit';

/** The interactive menu shown by `bun start` without a URL. */
async function runMenu(context: RunContext): Promise<number> {
	const session: TrackResult[] = [];
	for (;;) {
		console.log(`\n${settingsLine(context)}`);
		let action: MenuAction;
		try {
			action = await select<MenuAction>({
				message: 'What do you want to do?',
				loop: false,
				pageSize: 12,
				choices: [
					{
						name: 'Download a track',
						value: 'download',
						description:
							'Paste a track or playlist link, or type words to search',
					},
					{
						name: 'Download several tracks',
						value: 'queue',
						description: 'Paste links one after another, then start them all',
					},
					{
						name: 'Download from a list file',
						value: 'file',
						description: 'A text file with one link per line',
					},
					new Separator(),
					{
						name: 'Settings',
						value: 'settings',
						description: 'Format, output folder and gate browser',
					},
					{ name: 'Open the output folder', value: 'open' },
					{
						name: 'Log in again',
						value: 'login',
						description: 'Redo the SoundCloud or Spotify login',
					},
					{ name: 'Command-line help', value: 'help' },
					{ name: 'Exit', value: 'exit' },
				],
			});
		} catch (error) {
			if (isPromptAbort(error)) break;
			throw error;
		}
		if (action === 'exit') break;
		try {
			const results = await runMenuAction(action, context);
			session.push(...results);
			if (results.length) {
				printResults(results, context.output);
				const retry = await saveFailures(results);
				if (retry.includes(FAILED_URLS)) {
					console.log(c.dim(`  Retry the failures later with: ${retry}`));
				}
			}
		} catch (error) {
			if (isPromptAbort(error)) {
				console.log(c.dim('Cancelled.'));
				continue;
			}
			const info = classifyError(error);
			printError(info.message, info.fix);
			reportStack(error);
			if (runLog) console.error(c.dim(`  Full log: ${runLog.path}`));
		}
	}
	if (session.length > 1) printSummary(session, 'This session');
	console.log(c.dim('Bye!'));
	return 0;
}

async function runMenuAction(
	action: Exclude<MenuAction, 'exit'>,
	context: RunContext,
): Promise<TrackResult[]> {
	switch (action) {
		case 'download': {
			const url = await askForTrack(context);
			return url ? runQueue([url], context) : [];
		}
		case 'queue': {
			const urls = await askForTrackList();
			return urls.length ? runQueue(urls, context) : [];
		}
		case 'file': {
			const path = await input({
				message: 'Path of the list file',
				default: 'tracks.txt',
			});
			const urls = await collectCliUrls({ urls: [], input: path.trim() });
			const start = await confirm({
				message: `Download ${urls.length} track${urls.length === 1 ? '' : 's'} from ${path.trim()}?`,
				default: true,
			});
			return start ? runQueue(urls, context) : [];
		}
		case 'settings':
			await editSettings(context);
			return [];
		case 'open':
			await openOutputFolder(context.output);
			return [];
		case 'login': {
			const before = process.env.SC_REFRESH_TOKEN;
			const accountBefore = tokenAccount(process.env.SC_OAUTH_TOKEN ?? '');
			await checkLogins(true);
			// The client keeps the login it started with; a new one needs a new client.
			if (process.env.SC_REFRESH_TOKEN !== before) {
				const accountAfter = tokenAccount(process.env.SC_OAUTH_TOKEN ?? '');
				const sameAccount =
					accountBefore !== null && accountBefore === accountAfter;
				// A cleanup the old account still owes must not run on another one.
				if (context.usedBrowser && !sameAccount) {
					console.warn(
						`${c.yellow(symbols.warn)} Skipped the previous SoundCloud account's pending cleanup, because you are now logged in to another account.`,
					);
					context.usedBrowser = false;
				}
				context.soundcloudClient = new SoundcloudClient();
			}
			return [];
		}
		case 'help':
			console.log(CLI_USAGE);
			return [];
	}
}

/** `Format mp3 · Folder ./downloads · Browser ask`. */
function settingsLine(context: RunContext): string {
	const item = (label: string, value: string) =>
		`${c.dim(label)} ${c.cyan(value)}`;
	return [
		item('Format', cliFormatName(context.output.format)),
		item('Folder', context.output.dir ?? './downloads'),
		item('Browser', browserLabel(context)),
	].join(c.dim('  ·  '));
}

function browserLabel(context: RunContext): string {
	if (context.browserMode) return context.browserMode;
	if (context.config)
		return `${configBrowserMode(context.config)} (config.json)`;
	return 'ask';
}

const configBrowserMode = (config: AppConfig): CliBrowserMode =>
	config.headless ? (config.xvfb ? 'xvfb' : 'headless') : 'headed';

const BACK = '\0back';
const MORE = '\0more';
const SEARCH_PAGE = 10;

/** A track link, typed in or picked from search results; null to go back. */
async function askForTrack(context: RunContext): Promise<string | null> {
	const query = await input({
		message: 'SoundCloud link or search words',
		validate: (value) => {
			if (!value.trim()) return 'Paste a link or type something to search for';
			if (!looksLikeUrl(value)) return true;
			return validateSoundcloudUrl(normalizeUrlInput(value));
		},
	});
	if (looksLikeUrl(query)) return normalizeUrlInput(query);

	let offset = 0;
	for (;;) {
		const { results, nextOffset } = await searchSoundcloud(
			context.soundcloudClient,
			{ q: query.trim(), limit: SEARCH_PAGE, offset },
		);
		if (results.length === 0) {
			console.log(
				`${c.yellow(symbols.warn)} No tracks found for “${query.trim()}”.`,
			);
			return null;
		}
		const width = Math.min(process.stdout.columns || 80, 120) - 6;
		const choice = await select<string>({
			message: `Results for “${query.trim()}”`,
			loop: false,
			pageSize: SEARCH_PAGE + 3,
			choices: [
				...results.map((result) => ({
					name: searchResultLabel(result, c, width),
					value: result.url,
					description: result.url,
				})),
				new Separator(),
				...(nextOffset !== null
					? [{ name: 'More results…', value: MORE }]
					: []),
				{ name: 'Back to the menu', value: BACK },
			],
		});
		if (choice === BACK) return null;
		if (choice === MORE && nextOffset !== null) {
			offset = nextOffset;
			continue;
		}
		return choice;
	}
}

/** Links pasted one after another until an empty line. */
async function askForTrackList(): Promise<string[]> {
	console.log(
		c.dim(
			'Paste track links (several per line are fine). Press Enter on an empty line to start.',
		),
	);
	const urls: string[] = [];
	for (;;) {
		const line = await input({
			message: `Track ${urls.length + 1}`,
			validate: (value) => {
				for (const url of splitUrls(value)) {
					const valid = validateSoundcloudUrl(normalizeUrlInput(url));
					if (valid !== true) return `${valid}: ${url}`;
				}
				return true;
			},
		});
		const added = splitUrls(line).map(normalizeUrlInput);
		if (added.length === 0) break;
		for (const url of added) {
			if (!urls.includes(url)) urls.push(url);
		}
	}
	if (urls.length > 0) {
		console.log(
			c.dim(`Queued ${urls.length} track${urls.length === 1 ? '' : 's'}.`),
		);
	}
	return urls;
}

type SettingsChoice = 'format' | 'dir' | 'browser' | 'back';

/** Changes the output settings for this run, and in .env when asked. */
async function editSettings(context: RunContext): Promise<void> {
	for (;;) {
		const choice = await select<SettingsChoice>({
			message: 'Settings',
			loop: false,
			pageSize: 8,
			choices: [
				{
					name: `Format          ${c.cyan(cliFormatName(context.output.format))}`,
					value: 'format',
				},
				{
					name: `Output folder   ${c.cyan(context.output.dir ?? './downloads')}`,
					value: 'dir',
				},
				{
					name: `Gate browser    ${c.cyan(browserLabel(context))}`,
					value: 'browser',
				},
				new Separator(),
				{ name: 'Back to the menu', value: 'back' },
			],
		});
		if (choice === 'back') return;

		if (choice === 'format') {
			const format = await select<string>({
				message: 'Output format',
				default: cliFormatName(context.output.format),
				choices: [
					{ name: 'MP3', value: 'mp3', description: 'Plays everywhere' },
					{
						name: 'M4A (AAC)',
						value: 'm4a-aac',
						description: 'Smaller files at the same quality',
					},
					{
						name: 'FLAC',
						value: 'flac',
						description: 'Lossless when the source is lossless',
					},
					{
						name: 'Original',
						value: 'original',
						description:
							'Keep the file as the gate delivers it: no conversion or tags',
					},
				],
			});
			const outputFormat = CLI_FORMATS[format];
			if (outputFormat) {
				context.output = { ...context.output, format: outputFormat };
				await offerToSave({ SC_GATE_DL_CLI_FORMAT: format });
			}
		} else if (choice === 'dir') {
			const value = await input({
				message: 'Folder for finished files (empty: keep them in ./downloads)',
				default: context.output.dir ?? '',
			});
			const dir = cliOutputFromEnv({ SC_GATE_DL_CLI_DIR: value }).dir;
			if (dir) await ensureOutputDir(dir);
			context.output = { ...context.output, dir };
			await offerToSave({ SC_GATE_DL_CLI_DIR: value.trim() });
		} else {
			const modes = BROWSER_MODES.filter(
				// Xvfb only exists on Linux.
				(mode) => mode !== 'xvfb' || process.platform === 'linux',
			);
			const mode = await select<CliBrowserMode | 'ask'>({
				message: 'Gate browser',
				default: context.browserMode ?? 'ask',
				choices: [
					{
						name: 'Ask when a gate needs it',
						value: 'ask',
						description: context.config
							? 'Use the setting in config.json'
							: 'The CLI asks once per run',
					},
					...modes.map((mode) => ({
						name: mode,
						value: mode,
						description: BROWSER_DESCRIPTIONS[mode],
					})),
				],
			});
			context.browserMode = mode === 'ask' ? undefined : mode;
			context.browser = undefined;
			await offerToSave({ SC_GATE_DL_CLI_BROWSER: mode });
		}
	}
}

const BROWSER_DESCRIPTIONS: Record<CliBrowserMode, string> = {
	headless: 'No window; fastest',
	xvfb: 'Invisible real window; gets past more anti-bot checks',
	headed: 'Visible window; needed to sign in to gates again',
};

async function offerToSave(values: Record<string, string>): Promise<void> {
	Object.assign(process.env, values);
	const save = await confirm({
		message: 'Keep this for next time? (saved in .env)',
		default: true,
	});
	if (!save) return;
	await setEnvValues('.env', values);
	console.log(`${c.green(symbols.ok)} Saved in .env`);
}

/** Opens the folder in Explorer, Finder or the Linux file manager. */
async function openOutputFolder(output: CliOutput): Promise<void> {
	const dir = resolve(output.dir ?? 'downloads');
	await ensureOutputDir(dir);
	try {
		Bun.spawn(openFolderCommand(dir), {
			stdio: ['ignore', 'ignore', 'ignore'],
		}).unref();
		console.log(`${c.green(symbols.ok)} Asked the file manager to open ${dir}`);
	} catch {
		console.log(
			`${c.yellow(symbols.warn)} Could not open a file manager. The folder is ${dir}`,
		);
	}
}

/** Undo the follows, likes, comments and reposts the gates made. */
async function cleanupAccount(context: RunContext): Promise<void> {
	// The browserless paths never touch the SoundCloud account (Hypeddit's HTTP
	// path only declares the gates as skipped).
	if (!context.usedBrowser) return;
	let result: CleanupResult | undefined;
	if (context.args.yes) {
		result = await context.soundcloudClient.cleanup(false);
	} else if (context.config) {
		if (context.config.cleanupSoundCloudAccount) {
			result = await context.soundcloudClient.cleanup(false);
		}
	} else if (mode.interactive) {
		result = await context.soundcloudClient.cleanup();
	} else {
		console.warn(
			`${c.yellow(symbols.warn)} Skipped the SoundCloud account cleanup: nobody can confirm it here. Fix: add --yes, or set "cleanupSoundCloudAccount" in config.json.`,
		);
	}
	if (result?.failed) {
		console.warn(
			`${c.yellow(symbols.warn)} SoundCloud refused ${result.failed} cleanup item${result.failed === 1 ? '' : 's'}: ${result.firstError}`,
		);
	}
	// In the menu, the next track starts with a clean account.
	context.usedBrowser = false;
}

/** The track's gate, or the fallback the user picks when it has none. */
async function findGate(
	track: Awaited<ReturnType<SoundcloudClient['getTrack']>>,
	soundcloudUrl: string,
	context: RunContext,
): Promise<GateUrlMatch | null> {
	const { soundcloudClient, args } = context;
	const creatorDownload = await checkCreatorDownload(track, soundcloudUrl);
	if (creatorDownload.warning) console.warn(creatorDownload.warning);
	if (creatorDownload.available) {
		console.log(
			`${c.green(symbols.ok)} Creator-enabled SoundCloud download found, skipping the gate`,
		);
		return { url: soundcloudUrl, provider: 'soundcloud', type: 'purchase_url' };
	}
	const gate = await soundcloudClient.getGateURL(track);
	if (gate?.url) return gate;

	const noGate = new CliError('This track has no gate or Bandcamp link.', {
		code: 'NO_GATE',
		exitCode: EXIT.notFound,
		fix: `Download SoundCloud's stream instead: bun start --fallback ytdlp ${soundcloudUrl}`,
	});
	if (args.fallback === 'skip') throw noGate;
	if (!args.fallback && args.dryRun) return null;
	if (!args.fallback && !mode.interactive) throw noGate;
	const fallback =
		args.fallback ??
		(await select({
			message: 'No gate / Bandcamp URL found on this track. What next?',
			choices: [
				{
					name: 'Download via yt-dlp from SoundCloud',
					value: 'ytdlp' as const,
				},
				{
					name: 'Enter a gate / Bandcamp / direct download / resolvable URL',
					value: 'manual' as const,
				},
			],
		}));
	if (fallback === 'ytdlp') {
		return { url: soundcloudUrl, provider: 'soundcloud', type: 'purchase_url' };
	}

	const manualUrl = await input({
		message: `Enter a ${SUPPORTED_SOURCES}`,
		validate: async (value) => {
			const resolved = await resolveGateUrlOrFollow(value);
			if (!resolved || resolved.provider === 'soundcloud') {
				return `A valid ${SUPPORTED_SOURCES} is required`;
			}
			return true;
		},
	});
	const resolved = await resolveGateUrlOrFollow(manualUrl);
	if (!resolved || resolved.provider === 'soundcloud') {
		throw new Error(`A valid ${SUPPORTED_SOURCES} is required`);
	}
	return {
		url: resolved.url,
		provider: resolved.provider,
		type: 'purchase_url',
	};
}

/** Browser mode and sign-in choice: --browser, then config.json, then ask. */
async function chooseBrowser(
	context: RunContext,
): Promise<NonNullable<RunContext['browser']>> {
	if (context.browser) return context.browser;
	const { config } = context;

	let browserMode: CliBrowserMode;
	if (context.browserMode) {
		browserMode = context.browserMode;
	} else if (config) {
		browserMode = configBrowserMode(config);
	} else if (!mode.interactive) {
		// Nobody to ask: the browser that needs no screen.
		browserMode = 'headless';
	} else {
		const headless = await confirm({
			message: 'Run headless? (no browser window)',
			default: true,
		});
		const xvfb =
			headless &&
			// Xvfb only exists on Linux.
			process.platform === 'linux' &&
			(await confirm({
				message:
					'Use Xvfb for stronger anti-bot protection? (invisible headed browser)',
				default: false,
			}));
		browserMode = headless ? (xvfb ? 'xvfb' : 'headless') : 'headed';
	}

	const initializeLogins = config
		? config.initializeLogins
		: browserMode === 'headed' &&
			mode.interactive &&
			(await confirm({
				message:
					'Sign in again in the gate browser first? Only needed when a gate fails because its saved login stopped working.',
				default: false,
			}));
	if (initializeLogins && !mode.interactive) {
		throw new CliError(
			'config.json asks to sign in again in the gate browser, but nobody can answer here.',
			{
				code: 'NEEDS_INPUT',
				exitCode: EXIT.usage,
				fix: 'Run it in a terminal without --no-input, or set "initializeLogins" to false in config.json.',
			},
		);
	}
	// Signing in needs a visible browser; headless and Xvfb runs would wait for
	// a login nobody can see.
	if (initializeLogins && browserMode !== 'headed') {
		throw new Error(
			'Initializing logins needs a visible browser. Run with --browser headed, or set "headless" to false in config.json.',
		);
	}
	context.browser = { mode: browserMode, initializeLogins };
	return context.browser;
}

/** Runs one browser gate, signing in first when this run asked for it. */
async function runBrowserGate(
	downloader: GateDownloader,
	gateUrl: string,
	options: BandcampGateOptions,
	context: RunContext,
): Promise<string | null> {
	const { initializeLogins } = await chooseBrowser(context);
	const signIn = initializeLogins && !context.loginsInitialized;
	if (signIn && !context.signInCookies) {
		// Sign in in Firefox before the gate browser opens, so only that window
		// waits for the user.
		context.signInCookies = (await soundcloudSessionFromFirefox()) ?? [];
	}
	try {
		await downloader.initialize();
		// From here on the gate may follow, like or comment, so the account gets
		// cleaned up even when the gate fails later. A browser that never started
		// touched nothing.
		context.usedBrowser = true;
		if (signIn) {
			await downloader.prepareLogins(context.signInCookies);
			context.loginsInitialized = true;
			if (context.config) {
				context.config = { ...context.config, initializeLogins: false };
				await saveConfig(context.config);
				console.log(
					`${c.green(symbols.ok)} Updated config.json: initializeLogins set to false`,
				);
			}
		}
		return await downloader.downloadAudio(gateUrl, options);
	} finally {
		await downloader.close();
	}
}

async function downloadTrack(
	url: string,
	context: RunContext,
): Promise<TrackResult> {
	const { soundcloudClient, output } = context;
	const soundcloudUrl = await resolveSoundcloudUrl(url);
	const track = await soundcloudClient.getTrack(soundcloudUrl);
	const trackName = `${getDefaultMetadata(track).artist ?? track.user.username} – ${track.title}`;
	console.log(
		`\n${c.magenta(symbols.note)} ${c.bold(track.title)} ${c.dim(
			`— ${getDefaultMetadata(track).artist ?? track.user.username} · ${formatDuration(track.full_duration || track.duration)}`,
		)}`,
	);
	const gate = await findGate(track, soundcloudUrl, context);
	if (!gate) {
		// --dry-run without --fallback: report the missing gate, ask nothing.
		return { url, path: null, track: trackName, gate: null, planned: true };
	}
	const gateUrl = gate.url;
	console.log(
		`${c.dim(`  ${symbols.arrow} via`)} ${c.cyan(PROVIDER_LABELS[gate.provider])} ${c.dim(gateUrl)}`,
	);
	const gateInfo = { provider: gate.provider, url: gateUrl };
	if (context.args.dryRun) {
		return { url, path: null, track: trackName, gate: gateInfo, planned: true };
	}

	const selectBandcampTrack: NonNullable<
		YtDlpDownloadOptions['onAlbumMatchFailed']
	> = async (error) => {
		if (!mode.interactive) {
			throw new CliError(
				`The Bandcamp album has no track that matches “${error.matchTitle ?? track.title}”.`,
				{
					code: 'BANDCAMP_TRACK_AMBIGUOUS',
					exitCode: EXIT.notFound,
					fix: `Run it in a terminal to pick the album track: bun start ${url}`,
				},
			);
		}
		return select({
			message: error.matchTitle
				? `Could not match “${error.matchTitle}”. Pick a Bandcamp album track:`
				: 'Pick a track from the Bandcamp album:',
			choices: error.tracks.map((t) => ({
				name:
					t.score > 0
						? `${t.title} (${Math.round(t.score * 100)}% match)`
						: t.title,
				value: t.url,
			})),
		});
	};
	const bandcampOptions: BandcampGateOptions = {
		matchTitle: track.title,
		onAlbumMatchFailed: selectBandcampTrack,
	};
	const gateConfig = async (): Promise<GateConfig> => ({
		...context.gateIdentity,
		browserMode: (await chooseBrowser(context)).mode,
	});

	let downloadFilename: string | null = null;
	if (gate.provider === 'bandcamp' || gate.provider === 'soundcloud') {
		const sourceLabel =
			gate.provider === 'bandcamp' ? 'Bandcamp' : 'SoundCloud';
		downloadFilename = await new YtDlpDownloader(sourceLabel).downloadAudio(
			gateUrl,
			bandcampOptions,
		);
	} else if (gate.provider === 'direct') {
		downloadFilename = await new DirectDownloader().downloadAudio(gateUrl);
	} else if (gate.provider === 'backyardmix' || gate.provider === 'artistfy') {
		const config = await gateConfig();
		const downloader =
			gate.provider === 'backyardmix'
				? new BackyardmixDownloader(config)
				: new ArtistfyDownloader(config);
		// These only sign in to SoundCloud for some gates.
		const usedBrowser = context.usedBrowser;
		try {
			downloadFilename = await runBrowserGate(downloader, gateUrl, {}, context);
		} finally {
			context.usedBrowser =
				usedBrowser || downloader.usedSoundcloudAccount === true;
		}
	} else if (gate.provider === 'hypeddit') {
		// Plain HTTP first (email and social skip gates), the browser when needed.
		downloadFilename = await new HypedditHttpDownloader({
			...context.gateIdentity,
			browserMode: 'headless',
		}).tryDownload(gateUrl);
		if (!downloadFilename) {
			downloadFilename = await runBrowserGate(
				new HypedditDownloader(await gateConfig()),
				gateUrl,
				bandcampOptions,
				context,
			);
		}
	} else {
		const create = BROWSER_GATES[gate.provider];
		if (!create) {
			throw new Error(`${gate.provider} links are not supported in the CLI.`);
		}
		downloadFilename = await runBrowserGate(
			create(await gateConfig()),
			gateUrl,
			bandcampOptions,
			context,
		);
	}

	if (!downloadFilename) {
		throw new CliError('The gate did not deliver a file.', {
			code: 'GATE_NO_FILE',
			fix: GATE_FIX,
		});
	}

	downloadFilename = await resolveDownloadedAudio(downloadFilename);
	let outputPath = join('./downloads', downloadFilename);
	if (output.format !== 'original') {
		const artworkUrl = soundcloudClient.getArtworkUrl(track);
		// A missing cover must not lose a finished download.
		const artwork = await soundcloudClient
			.fetchArtwork(artworkUrl)
			.catch((error) => {
				console.warn(`Failed to fetch artwork: ${errorMessage(error)}`);
				return null;
			});

		const audioProcessor = new AudioProcessor(
			context.ffmpegBin,
			context.ffprobeBin,
			output.bitrateKbps,
		);
		const metadata =
			output.reviewTags && mode.interactive
				? await audioProcessor.promptForMetadata(track, downloadFilename)
				: getDefaultMetadata(track);

		const losslessHandling = context.config
			? context.config.deleteLosslessAfterConversion
				? 'always'
				: 'never'
			: mode.interactive
				? 'prompt'
				: 'never';

		outputPath = await audioProcessor.processAudio(downloadFilename, metadata, {
			artwork,
			losslessHandling,
			outputFormat: output.format,
			sourceUrl: soundcloudUrl,
		});
	}
	if (output.dir) {
		const saved = await moveIntoLibrary(outputPath, output.dir);
		outputPath = join(output.dir, saved);
	}
	const size = await stat(outputPath).then(
		(file) => file.size,
		() => undefined,
	);
	return { url, path: outputPath, track: trackName, size, gate: gateInfo };
}

// Last, so every constant above is set before the run uses it.
try {
	const args = parseCliArgs(process.argv.slice(2));
	debug = args.debug;
	mode = resolveCliMode(args);
	if (args.help) {
		emit(CLI_USAGE);
		process.exit(EXIT.ok);
	}
	if (args.version) {
		emit(versionText());
		process.exit(EXIT.ok);
	}
	configureConsole(mode);
	runLog = startRunLog(undefined, [
		// The run ID first: src/cli.ts only reads the start of the file.
		...(process.env[RUN_ID_ENV] ? [`Run: ${process.env[RUN_ID_ENV]}`] : []),
		`Command: bun start ${process.argv.slice(2).join(' ')}`,
		`Platform: ${process.platform} ${process.arch}, Bun ${Bun.version}`,
	]);
	process.exitCode = await main(args);
	if (process.exitCode !== 0 && runLog && !mode.json) {
		console.error(c.dim(`  Full log: ${runLog.path}`));
	}
} catch (error) {
	exitWithError(error);
}
