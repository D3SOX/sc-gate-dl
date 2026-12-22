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

const config: GateConfig = {
	comment: '',
	browserMode: 'headless',
};

type ClosableDownloader = {
	close(): Promise<void>;
};

async function expectPendingWaitCancelled(
	downloader: ClosableDownloader,
): Promise<void> {
	let rejectPending = (_error: Error) => {};
	const pending = new Promise<void>((_resolve, reject) => {
		rejectPending = reject;
	});
	const settled = pending.catch((error: unknown) => error);
	const events: string[] = [];

	Object.assign(downloader, {
		cancelPendingDownloadWait: () => {
			events.push('cancel');
			rejectPending(new Error('Download was canceled'));
		},
		browserLaunch: {
			close: async () => {
				events.push('close');
			},
		},
	});

	await downloader.close();

	expect(events).toEqual(['cancel', 'close']);
	expect(await settled).toEqual(new Error('Download was canceled'));
}

describe('browser gate cancellation', () => {
	for (const [name, create] of [
		['Droploud', () => new DroploudDownloader(config)],
		['GateRush', () => new GaterushDownloader(config)],
		['DownloadGater', () => new DownloadgaterDownloader(config)],
		['StillHype', () => new StillhypeDownloader(config)],
		['Hypeddit', () => new HypedditDownloader(config)],
	] satisfies Array<[string, () => ClosableDownloader]>) {
		test(`${name} rejects a pending download wait before closing`, async () => {
			await expectPendingWaitCancelled(create());
		});
	}

	test('MyPressKit aborts its direct file transfer before closing', async () => {
		const downloader = new MypresskitDownloader(config);
		const downloadAbortController = new AbortController();
		const events: string[] = [];
		downloadAbortController.signal.addEventListener('abort', () => {
			events.push('abort');
		});
		Object.assign(downloader, {
			downloadAbortController,
			browserLaunch: {
				close: async () => {
					events.push('close');
				},
			},
		});

		await downloader.close();

		expect(events).toEqual(['abort', 'close']);
	});

	test('PumpYourSound closes its direct downloader before the browser', async () => {
		const downloader = new PumpyoursoundDownloader(config);
		const events: string[] = [];
		Object.assign(downloader, {
			directDownloader: {
				close: async () => {
					events.push('direct');
				},
			},
			browserLaunch: {
				close: async () => {
					events.push('close');
				},
			},
		});

		await downloader.close();

		expect(events).toEqual(['direct', 'close']);
	});

	test('Fangate aborts its API calls and file download before closing', async () => {
		const downloader = new FangateDownloader(config);
		const abortController = new AbortController();
		const events: string[] = [];
		abortController.signal.addEventListener('abort', () => {
			events.push('abort');
		});
		Object.assign(downloader, {
			abortController,
			fileDownloader: {
				close: async () => {
					events.push('file');
				},
			},
			browserLaunch: {
				close: async () => {
					events.push('close');
				},
			},
		});

		await downloader.close();

		expect(events).toEqual(['abort', 'file', 'close']);
	});

	test('Backyard Mix aborts its API calls and file download before closing', async () => {
		const downloader = new BackyardmixDownloader(config);
		const abortController = new AbortController();
		const events: string[] = [];
		abortController.signal.addEventListener('abort', () => {
			events.push('abort');
		});
		Object.assign(downloader, {
			abortController,
			fileDownloader: {
				close: async () => {
					events.push('file');
				},
			},
			browserLaunch: {
				close: async () => {
					events.push('close');
				},
			},
		});

		await downloader.close();

		expect(events).toEqual(['abort', 'file', 'close']);
	});

	test('Artistfy aborts its API calls and file download before closing', async () => {
		const downloader = new ArtistfyDownloader(config);
		const abortController = new AbortController();
		const events: string[] = [];
		abortController.signal.addEventListener('abort', () => {
			events.push('abort');
		});
		Object.assign(downloader, {
			abortController,
			fileDownloader: {
				close: async () => {
					events.push('file');
				},
			},
			browserLaunch: {
				close: async () => {
					events.push('close');
				},
			},
		});

		await downloader.close();

		expect(events).toEqual(['abort', 'file', 'close']);
	});
});
