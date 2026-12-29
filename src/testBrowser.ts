import { afterAll, beforeAll } from 'bun:test';
import type { Browser, Page } from 'puppeteer-core';
import { launchAppBrowser } from './browserLaunch';

/** Opens a browser for the tests of the file or `describe` that calls this. */
export function useTestBrowser(): () => Browser {
	let browser: Browser;
	beforeAll(async () => {
		browser = await launchAppBrowser({ headless: true, humanize: false });
	}, 30_000);
	afterAll(async () => {
		await browser?.close();
	});
	return () => browser;
}

/** Answers every request of `page` with `html`, so nothing leaves the machine. */
export async function servePage(page: Page, html: string): Promise<void> {
	await page.setRequestInterception(true);
	page.on('request', (request) => {
		// The page can be gone, or no longer intercept, by the time it answers.
		void request
			.respond({ status: 200, contentType: 'text/html', body: html })
			.catch(() => {});
	});
}
