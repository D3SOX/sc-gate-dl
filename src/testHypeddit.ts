import { HypedditDownloader } from './hypeddit';
import type { GateConfig } from './types';

/** A downloader on a fake gate page whose only step is the download. */
export function fakeHypeddit(
	page: Record<string, unknown>,
	browserMode: GateConfig['browserMode'] = 'headless',
): HypedditDownloader {
	let url = '';
	const downloader = new HypedditDownloader({ comment: '', browserMode });
	const fake = {
		setViewport: async () => {},
		goto: async (target: string) => {
			url = target;
		},
		url: () => url,
		content: async () => '<button id="downloadProcess">Download</button>',
		waitForSelector: async () => ({}),
		evaluate: async () => ['dw'],
		$: async () => null,
		click: async () => {},
		bringToFront: async () => {},
		close: async () => {},
		...page,
	};
	Object.assign(downloader, {
		browser: { newPage: async () => fake },
		browserLaunch: { close: async () => {} },
		wait: async () => {},
	});
	return downloader;
}
