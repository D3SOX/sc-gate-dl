import { expect, spyOn, test } from 'bun:test';
import { type Page, TimeoutError } from 'puppeteer-core';
import { BandcampGateDownloader } from './bandcampGate';
import { DirectDownloader } from './directDownload';
import { PumpyoursoundDownloader } from './pumpyoursound';
import { YtDlpDownloader } from './ytdlp';

const albumUrl = 'https://linapary.bandcamp.com/album/latina';
const tracks = [
	{ title: 'LATINA (perreo)', title_link: '/track/latina-perreo' },
	{ title: 'LATINA (guaracha)', title_link: '/track/latina-guaracha' },
];

test('a paid Bandcamp track uses the stream of the album track with the title', async () => {
	const visited: string[] = [];
	const page = {
		goto: async (url: string) => {
			visited.push(url);
		},
		waitForFunction: async () => {},
		evaluate: async () => ({
			current: { minimum_price: 1.5 },
			trackinfo: tracks,
		}),
	};
	const stream = spyOn(
		YtDlpDownloader.prototype,
		'downloadAudio',
	).mockResolvedValue('latina.mp3');
	const direct = spyOn(DirectDownloader.prototype, 'downloadAudio');
	const downloader = new BandcampGateDownloader(page as unknown as Page);
	expect(
		await downloader.downloadAudio(albumUrl, {
			matchTitle: 'Linapary, Don Amor - LATINA (Guaracha) - FREE DONWLOAD',
		}),
	).toBe('latina.mp3');
	const url = 'https://linapary.bandcamp.com/track/latina-guaracha';
	expect(visited).toEqual([albumUrl, url]);
	expect(stream).toHaveBeenCalledWith(url);
	expect(direct).not.toHaveBeenCalled();

	// A batch has nobody to ask.
	await expect(
		downloader.downloadAudio(albumUrl, { matchTitle: 'LATINA' }),
	).rejects.toThrow(
		'No track of the Bandcamp album is clearly “LATINA”: LATINA (perreo), LATINA (guaracha)',
	);
});

test('a free Bandcamp track without a person uses the stream', async () => {
	const page = {
		goto: async () => {},
		waitForFunction: async () => {},
		evaluate: async () => ({
			current: { minimum_price: 0 },
			freeDownloadPage: null,
		}),
	};
	const stream = spyOn(
		YtDlpDownloader.prototype,
		'downloadAudio',
	).mockResolvedValue('latina.mp3');
	const downloader = new BandcampGateDownloader(
		page as unknown as Page,
		undefined,
		false,
	);
	const url = 'https://linapary.bandcamp.com/track/latina-guaracha';
	try {
		expect(await downloader.downloadAudio(url)).toBe('latina.mp3');
	} finally {
		stream.mockRestore();
	}
});

test('an email form nobody fills in falls back to the stream', async () => {
	let reads = 0;
	const page = {
		goto: async () => {},
		evaluate: async () =>
			reads++ % 3 === 0 ? { current: { minimum_price: 0 } } : true,
		waitForSelector: async () => {},
		click: async () => {},
		bringToFront: async () => {},
		waitForFunction: async (fn: () => unknown) => {
			if (fn.toString().includes('location.pathname'))
				throw new TimeoutError('Waiting failed: 180000ms exceeded');
		},
	};
	const stream = spyOn(
		YtDlpDownloader.prototype,
		'downloadAudio',
	).mockResolvedValue('latina.mp3');
	const downloader = new BandcampGateDownloader(page as unknown as Page);
	const url = 'https://linapary.bandcamp.com/track/latina-guaracha';
	try {
		expect(await downloader.downloadAudio(url)).toBe('latina.mp3');
	} finally {
		stream.mockRestore();
	}
});

