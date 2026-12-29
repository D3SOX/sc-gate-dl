import { describe, expect, test } from 'bun:test';
import { ArtistfyDownloader } from './artistfy';
import { BackyardmixDownloader } from './backyardmix';
import { DownloadgaterDownloader } from './downloadgater';
import { DroploudDownloader } from './droploud';
import { FangateDownloader } from './fangate';
import { GaterushDownloader } from './gaterush';
import { HypedditDownloader } from './hypeddit';
import { MypresskitDownloader } from './mypresskit';
import { PumpyoursoundDownloader } from './pumpyoursound';
import { StillhypeDownloader } from './stillhype';
import type { GateConfig } from './types';

const config: GateConfig = { comment: '', browserMode: 'headless' };

describe('closing a gate', () => {
	for (const Downloader of [
		ArtistfyDownloader,
		BackyardmixDownloader,
		DownloadgaterDownloader,
		DroploudDownloader,
		FangateDownloader,
		GaterushDownloader,
		HypedditDownloader,
		MypresskitDownloader,
		PumpyoursoundDownloader,
		StillhypeDownloader,
	]) {
		test(`${Downloader.name} aborts its waits, then the file download and the browser`, async () => {
			const downloader = new Downloader(config);
			const events: string[] = [];
			const closable = (name: string) => ({
				close: async () => {
					events.push(name);
				},
			});
			// biome-ignore lint/complexity/useLiteralKeys: the signal is protected.
			downloader['signal'].addEventListener('abort', () =>
				events.push('abort'),
			);
			Object.assign(downloader, {
				fileDownloader: closable('file'),
				browserLaunch: closable('browser'),
			});
			await downloader.close();
			expect(events).toEqual(['abort', 'file', 'browser']);
		});
	}

	for (const Downloader of [ArtistfyDownloader, DroploudDownloader]) {
		test(`${Downloader.name} waits until Firefox has closed`, async () => {
			const firefox = Promise.withResolvers<void>();
			const downloader = new Downloader(config);
			Object.assign(downloader, { firefoxRun: firefox.promise });
			let closed = false;
			const closing = downloader.close().then(() => {
				closed = true;
			});
			await Bun.sleep(10);
			expect(closed).toBeFalse();
			firefox.reject(new Error('Download cancelled'));
			await closing;
		});
	}
});

// A closed page answers like one that is not ready yet, so these loops used to
// keep a cancelled job in its queue slot until their own time limit.
describe('cancelling a gate ends its poll loops', () => {
	const page = {
		isClosed: () => false,
		url: () => 'https://gate.test/',
		evaluate: async () => {
			throw new Error('Execution context was destroyed');
		},
		setRequestInterception: async () => {},
		on: () => {},
		off: () => {},
	};
	for (const [Downloader, loop, args] of [
		[GaterushDownloader, 'completeSoundcloudOauth', [page]],
		[
			GaterushDownloader,
			'readRewardLink',
			[{ ...page, evaluate: async () => {} }, 'slug'],
		],
		[StillhypeDownloader, 'completeSoundcloudOauth', []],
		[StillhypeDownloader, 'waitForGateReady', [page]],
		[
			MypresskitDownloader,
			'approveSoundcloudOauth',
			['test', async () => false],
		],
		[PumpyoursoundDownloader, 'waitForStepDone', [page, 0, 'test']],
	] as const) {
		test(`${Downloader.name}.${loop}`, async () => {
			const downloader = new Downloader(config);
			Object.assign(downloader, { browser: { pages: async () => [] } });
			const run = (
				downloader as unknown as Record<
					string,
					(...args: readonly unknown[]) => Promise<unknown>
				>
			)[loop]?.(...args);
			const settled = Promise.race([
				run?.then(
					() => 'finished',
					() => 'stopped',
				),
				Bun.sleep(2_000).then(() => 'still running'),
			]);
			await Bun.sleep(10);
			await downloader.close();
			expect(await settled).toBe('stopped');
		});
	}
});
