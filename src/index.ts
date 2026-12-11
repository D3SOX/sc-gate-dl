import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { confirm, input, select } from '@inquirer/prompts';
import type { CookieData } from 'puppeteer';
import { resolveDownloadedAudio } from './archiveAudio';
import { AudioProcessor } from './audioProcessor';
import { BackyardmixDownloader } from './backyardmix';
import type { BandcampGateOptions } from './bandcampGate';
import {
	CLI_USAGE,
	type CliArgs,
	type CliBrowserMode,
	CliUsageError,
	collectCliUrls,
	parseCliArgs,
} from './cliArgs';
import { type CliOutput, cliOutputFromEnv } from './cliOutput';
import { type AppConfig, loadConfig, saveConfig } from './config';
import { DirectDownloader } from './directDownload';
import { DownloadgaterDownloader } from './downloadgater';
import { DroploudDownloader } from './droploud';
import { resolveGateIdentityEnv } from './envFile';
import { FangateDownloader } from './fangate';
import { GaterushDownloader } from './gaterush';
import { prepareCliLogins } from './guidedLogin';
import { HypedditDownloader } from './hypeddit';
import { HypedditHttpDownloader } from './hypedditHttp';
import { moveIntoLibrary } from './libraryDestination';
import { MypresskitDownloader } from './mypresskit';
import { PumpyoursoundDownloader } from './pumpyoursound';
import { type RunLog, startRunLog } from './runLog';
import { SoundcloudClient } from './soundcloud';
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
	'Hypeddit, Droploud, GateRush, DownloadGater, StillHype, PumpYourSound, MyPressKit, Fangate, Backyard Mix, Bandcamp, direct download, or smart-link URL';

/** What every browser gate downloader offers the CLI. */
interface GateDownloader {
	initialize(): Promise<unknown>;
	prepareLogins(signInCookies?: CookieData[]): Promise<unknown>;
	downloadAudio(
		url: string,
		options?: BandcampGateOptions,
	): Promise<string | null>;
	close(): Promise<unknown>;
	/** Backyard Mix only uses the SoundCloud account for some gates. */
	usedSoundcloudAccount?: boolean;
}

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
	/** Browser answers, asked at most once per run. */
	browser?: { mode: CliBrowserMode; initializeLogins: boolean };
	/** Set once the gate browser has signed in again in this run. */
	loginsInitialized: boolean;
	signInCookies?: CookieData[];
	usedBrowser: boolean;
}

interface TrackResult {
	url: string;
	/** Where the finished file is, or null when the download failed. */
	path: string | null;
	error?: string;
}

const errorMessage = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

const isPromptAbort = (error: unknown) =>
	error instanceof Error && error.name === 'ExitPromptError';

let debug = process.argv.includes('--debug');
let runLog: RunLog | null = null;

/** The stack goes to the log file always, and to the screen with --debug. */
function reportStack(error: unknown): void {
	if (!(error instanceof Error) || !error.stack) return;
	if (debug) console.error(error.stack);
	else runLog?.write(error.stack);
}

/** Ends the run on an error, with the message last on screen. */
function exitWithError(error: unknown): never {
	if (isPromptAbort(error)) {
		console.log('\nAborted by user.');
		process.exit(130);
	}
	console.error(`\n✗ ${errorMessage(error)}`);
	if (error instanceof CliUsageError) process.exit(2);
	reportStack(error);
	if (runLog) console.error(`  Full log: ${runLog.path}`);
	if (!debug) console.error('  Run with --debug to see where it failed.');
	process.exit(1);
}

// Errors outside the awaited flow, such as from a browser event handler,
// would otherwise end the run with output nobody can scroll back to.
process.on('uncaughtException', exitWithError);
process.on('unhandledRejection', exitWithError);

try {
	const args = parseCliArgs(process.argv.slice(2));
	debug = args.debug;
	if (args.help) {
		console.log(CLI_USAGE);
		process.exit(0);
	}
	runLog = startRunLog(undefined, [
		`Command: bun start ${process.argv.slice(2).join(' ')}`,
		`Platform: ${process.platform} ${process.arch}, Bun ${Bun.version}`,
	]);
	process.exitCode = await main(args);
	if (process.exitCode !== 0 && runLog) {
		console.error(`  Full log: ${runLog.path}`);
	}
} catch (error) {
	exitWithError(error);
}

