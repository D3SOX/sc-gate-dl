import type { CookieData } from 'puppeteer';
import { ArtistfyDownloader } from './artistfy';
import { BackyardmixDownloader } from './backyardmix';
import type { BandcampGateOptions } from './bandcampGate';
import { DirectDownloader } from './directDownload';
import { DownloadgaterDownloader } from './downloadgater';
import { DroploudDownloader } from './droploud';
import { FangateDownloader } from './fangate';
import {
	GATE_LABELS,
	type GateProvider,
	isUnlockGate,
	PROVIDER_LABELS,
	type UnlockGate,
} from './gateProviders';
import { GaterushDownloader } from './gaterush';
import { HypedditDownloader } from './hypeddit';
import { HypedditHttpDownloader } from './hypedditHttp';
import { MypresskitDownloader } from './mypresskit';
import { PumpyoursoundDownloader } from './pumpyoursound';
import { StillhypeDownloader } from './stillhype';
import type { GateConfig, ProgressCallback } from './types';
import { type BandcampAlbumMatchError, YtDlpDownloader } from './ytdlp';

/** What every gate's browser downloader offers. */
export interface GateDownloader {
	setProgressCallback(callback: ProgressCallback): void;
	initialize(): Promise<unknown>;
	prepareLogins(signInCookies?: CookieData[]): Promise<unknown>;
	downloadAudio(
		url: string,
		options?: BandcampGateOptions,
	): Promise<string | null>;
	close(): Promise<void>;
	/** Set by gates that only sometimes use the SoundCloud account. */
	usedSoundcloudAccount?: boolean;
}

const GATE_DOWNLOADERS: Record<
	UnlockGate,
	new (
		config: GateConfig,
	) => GateDownloader
> = {
	hypeddit: HypedditDownloader,
	droploud: DroploudDownloader,
	gaterush: GaterushDownloader,
	downloadgater: DownloadgaterDownloader,
	stillhype: StillhypeDownloader,
	pumpyoursound: PumpyoursoundDownloader,
	mypresskit: MypresskitDownloader,
	fangate: FangateDownloader,
	backyardmix: BackyardmixDownloader,
	artistfy: ArtistfyDownloader,
};

export interface SourceDownloadOptions {
	/** What gates ask for. */
	details: Pick<GateConfig, 'name' | 'email' | 'comment'>;
	/** Called once a gate needs the browser. */
	browserConfig: () => Promise<GateConfig>;
	/** Runs in the started browser, before the gate. */
	onBrowserReady?: (downloader: GateDownloader) => Promise<void> | void;
	/** Picks the track on a Bandcamp album: by this title, or by asking. */
	matchTitle?: string;
	onAlbumMatchFailed?: (
		error: BandcampAlbumMatchError,
		browserless: boolean,
	) => Promise<string>;
	onProgress?: ProgressCallback;
	/** Gets every downloader before it starts, so a cancel can close it. */
	onDownloader?: (downloader: { close(): Promise<void> }) => void;
	throwIfCancelled?: () => void;
}

/**
 * Downloads a resolved source into `./downloads` and returns the file's name:
 * the one way for the server, the CLI and the live tests. Null when a gate
 * finished without a file.
 */
export async function downloadSource(
	{ provider, url }: { provider: GateProvider; url: string },
	options: SourceDownloadOptions,
): Promise<string | null> {
	const { onProgress, onAlbumMatchFailed } = options;
	const label = PROVIDER_LABELS[provider];
	const bandcampOptions = (browserless: boolean): BandcampGateOptions => ({
		matchTitle: options.matchTitle,
		onAlbumMatchFailed:
			onAlbumMatchFailed && ((error) => onAlbumMatchFailed(error, browserless)),
	});
	const run = async <T extends { close(): Promise<void> }>(
		downloader: T,
		download: (downloader: T) => Promise<string | null>,
	) => {
		options.onDownloader?.(downloader);
		try {
			const filename = await download(downloader);
			options.throwIfCancelled?.();
			return filename;
		} finally {
			await downloader.close();
		}
	};

	if (provider === 'direct') {
		onProgress?.('downloading', 'Downloading direct file...', 0, {
			browserless: true,
		});
		return run(new DirectDownloader(), (downloader) => {
			if (onProgress) downloader.setProgressCallback(onProgress);
			return downloader.downloadAudio(url);
		});
	}

	if (!isUnlockGate(provider)) {
		if (provider === 'bandcamp') {
			onProgress?.('handling_gates', 'Resolving Bandcamp track...', 0, {
				browserless: true,
			});
		} else {
			onProgress?.(
				'downloading',
				'Downloading from SoundCloud via yt-dlp...',
				0,
				{ browserless: true },
			);
		}
		return run(new YtDlpDownloader(label), (downloader) => {
			if (onProgress) downloader.setProgressCallback(onProgress);
			return downloader.downloadAudio(url, bandcampOptions(true));
		});
	}

	if (provider === 'hypeddit') {
		// Plain HTTP is enough for most Hypeddit gates; the others, such as ones
		// that check Spotify, continue in the browser.
		onProgress?.(
			'handling_gates',
			'Trying browserless Hypeddit download...',
			15,
		);
		const filename = await run(
			new HypedditHttpDownloader(
				{ ...options.details, browserMode: 'headless' },
				onProgress,
			),
			(downloader) => downloader.tryDownload(url),
		);
		if (filename) return filename;
	}

	onProgress?.(
		'initializing_browser',
		`Launching browser for ${GATE_LABELS[provider]}...`,
		10,
	);
	const config = await options.browserConfig();
	return run(new GATE_DOWNLOADERS[provider](config), async (downloader) => {
		if (onProgress) downloader.setProgressCallback(onProgress);
		await downloader.initialize();
		options.throwIfCancelled?.();
		await options.onBrowserReady?.(downloader);
		onProgress?.('handling_gates', `Processing ${label} gates...`, 25, {
			browserActive: config.browserMode === 'headed',
		});
		return downloader.downloadAudio(url, bandcampOptions(false));
	});
}
