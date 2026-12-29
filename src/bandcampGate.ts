import { type Page, TimeoutError } from 'puppeteer-core';
import { DirectDownloader } from './directDownload';
import type { ProgressCallback } from './types';
import { isBandcampAlbumUrl, isBandcampUrl } from './utils';
import {
	pickAlbumTrack,
	YtDlpDownloader,
	type YtDlpDownloadOptions,
} from './ytdlp';

export type BandcampGateOptions = YtDlpDownloadOptions;

type BandcampData = {
	current?: { minimum_price?: number };
	trackinfo?: { title: string; title_link: string }[];
	/** Set when Bandcamp offers the free download without its email form. */
	freeDownloadPage?: string | null;
};

/** Handle the store page offered after a completed gate, rather than fetching it as audio. */
export class BandcampGateDownloader {
	private readonly direct = new DirectDownloader();
	private readonly stream = new YtDlpDownloader('Bandcamp');
	private closed = false;

	/**
	 * `interactive` means someone can fill in Bandcamp's email form in the
	 * browser. Without that, or if nobody does, such tracks fall back to the
	 * stream.
	 */
	constructor(
		private readonly page: Page,
		private readonly progress?: ProgressCallback,
		private readonly interactive = true,
	) {
		if (!progress) return;
		this.direct.setProgressCallback(progress);
		this.stream.setProgressCallback(progress);
	}

	async close(): Promise<void> {
		this.closed = true;
		await Promise.all([this.direct.close(), this.stream.close()]);
	}

	async downloadAudio(
		url: string,
		options: BandcampGateOptions = {},
	): Promise<string> {
		if (this.closed) throw new Error('Download cancelled');
		if (!isBandcampUrl(url))
			throw new Error('Unsupported Bandcamp destination.');
		await this.page.goto(url, { waitUntil: 'domcontentloaded' });
		let data = await this.readData();
		if (isBandcampAlbumUrl(url)) {
			const albumUrl = url;
			const tracks = (data.trackinfo ?? [])
				.map(({ title, title_link }) => ({
					title,
					url: new URL(title_link, albumUrl).toString(),
				}))
				.filter((track) => isBandcampUrl(track.url));
			url = await pickAlbumTrack(tracks, options);
			if (this.closed) throw new Error('Download cancelled');
			await this.page.goto(url, { waitUntil: 'domcontentloaded' });
			data = await this.readData();
		}
		if (typeof data.current?.minimum_price !== 'number')
			throw new Error(
				'Bandcamp download availability could not be determined.',
			);
		if (data.current.minimum_price > 0) {
			console.log(
				'Bandcamp sells the original of this track; downloading the stream instead.',
			);
			return this.stream.downloadAudio(url);
		}

		if (data.freeDownloadPage) {
			await this.page.goto(data.freeDownloadPage, {
				waitUntil: 'domcontentloaded',
			});
		} else if (!this.interactive) {
			console.log(
				'Bandcamp needs its email form for the original and nobody can fill it in; downloading the stream instead.',
			);
			return this.stream.downloadAudio(url);
		} else {
			const buy = await this.page.evaluate(() => {
				const button = Array.from(
					document.querySelectorAll<HTMLButtonElement>('.buyItem button'),
				).find(
					(button) =>
						button.checkVisibility() &&
						/^buy digital track$/i.test(button.textContent?.trim() ?? ''),
				);
				button?.click();
				return !!button;
			});
			if (!buy)
				throw new Error('Bandcamp free track download button was not found.');
			await this.page.waitForSelector('#userPrice', { visible: true });
			await this.page.evaluate(() => {
				const price = document.querySelector<HTMLInputElement>('#userPrice');
				if (!price?.checkVisibility())
					throw new Error('Bandcamp price input missing.');
				price.value = '0';
				price.dispatchEvent(new Event('input', { bubbles: true }));
				price.dispatchEvent(new Event('change', { bubbles: true }));
			});
			await this.page.waitForSelector('.download-panel-free-download-link', {
				visible: true,
			});
			await this.page.click('.download-panel-free-download-link');

			await this.page.bringToFront();
			this.progress?.(
				'handling_gates',
				'Complete Bandcamp’s free download form in the remote browser, then continue to the download page. MP3 320 will be selected.',
				80,
				{
					currentGate: 'bandcamp',
					browserActive: true,
					requiresAttention: true,
				},
			);
			try {
				await this.page.waitForFunction(
					() => location.pathname.startsWith('/download'),
					{ timeout: 180_000 },
				);
			} catch (error) {
				if (!(error instanceof TimeoutError)) throw error;
				if (this.closed) throw new Error('Download cancelled');
				console.log(
					"Nobody filled in Bandcamp's email form; downloading the stream instead.",
				);
				return this.stream.downloadAudio(url);
			}
		}
		if (this.closed) throw new Error('Download cancelled');
		this.progress?.('handling_gates', 'Selecting Bandcamp MP3 320...', 82, {
			currentGate: 'bandcamp',
			browserActive: true,
			requiresAttention: false,
		});
		await this.page.waitForFunction(() => {
			for (const select of document.querySelectorAll('select')) {
				if (!select.checkVisibility()) continue;
				const mp3 = Array.from(select.options).find(
					(option) =>
						option.value === 'mp3-320' || /mp3\s*320/i.test(option.text),
				);
				if (!mp3) continue;
				if (select.value !== mp3.value) {
					select.value = mp3.value;
					select.dispatchEvent(new Event('change', { bubbles: true }));
				}
				return true;
			}
			return false;
		});
		const ready = await this.page.waitForFunction(
			() => {
				for (const anchor of document.querySelectorAll<HTMLAnchorElement>(
					'a[href]',
				)) {
					if (
						!anchor.checkVisibility() ||
						!/^download$/i.test(anchor.textContent?.trim() ?? '')
					)
						continue;
					const link = new URL(anchor.href);
					if (
						link.protocol === 'https:' &&
						/(?:^|\.)bcbits\.com$/.test(link.hostname) &&
						(/\/mp3-320(?:\/|$)/.test(link.pathname) ||
							link.searchParams.get('enc') === 'mp3-320')
					)
						return link.toString();
				}
				return false;
			},
			{ timeout: 60_000 },
		);
		const fileUrl = await ready.jsonValue();
		if (typeof fileUrl !== 'string')
			throw new Error('Bandcamp MP3 download link missing.');
		return this.direct.downloadAudio(fileUrl);
	}

	private async readData(): Promise<BandcampData> {
		await this.page.waitForFunction(() =>
			Boolean((window as Window & { TralbumData?: unknown }).TralbumData),
		);
		return this.page.evaluate(() => {
			const data = (window as Window & { TralbumData?: BandcampData })
				.TralbumData;
			return {
				current: { minimum_price: data?.current?.minimum_price },
				freeDownloadPage: data?.freeDownloadPage ?? null,
				trackinfo: data?.trackinfo?.map(({ title, title_link }) => ({
					title,
					title_link,
				})),
			};
		});
	}
}