test('a free Bandcamp track with a free download page skips the email form', async () => {
	const visited: string[] = [];
	const freeDownloadPage =
		'https://bandcamp.com/download?id=704319385&type=track';
	const fileUrl = 'https://p4.bcbits.com/download/track/x/mp3-320/704319385';
	let call = 0;
	const page = {
		goto: async (url: string) => {
			visited.push(url);
		},
		waitForFunction: async () => ({ jsonValue: async () => fileUrl }),
		evaluate: async () => {
			call++;
			if (call === 1)
				return { current: { minimum_price: 0 }, freeDownloadPage };
			throw new Error('the email form must not be used');
		},
		bringToFront: async () => {},
	};
	const direct = spyOn(
		DirectDownloader.prototype,
		'downloadAudio',
	).mockResolvedValue('beat.mp3');
	const downloader = new BandcampGateDownloader(
		page as unknown as Page,
		undefined,
		false,
	);
	const url = 'https://alanjperezmexa.bandcamp.com/track/beat-20000';
	try {
		expect(await downloader.downloadAudio(url)).toBe('beat.mp3');
		expect(visited).toEqual([url, freeDownloadPage]);
		expect(direct).toHaveBeenCalledWith(fileUrl);
	} finally {
		direct.mockRestore();
	}
});

test('PumpYourSound routes a Bandcamp destination instead of fetching its HTML as audio', async () => {
	const downloader = new PumpyoursoundDownloader({
		comment: '',
		browserMode: 'headless',
	});
	const page = {
		setViewport: async () => {},
		goto: async () => {},
		waitForFunction: async () => {},
		createCDPSession: async () => ({ send: async () => {} }),
		close: async () => {},
	};
	Object.assign(downloader, {
		browser: { newPage: async () => page },
		browserLaunch: { close: async () => {} },
		dismissOverlays: async () => {},
		completeGateSteps: async () => {},
		submitAndReadDownloadLink: async () => albumUrl,
	});
	const bandcamp = spyOn(
		BandcampGateDownloader.prototype,
		'downloadAudio',
	).mockResolvedValue('latina.mp3');
	const direct = spyOn(DirectDownloader.prototype, 'downloadAudio');
	try {
		expect(
			await downloader.downloadAudio(
				'https://pumpyoursound.com/f/pys/latina-ep/200904',
				{ matchTitle: 'LATINA (Guaracha)' },
			),
		).toBe('latina.mp3');
		expect(bandcamp).toHaveBeenCalledWith(albumUrl, {
			matchTitle: 'LATINA (Guaracha)',
		});
		expect(direct).not.toHaveBeenCalled();
	} finally {
		bandcamp.mockRestore();
		direct.mockRestore();
		await downloader.close();
	}
});

for (const validChoice of [true, false]) {
	test(`ambiguous gate albums ${validChoice ? 'use the normal track chooser' : 'reject choices outside the offered album'}`, async () => {
		const visited: string[] = [];
		const page = {
			goto: async (url: string) => {
				visited.push(url);
			},
			waitForFunction: async () => {},
			evaluate: async () => ({
				current: { minimum_price: 1.5 },
				trackinfo: tracks,
			}),
		};
		const stream = spyOn(
			YtDlpDownloader.prototype,
			'downloadAudio',
		).mockResolvedValue('chosen.mp3');
		const downloader = new BandcampGateDownloader(page as unknown as Page);
		const chosen = 'https://linapary.bandcamp.com/track/latina-guaracha';
		let prompts = 0;
		try {
			const download = downloader.downloadAudio(albumUrl, {
				matchTitle: 'LATINA',
				onAlbumMatchFailed: async (error) => {
					prompts++;
					expect(error.tracks.map((track) => track.url)).toContain(chosen);
					return validChoice
						? chosen
						: 'https://unrelated.bandcamp.com/track/other';
				},
			});
			if (validChoice) {
				expect(await download).toBe('chosen.mp3');
				expect(visited).toEqual([albumUrl, chosen]);
				expect(stream).toHaveBeenCalledWith(chosen);
			} else {
				await expect(download).rejects.toThrow(
					'Choose a track from the offered Bandcamp album',
				);
				expect(visited).toEqual([albumUrl]);
				expect(stream).not.toHaveBeenCalled();
			}
			expect(prompts).toBe(1);
		} finally {
			stream.mockRestore();
			await downloader.close();
		}
	});
}
