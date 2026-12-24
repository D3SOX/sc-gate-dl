import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Browser } from 'puppeteer';
import { launchAppBrowser } from './browserLaunch';
import {
	clickSoundcloudAllow,
	findSoundcloudAuthorizePage,
	isSoundcloudPageBlocked,
} from './soundcloudLogin';

let browser: Browser;
beforeAll(async () => {
	browser = await launchAppBrowser({ headless: true, humanize: false });
}, 30_000);
afterAll(async () => {
	await browser?.close();
});

// Local replay of a sign-in page whose form frame shows DataDome's hard block,
// as seen on soundcloud.com/signin. Every request is answered locally.
test('sees a DataDome block shown in a frame inside the sign-in form', async () => {
	const context = await browser.createBrowserContext();
	const page = await context.newPage();
	await page.setRequestInterception(true);
	page.on('request', (request) => {
		const url = new URL(request.url());
		const body =
			url.hostname === 'soundcloud.com'
				? '<h1>Sign in or create an account</h1><iframe src="https://secure.soundcloud.com/web-auth"></iframe>'
				: url.hostname === 'secure.soundcloud.com'
					? `<iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=a&cid=b&t=${url.searchParams.get('t') ?? 'bv'}"></iframe>`
					: '<p>You have been blocked.</p>';
		void request.respond({ status: 200, contentType: 'text/html', body });
	});
	try {
		await page.goto('https://soundcloud.com/signin', { waitUntil: 'load' });
		await page.waitForFrame((frame) =>
			frame.url().startsWith('https://geo.captcha-delivery.com/'),
		);
		expect(await isSoundcloudPageBlocked(page)).toBe(true);
	} finally {
		await context.close();
	}
}, 30_000);

describe("SoundCloud's authorize page", () => {
	const allowed = '<h1>Allowed</h1>';
	/** Opens SoundCloud's authorize page showing [body], next to the gate's tab. */
	async function openAuthorize(body: string) {
		const context = await browser.createBrowserContext();
		const gate = await context.newPage();
		const page = await context.newPage();
		await page.setRequestInterception(true);
		page.on('request', (request) => {
			const { hostname, pathname } = new URL(request.url());
			void request.respond({
				status: 200,
				contentType: 'text/html',
				body:
					hostname === 'secure.soundcloud.com' && pathname === '/authorize'
						? body
						: allowed,
			});
		});
		await page.goto('https://secure.soundcloud.com/authorize?client_id=x');
		return { context, gate, page };
	}

	test.each([
		'<form action="/allowed"><button id="submit_approval">Zulassen</button></form>',
		'<form action="/allowed"><button>Cancel</button><button> Allow </button></form>',
	])('grants access through %s', async (body) => {
		const { context, gate, page } = await openAuthorize(body);
		try {
			expect(await findSoundcloudAuthorizePage(browser)).toBe(page);
			expect(await clickSoundcloudAllow(gate)).toBeFalse();
			expect(await clickSoundcloudAllow(page)).toBeTrue();
			await page.waitForFunction(() => document.body.innerText === 'Allowed');
			expect(await clickSoundcloudAllow(page)).toBeFalse();
			expect(await findSoundcloudAuthorizePage(browser)).toBeNull();
		} finally {
			await context.close();
		}
	});

	test('finds the page but clicks nothing while it asks for a login', async () => {
		const { context, page } = await openAuthorize(
			'<h1>Sign in or create an account</h1><form action="/allowed"><input><button>Continue</button></form>',
		);
		try {
			expect(await findSoundcloudAuthorizePage(browser)).toBe(page);
			expect(await clickSoundcloudAllow(page)).toBeFalse();
			expect(page.url()).toContain('/authorize');
			// Nor on SoundCloud's other pages, whose cookie banner has an Accept.
			await page.goto('https://soundcloud.com/cookies');
			await page.setContent('<button>Accept</button>');
			expect(await clickSoundcloudAllow(page)).toBeFalse();
		} finally {
			await context.close();
		}
	});
});
