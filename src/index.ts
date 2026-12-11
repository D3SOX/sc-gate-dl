import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { confirm, input, select } from '@inquirer/prompts';
import { resolveDownloadedAudio } from './archiveAudio';
import { AudioProcessor } from './audioProcessor';
import { BackyardmixDownloader } from './backyardmix';
import { cliOutputFromEnv } from './cliOutput';
import { loadConfig, saveConfig } from './config';
import { DirectDownloader } from './directDownload';
import { DownloadgaterDownloader } from './downloadgater';
import { DroploudDownloader } from './droploud';
import { resolveGateIdentityEnv } from './envFile';
import { FangateDownloader } from './fangate';
import { GaterushDownloader } from './gaterush';
import { parseCliArgs, prepareCliLogins } from './guidedLogin';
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
import {
	type GateUrlMatch,
	getDefaultMetadata,
	getFfmpegBin,
	getFfprobeBin,
	resolveGateUrlOrFollow,
	resolveSoundcloudUrl,
	validateSoundcloudUrl,
} from './utils';
import { YtDlpDownloader, type YtDlpDownloadOptions } from './ytdlp';

let runLog: RunLog | null = null;

/**
 * Ends the run on an error with the message last on screen and the whole
 * output in logs/last-run.log, which survives a prompt or progress bar
 * redrawing the terminal and a window that closes on exit.
 */