async function main(args: CliArgs): Promise<number> {
	const ffmpegBin = await getFfmpegBin();
	const ffprobeBin = await getFfprobeBin();

	const SC_COMMENT = process.env.SC_COMMENT;
	if (!SC_COMMENT) {
		throw new Error('SC_COMMENT is required. Please set it in your .env file.');
	}
	if (SC_COMMENT.trim().length < 2) {
		throw new Error(
			'SC_COMMENT must be at least 2 characters (Droploud disables Connect otherwise).',
		);
	}
	// Optional — only required when a gate actually asks for name/email.
	const { name, email } = await resolveGateIdentityEnv();

	const config = await loadConfig();
	const output = cliOutputFromEnv({
		...process.env,
		...(args.format ? { SC_GATE_DL_CLI_FORMAT: args.format } : {}),
		...(args.outputDir ? { SC_GATE_DL_CLI_DIR: args.outputDir } : {}),
	});
	if (output.dir) {
		// Fail before the download, not after it, when the folder is unusable.
		await mkdir(output.dir, { recursive: true }).catch((error) => {
			throw new Error(
				`The output folder ${output.dir} cannot be used: ${errorMessage(error)}`,
			);
		});
	}

	// Read --input before logging in, so a typo fails right away.
	const urls = await collectCliUrls(args);

	const soundcloudLogin = await prepareCliLogins({
		force: args.login,
		interactive: Boolean(process.stdin.isTTY),
		confirm: (message, defaultValue) =>
			confirm({ message, default: defaultValue }),
	});
	// `bun start --login` without a URL only logs in.
	if (args.login && urls.length === 0) {
		return soundcloudLogin === 'missing' || soundcloudLogin === 'invalid'
			? 1
			: 0;
	}

	const context: RunContext = {
		args,
		config,
		output,
		ffmpegBin,
		ffprobeBin,
		gateIdentity: { name, email, comment: SC_COMMENT },
		soundcloudClient: new SoundcloudClient(),
		loginsInitialized: false,
		usedBrowser: false,
	};

	if (urls.length <= 1) {
		const result = await downloadTrack(await askForTrackUrl(urls[0]), context);
		await cleanupAccount(context);
		if (!result.path) console.error(`✗ ${result.error}`);
		return result.path ? 0 : 1;
	}

	const results: TrackResult[] = [];
	for (const [index, url] of urls.entries()) {
		console.log(`\n━━ [${index + 1}/${urls.length}] ${url}`);
		const validation = validateSoundcloudUrl(url);
		if (validation !== true) {
			console.error(`✗ ${validation}`);
			results.push({ url, path: null, error: validation });
			continue;
		}
		try {
			results.push(await downloadTrack(url, context));
		} catch (error) {
			if (isPromptAbort(error)) throw error;
			console.error(`✗ ${errorMessage(error)}`);
			reportStack(error);
			results.push({ url, path: null, error: errorMessage(error) });
		}
	}
	await cleanupAccount(context);
	printSummary(results);
	return results.every((result) => result.path) ? 0 : 1;
}

/** The URL given on the command line, or one the user types in. */
async function askForTrackUrl(url: string | undefined): Promise<string> {
	if (url) {
		const validation = validateSoundcloudUrl(url);
		if (validation === true) return url;
		console.log(validation);
	}
	return input({
		message: 'Enter the URL of the SoundCloud track',
		validate: validateSoundcloudUrl,
	});
}

function printSummary(results: TrackResult[]): void {
	const done = results.filter((result) => result.path);
	const failed = results.filter((result) => !result.path);
	console.log(
		`\n━━ Finished: ${done.length} downloaded, ${failed.length} failed`,
	);
	for (const result of done) console.log(`  ✓ ${result.path}`);
	for (const result of failed) {
		console.log(`  ✗ ${result.url}\n    ${result.error ?? 'No file'}`);
	}
}

