import { expect, spyOn, test } from 'bun:test';
import { HypedditHttpDownloader } from './hypedditHttp';
import { inspectHypedditPage } from './hypedditLinks';
import { fakeHypeddit } from './testHypeddit';

test('smartlink classification preserves unknown pages and requires a unique download', () => {
	expect(inspectHypedditPage('<html>Loading...</html>', smartUrl)).toBeNull();
	expect(
		inspectHypedditPage(
			'<button id="downloadProcess">Download</button>',
			smartUrl,
		),
	).toBeNull();
	expect(() => inspectHypedditPage(twoDownloads, smartUrl)).toThrow(
		'Multiple Hypeddit',
	);
});

const smartUrl = 'https://hypeddit.com/woodpop/higherorder';
const gateUrl =
	'https://hypeddit.com/amsterdamdancecapital/woodpopgetdownbonusadc053';
const smartPage = `<section class="hype-smart-link-list-section">
 <a href="${gateUrl}" class="smartlink-click-button" data-type="custom"><span>Bonus</span><span>Download</span></a>
 <a href="https://open.spotify.com/album/example" class="smartlink-click-button" data-type="spotify">Play</a>
</section>`;
const twoDownloads = smartPage.replace(
	'</section>',
	`<a class="smartlink-click-button" href="https://hypeddit.com/another/recording">Download</a></section>`,
);

test('the browser follows a custom Hypeddit download link before waiting for the gate', async () => {
	const visited: string[] = [];
	const downloader = fakeHypeddit({
		goto: async (url: string) => {
			visited.push(url);
		},
		url: () => visited.at(-1),
		content: async () =>
			visited.at(-1) === smartUrl
				? smartPage
				: '<button id="downloadProcess">Download</button>',
		waitForSelector: async (selector: string) => {
			if (selector === '#downloadProcess' && visited.at(-1) === smartUrl)
				throw new Error('Waiting for selector `#downloadProcess` failed');
			return {};
		},
		evaluate: async () => [],
	});
	await downloader.downloadAudio(smartUrl);
	expect(visited).toEqual([smartUrl, gateUrl]);
});

test('HTTP follows custom download links and explicitly rejects stream-only smartlinks', async () => {
	const visited: string[] = [];
	let html = smartPage;
	const fetchMock = Object.assign(
		async (input: RequestInfo | URL) => {
			visited.push(String(input));
			return new Response(
				String(input) === smartUrl
					? html
					: '<button id="downloadProcess">Download</button>',
			);
		},
		{ preconnect: globalThis.fetch.preconnect },
	);
	spyOn(globalThis, 'fetch').mockImplementation(fetchMock);
	const downloader = new HypedditHttpDownloader({
		comment: '',
		browserMode: 'headless',
	});
	await downloader.tryDownload(smartUrl);
	expect(visited).toEqual([smartUrl, gateUrl]);
	html = `<section class="hype-smart-link-list-section"><a class="smartlink-click-button" data-type="spotify" href="https://open.spotify.com/track/example">Play</a></section>`;
	await expect(downloader.tryDownload(smartUrl)).rejects.toThrow(
		'Hypeddit page has no download link',
	);
	html = twoDownloads;
	await expect(downloader.tryDownload(smartUrl)).rejects.toThrow(
		'Multiple Hypeddit',
	);
});