function exitWithError(error: unknown): never {
	if (error instanceof Error && error.name === 'ExitPromptError') {
		console.log('\nAborted by user.');
		process.exit(0);
	}
	console.error(
		`\n✗ ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
	);
	if (runLog) console.error(`\nFull log: ${runLog.path}`);
	process.exit(1);
}

// Errors outside the awaited flow, such as from a browser event handler,
// end the run through the same report.
process.on('uncaughtException', exitWithError);
process.on('unhandledRejection', exitWithError);

try {
	const args = parseCliArgs(process.argv.slice(2));
	runLog = startRunLog(undefined, [
		`Command: bun start ${process.argv.slice(2).join(' ')}`,
		`Platform: ${process.platform} ${process.arch}, Bun ${Bun.version}`,
	]);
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
	const { name: GATE_NAME, email: GATE_EMAIL } = await resolveGateIdentityEnv();

	const config = await loadConfig();
	const output = cliOutputFromEnv();
	if (output.dir) {
		// Fail before the download, not after it, when the folder is unusable.
		await mkdir(output.dir, { recursive: true }).catch((error) => {
			throw new Error(
				`SC_GATE_DL_CLI_DIR=${output.dir} cannot be used: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
	}

	const soundcloudLogin = await prepareCliLogins({
		force: args.login,
		interactive: Boolean(process.stdin.isTTY),
		confirm: (message, defaultValue) =>
			confirm({ message, default: defaultValue }),
	});
	// `bun start --login` without a URL only logs in.
	if (args.login && !args.url) {
		const failed =
			soundcloudLogin === 'missing' || soundcloudLogin === 'invalid';
		process.exit(failed ? 1 : 0);
	}

	const soundcloudArg = args.url;
	const soundcloudArgValidation = soundcloudArg
		? validateSoundcloudUrl(soundcloudArg)
		: true;

	if (soundcloudArg && soundcloudArgValidation !== true) {
		console.log(soundcloudArgValidation);
	}
	const soundcloudUrl = await resolveSoundcloudUrl(
		soundcloudArg && soundcloudArgValidation === true
			? soundcloudArg
			: await input({
					message: 'Enter the URL of the SoundCloud track',
					validate: validateSoundcloudUrl,
				}),
	);

	const soundcloudClient = new SoundcloudClient();
	const track = await soundcloudClient.getTrack(soundcloudUrl);

	const creatorDownload = await checkCreatorDownload(track, soundcloudUrl);
	if (creatorDownload.warning) console.warn(creatorDownload.warning);
	if (creatorDownload.available) {
		console.log(
			'✓ Creator-enabled SoundCloud download found, skipping the gate',
		);
	}
	let gate: GateUrlMatch | null = creatorDownload.available
		? { url: soundcloudUrl, provider: 'soundcloud', type: 'purchase_url' }
		: await soundcloudClient.getGateURL(track);
	let gateUrl = gate?.url ?? null;

	if (!gateUrl) {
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
			gateUrl = soundcloudUrl;
			gate = { url: gateUrl, provider: 'soundcloud', type: 'purchase_url' };
		} else {
			gateUrl = await input({
				message:
					'Enter a Hypeddit, Droploud, GateRush, DownloadGater, StillHype, PumpYourSound, MyPressKit, Fangate, Backyard Mix, Bandcamp, direct download, or smart-link URL',
				validate: async (value) => {
					const resolved = await resolveGateUrlOrFollow(value);
					if (!resolved || resolved.provider === 'soundcloud') {
						return 'A valid Hypeddit, Droploud, GateRush, DownloadGater, StillHype, PumpYourSound, MyPressKit, Fangate, Backyard Mix, Bandcamp, direct download, or resolvable gate URL is required';
					}
					return true;
				},
			});
			const resolved = await resolveGateUrlOrFollow(gateUrl);
			gate =
				resolved && resolved.provider !== 'soundcloud'
					? {
							url: resolved.url,
							provider: resolved.provider,
							type: 'purchase_url',
						}
					: null;
			if (gate) {
				gateUrl = gate.url;
			}
		}
	}

	if (!gateUrl || !gate) {
		throw new Error(
			'A valid Hypeddit, Droploud, GateRush, DownloadGater, StillHype, PumpYourSound, MyPressKit, Fangate, Bandcamp, direct download, or SoundCloud URL is required',
		);
	}

	const isBrowserless =
		gate.provider === 'bandcamp' ||
		gate.provider === 'soundcloud' ||
		gate.provider === 'direct';

	const headless = isBrowserless
		? true
		: config
			? config.headless
			: await confirm({
					message: 'Run headless? (no browser window)',
					default: true,
				});
	const xvfb =
		!isBrowserless && headless
			? config
				? config.xvfb
				: await confirm({
						message:
							'Use Xvfb for stronger anti-bot protection? (invisible headed browser)',
						default: false,
					})
			: false;

	const initializeLogins = isBrowserless
		? false
		: config
			? config.initializeLogins
			: !headless &&
				(await confirm({
					message:
						'Sign in again in the gate browser first? Only needed when a gate fails because its saved login stopped working.',
					default: false,
				}));
	// Signing in needs a visible browser; headless and Xvfb runs would wait for
	// a login nobody can see.
	if (initializeLogins && headless) {
		throw new Error(
			'Initializing logins needs a visible browser. Set "headless" to false in config.json for this run.',
		);
	}

	const gateConfig = {
		name: GATE_NAME,
		email: GATE_EMAIL,
		comment: SC_COMMENT,
		browserMode: xvfb
			? ('xvfb' as const)
			: headless
				? ('headless' as const)
				: ('headed' as const),
	};

	const selectBandcampTrack: NonNullable<
		YtDlpDownloadOptions['onAlbumMatchFailed']
	> = async (error) => {
		const selected = await select({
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
		return selected;
	};

	// Sign in in Firefox before a gate browser opens, so only that window waits
	// for the user.
	const signInCookies = initializeLogins
		? ((await soundcloudSessionFromFirefox()) ?? [])
		: undefined;

	let downloadFilename: string | null = null;
	let usedBrowser = false;

	if (gate.provider === 'bandcamp' || gate.provider === 'soundcloud') {
		const sourceLabel =
			gate.provider === 'bandcamp' ? 'Bandcamp' : 'SoundCloud';
		const ytDlpDownloader = new YtDlpDownloader(sourceLabel);
		downloadFilename = await ytDlpDownloader.downloadAudio(gateUrl, {
			matchTitle: track.title,
			onAlbumMatchFailed: selectBandcampTrack,
		});
	} else if (gate.provider === 'direct') {
		const directDownloader = new DirectDownloader();
		downloadFilename = await directDownloader.downloadAudio(gateUrl);
	} else if (gate.provider === 'droploud') {
		usedBrowser = true;
		const droploudDownloader = new DroploudDownloader(gateConfig);
		try {
			await droploudDownloader.initialize();
			if (initializeLogins) {
				await droploudDownloader.prepareLogins(signInCookies);
				if (config) {
					await saveConfig({ ...config, initializeLogins: false });
					console.log('✓ Updated config.json: initializeLogins set to false');
				}
			}
			downloadFilename = await droploudDownloader.downloadAudio(gateUrl);
		} finally {
			await droploudDownloader.close();
		}
	} else if (gate.provider === 'gaterush') {
		usedBrowser = true;
		const gaterushDownloader = new GaterushDownloader(gateConfig);
		try {
			await gaterushDownloader.initialize();
			if (initializeLogins) {
				await gaterushDownloader.prepareLogins(signInCookies);
				if (config) {
					await saveConfig({ ...config, initializeLogins: false });
					console.log('✓ Updated config.json: initializeLogins set to false');
				}
			}
			downloadFilename = await gaterushDownloader.downloadAudio(gateUrl);
		} finally {
			await gaterushDownloader.close();
		}
	} else if (gate.provider === 'downloadgater') {
		usedBrowser = true;
		const downloadgaterDownloader = new DownloadgaterDownloader(gateConfig);
		try {
			await downloadgaterDownloader.initialize();
			if (initializeLogins) {
				await downloadgaterDownloader.prepareLogins(signInCookies);
				if (config) {
					await saveConfig({ ...config, initializeLogins: false });
					console.log('✓ Updated config.json: initializeLogins set to false');
				}
			}
			downloadFilename = await downloadgaterDownloader.downloadAudio(gateUrl);
		} finally {
			await downloadgaterDownloader.close();
		}
	} else if (gate.provider === 'stillhype') {
		usedBrowser = true;
		const stillhypeDownloader = new StillhypeDownloader(gateConfig);
		try {
			await stillhypeDownloader.initialize();
			if (initializeLogins) {
				await stillhypeDownloader.prepareLogins(signInCookies);
				if (config) {
					await saveConfig({ ...config, initializeLogins: false });
					console.log('✓ Updated config.json: initializeLogins set to false');
				}
			}
			downloadFilename = await stillhypeDownloader.downloadAudio(gateUrl);
		} finally {
			await stillhypeDownloader.close();
		}
	} else if (gate.provider === 'pumpyoursound') {
		usedBrowser = true;
		const pumpyoursoundDownloader = new PumpyoursoundDownloader(gateConfig);
		try {
			await pumpyoursoundDownloader.initialize();
			if (initializeLogins) {
				await pumpyoursoundDownloader.prepareLogins(signInCookies);
				if (config) {
					await saveConfig({ ...config, initializeLogins: false });
					console.log('✓ Updated config.json: initializeLogins set to false');
				}
			}
			downloadFilename = await pumpyoursoundDownloader.downloadAudio(gateUrl, {
				matchTitle: track.title,
				onAlbumMatchFailed: selectBandcampTrack,
			});
		} finally {
			await pumpyoursoundDownloader.close();
		}
	} else if (gate.provider === 'mypresskit') {
		usedBrowser = true;
		const mypresskitDownloader = new MypresskitDownloader(gateConfig);
		try {
			await mypresskitDownloader.initialize();
			if (initializeLogins) {
				await mypresskitDownloader.prepareLogins(signInCookies);
				if (config) {
					await saveConfig({ ...config, initializeLogins: false });
					console.log('✓ Updated config.json: initializeLogins set to false');
				}
			}
			downloadFilename = await mypresskitDownloader.downloadAudio(gateUrl);
		} finally {
			await mypresskitDownloader.close();
		}
	} else if (gate.provider === 'fangate') {
		usedBrowser = true;
		const fangateDownloader = new FangateDownloader(gateConfig);
		try {
			await fangateDownloader.initialize();
			if (initializeLogins) {
				await fangateDownloader.prepareLogins(signInCookies);
				if (config) {
					await saveConfig({ ...config, initializeLogins: false });
					console.log('✓ Updated config.json: initializeLogins set to false');
				}
			}
			downloadFilename = await fangateDownloader.downloadAudio(gateUrl);
		} finally {
			await fangateDownloader.close();
		}
	} else if (gate.provider === 'backyardmix') {
		const backyardmixDownloader = new BackyardmixDownloader(gateConfig);
		try {
			await backyardmixDownloader.initialize();
			if (initializeLogins) {
				await backyardmixDownloader.prepareLogins(signInCookies);
				if (config) {
					await saveConfig({ ...config, initializeLogins: false });
					console.log('✓ Updated config.json: initializeLogins set to false');
				}
			}
			downloadFilename = await backyardmixDownloader.downloadAudio(gateUrl);
			usedBrowser = backyardmixDownloader.usedSoundcloudAccount;
		} finally {
			await backyardmixDownloader.close();
		}
	} else {
		// Hypeddit: always try plain HTTP first (email + social skip gates).
		const httpDownloader = new HypedditHttpDownloader(gateConfig);
		downloadFilename = await httpDownloader.tryDownload(gateUrl);

		// HTTP first. Fall back to the browser (headless or headful) when needed.
		if (!downloadFilename) {
			usedBrowser = true;
			const hypedditDownloader = new HypedditDownloader(gateConfig);
			try {
				await hypedditDownloader.initialize();

				if (initializeLogins) {
					await hypedditDownloader.prepareLogins(signInCookies);
					if (config) {
						await saveConfig({ ...config, initializeLogins: false });
						console.log('✓ Updated config.json: initializeLogins set to false');
					}
				}

				downloadFilename = await hypedditDownloader.downloadAudio(gateUrl, {
					matchTitle: track.title,
					onAlbumMatchFailed: selectBandcampTrack,
				});
			} finally {
				await hypedditDownloader.close();
			}
		}
	}

	// The browserless path never touches the SoundCloud account (it only declares
	// the gates as skipped to Hypeddit), so cleanup is only relevant when the
	// browser flow actually ran.
	if (usedBrowser) {
		if (config) {
			if (config.cleanupSoundCloudAccount) {
				await soundcloudClient.cleanup(false);
			}
		} else {
			await soundcloudClient.cleanup();
		}
	}

	if (downloadFilename) {
		downloadFilename = await resolveDownloadedAudio(downloadFilename);
		let outputPath = join('./downloads', downloadFilename);
		if (output.format !== 'original') {
			const artworkUrl = soundcloudClient.getArtworkUrl(track);
			// A missing cover must not lose a finished download.
			const artwork = await soundcloudClient
				.fetchArtwork(artworkUrl)
				.catch((error) => {
					console.warn(
						`Failed to fetch artwork: ${error instanceof Error ? error.message : String(error)}`,
					);
					return null;
				});

			const audioProcessor = new AudioProcessor(
				ffmpegBin,
				ffprobeBin,
				output.bitrateKbps,
			);
			const metadata = output.reviewTags
				? await audioProcessor.promptForMetadata(track, downloadFilename)
				: getDefaultMetadata(track);

			const losslessHandling = config
				? config.deleteLosslessAfterConversion
					? 'always'
					: 'never'
				: 'prompt';

			outputPath = await audioProcessor.processAudio(
				downloadFilename,
				metadata,
				{
					artwork,
					losslessHandling,
					outputFormat: output.format,
					sourceUrl: soundcloudUrl,
				},
			);
		}
		if (output.dir) {
			const saved = await moveIntoLibrary(outputPath, output.dir);
			console.log(`✓ Saved ${join(output.dir, saved)}`);
		}
	}
} catch (error) {
	exitWithError(error);
}