/** Undo the follows, likes, comments and reposts the gates made. */
async function cleanupAccount(context: RunContext): Promise<void> {
	// The browserless paths never touch the SoundCloud account (Hypeddit's HTTP
	// path only declares the gates as skipped).
	if (!context.usedBrowser) return;
	if (context.config) {
		if (context.config.cleanupSoundCloudAccount) {
			await context.soundcloudClient.cleanup(false);
		}
	} else {
		await context.soundcloudClient.cleanup();
	}
}

/** The track's gate, or the fallback the user picks when it has none. */
async function findGate(
	track: Awaited<ReturnType<SoundcloudClient['getTrack']>>,
	soundcloudUrl: string,
	soundcloudClient: SoundcloudClient,
): Promise<GateUrlMatch> {
	const creatorDownload = await checkCreatorDownload(track, soundcloudUrl);
	if (creatorDownload.warning) console.warn(creatorDownload.warning);
	if (creatorDownload.available) {
		console.log(
			'✓ Creator-enabled SoundCloud download found, skipping the gate',
		);
		return { url: soundcloudUrl, provider: 'soundcloud', type: 'purchase_url' };
	}
	const gate = await soundcloudClient.getGateURL(track);
	if (gate?.url) return gate;

	const fallback = await select({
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
	});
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
	const { args, config } = context;

	let mode: CliBrowserMode;
	if (args.browser) {
		mode = args.browser;
	} else if (config) {
		mode = config.headless ? (config.xvfb ? 'xvfb' : 'headless') : 'headed';
	} else {
		const headless = await confirm({
			message: 'Run headless? (no browser window)',
			default: true,
		});
		const xvfb =
			headless &&
			(await confirm({
				message:
					'Use Xvfb for stronger anti-bot protection? (invisible headed browser)',
				default: false,
			}));
		mode = headless ? (xvfb ? 'xvfb' : 'headless') : 'headed';
	}

	const initializeLogins = config
		? config.initializeLogins
		: mode === 'headed' &&
			(await confirm({
				message:
					'Sign in again in the gate browser first? Only needed when a gate fails because its saved login stopped working.',
				default: false,
			}));
	// Signing in needs a visible browser; headless and Xvfb runs would wait for
	// a login nobody can see.
	if (initializeLogins && mode !== 'headed') {
		throw new Error(
			'Initializing logins needs a visible browser. Run with --browser headed, or set "headless" to false in config.json.',
		);
	}
	context.browser = { mode, initializeLogins };
	return context.browser;
}

/** Runs one browser gate, signing in first when this run asked for it. */
async function runBrowserGate(
	downloader: GateDownloader,
	gateUrl: string,
	options: BandcampGateOptions,
	context: RunContext,
): Promise<string | null> {
	context.usedBrowser = true;
	const { initializeLogins } = await chooseBrowser(context);
	const signIn = initializeLogins && !context.loginsInitialized;
	if (signIn && !context.signInCookies) {
		// Sign in in Firefox before the gate browser opens, so only that window
		// waits for the user.
		context.signInCookies = (await soundcloudSessionFromFirefox()) ?? [];
	}
	try {
		await downloader.initialize();
		if (signIn) {
			await downloader.prepareLogins(context.signInCookies);
			context.loginsInitialized = true;
			if (context.config) {
				context.config = { ...context.config, initializeLogins: false };
				await saveConfig(context.config);
				console.log('✓ Updated config.json: initializeLogins set to false');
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
	const gate = await findGate(track, soundcloudUrl, soundcloudClient);
	const gateUrl = gate.url;

	const selectBandcampTrack: NonNullable<
		YtDlpDownloadOptions['onAlbumMatchFailed']
	> = async (error) =>
		select({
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
	} else if (gate.provider === 'backyardmix') {
		const downloader = new BackyardmixDownloader(await gateConfig());
		// Backyard Mix only signs in to SoundCloud for some gates.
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
		return { url, path: null, error: 'The gate did not deliver a file.' };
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
		const metadata = output.reviewTags
			? await audioProcessor.promptForMetadata(track, downloadFilename)
			: getDefaultMetadata(track);

		const losslessHandling = context.config
			? context.config.deleteLosslessAfterConversion
				? 'always'
				: 'never'
			: 'prompt';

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
		console.log(`✓ Saved ${outputPath}`);
	}
	return { url, path: outputPath };
}
