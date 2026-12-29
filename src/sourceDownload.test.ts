import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { DirectDownloader } from './directDownload';
import { DroploudDownloader } from './droploud';
import { HypedditDownloader } from './hypeddit';
import { HypedditHttpDownloader } from './hypedditHttp';
import { downloadSource, type SourceDownloadOptions } from './sourceDownload';
import type { GateConfig } from './types';

const hypeddit = {
	provider: 'hypeddit',
	url: 'https://hypeddit.com/track/abc',
} as const;
const config: GateConfig = { comment: 'Nice', browserMode: 'headless' };

afterEach(() => mock.restore());

/** Replaces a gate's browser with one that notes what happens to it. */
function fakeBrowser(
	{ prototype }: { prototype: HypedditDownloader | DroploudDownloader },
	events: string[],
	download: () => Promise<string | null> = async () => 'track.wav',
) {
	spyOn(prototype, 'initialize').mockImplementation(async () => {
		events.push('open');
	});
	spyOn(prototype, 'downloadAudio').mockImplementation(async () => {
		events.push('gate');
		return download();
	});
	spyOn(prototype, 'close').mockImplementation(async () => {
		events.push('close');
	});
}

const options = (
	events: string[],
	extra: Partial<SourceDownloadOptions> = {},
): SourceDownloadOptions => ({
	details: config,
	browserConfig: async () => {
		events.push('config');
		return config;
	},
	onBrowserReady: () => {
		events.push('ready');
	},
	...extra,
});

describe('downloadSource', () => {
	test('opens the browser for Hypeddit only when plain HTTP is not enough', async () => {
		const events: string[] = [];
		fakeBrowser(HypedditDownloader, events);
		const http = spyOn(HypedditHttpDownloader.prototype, 'tryDownload');

		http.mockResolvedValueOnce('fast.mp3');
		expect(await downloadSource(hypeddit, options(events))).toBe('fast.mp3');
		expect(events).toEqual([]);

		http.mockResolvedValueOnce(null);
		expect(await downloadSource(hypeddit, options(events))).toBe('track.wav');
		expect(events).toEqual(['config', 'open', 'ready', 'gate', 'close']);
	});

	test('reports a direct download as browserless', async () => {
		spyOn(DirectDownloader.prototype, 'downloadAudio').mockImplementation(
			async function (this: DirectDownloader) {
				// biome-ignore lint/complexity/useLiteralKeys: the callback the gates set is private.
				this['progressCallback']?.('downloading', 'Downloading...', 10);
				return 'track.wav';
			},
		);
		const seen: unknown[] = [];
		await downloadSource(
			{ provider: 'direct', url: 'https://cdn.test/track.wav' },
			options([], {
				onProgress: (_stage, _message, percent, extra) =>
					seen.push([percent, extra]),
			}),
		);
		expect(seen).toEqual([[10, { browserless: true }]]);
	});

	test('closes the browser when the gate fails or the user cancels', async () => {
		const droploud = {
			provider: 'droploud',
			url: 'https://droploud.com/track/1',
		} as const;
		const failed: string[] = [];
		fakeBrowser(DroploudDownloader, failed, async () => {
			throw new Error('Gate changed');
		});
		await expect(downloadSource(droploud, options(failed))).rejects.toThrow(
			'Gate changed',
		);
		expect(failed.at(-1)).toBe('close');

		mock.restore();
		const cancelled: string[] = [];
		fakeBrowser(DroploudDownloader, cancelled);
		const cancel = options(cancelled, {
			throwIfCancelled: () => {
				throw new Error('Download cancelled');
			},
		});
		await expect(downloadSource(droploud, cancel)).rejects.toThrow(
			'Download cancelled',
		);
		expect(cancelled).toEqual(['config', 'open', 'close']);
	});
});
