import { expect, test } from 'bun:test';
import { launchAppBrowser } from '../src/browserLaunch';

const script = await Bun.file(
	new URL('./sc-gate-dl.user.js', import.meta.url),
).text();

const card = (slug: string) => `
	<div class="sound" id="${slug}">
		<a class="soundTitle__title" href="/artist/${slug}">${slug}</a>
		<div class="soundActions"><div><div class="purchaseLink__container">
			<a class="soundActions__purchaseLink" href="https://hypeddit.com/${slug}">Buy</a>
		</div></div></div>
	</div>`;

test('the panel keeps its track until that is done, and Escape elsewhere leaves it alone', async () => {
	const loaded: (string | null)[] = [];
	const server = Bun.serve({
		port: 0,
		fetch(request) {
			const { searchParams } = new URL(request.url);
			if (searchParams.has('embedded')) loaded.push(searchParams.get('url'));
			return new Response('Web UI', {
				headers: { 'Content-Type': 'text/html' },
			});
		},
	});
	const base = `http://localhost:${server.port}`;
	const browser = await launchAppBrowser({
		headless: true,
		humanize: false,
		args: ['--disable-features=LocalNetworkAccessChecks'],
	});
	try {
		const page = await browser.newPage();
		await page.setRequestInterception(true);
		page.on('request', (request) => {
			if (request.url().startsWith('https://soundcloud.com/')) {
				void request.respond({
					contentType: 'text/html',
					body: `<body><textarea></textarea>${['one', 'two', 'three'].map(card).join('')}</body>`,
				});
			} else void request.continue();
		});
		await page.goto('https://soundcloud.com/feed');
		await page.evaluate((base) => {
			Object.assign(window, {
				posted: [],
				GM_getValue: (key: string, fallback: unknown) =>
					key === 'sc-gate-dl-webui-base' ? base : fallback,
				GM_setValue: () => {},
				GM_registerMenuCommand: () => {},
				GM_unregisterMenuCommand: () => {},
				GM_xmlhttpRequest: (details: {
					method: string;
					url: string;
					onload?: (response: { status: number }) => void;
				}) => {
					if (details.method === 'POST') {
						(window as unknown as { posted: string[] }).posted.push(
							details.url,
						);
					}
					details.onload?.({ status: 200 });
				},
			});
		}, base);
		await page.evaluate(script);

		const click = (slug: string) =>
			page.$eval(`#${slug} [data-sc-gate-dl-btn]`, (button) =>
				(button as HTMLElement).click(),
			);
		const queued = (tracks: number) =>
			page.waitForFunction(
				(title) =>
					document.querySelector('.sc-gate-dl-queue-title')?.textContent ===
					title,
				{ polling: 20, timeout: 2_000 },
				`Queue (${tracks})`,
			);
		/** A message as the embedded Web UI posts it. */
		const send = (type: string) =>
			page.evaluate(
				(type, origin) => {
					window.dispatchEvent(
						new MessageEvent('message', {
							data: { source: 'sc-gate-dl', type, jobId: '1' },
							origin,
							source: document.querySelector('iframe')?.contentWindow,
						}),
					);
				},
				type,
				base,
			);
		const posted = () =>
			page.evaluate(() => (window as unknown as { posted: string[] }).posted);
		const panelHidden = () =>
			page.$eval('#sc-gate-dl-panel', (panel) => (panel as HTMLElement).hidden);

		const one = 'https://soundcloud.com/artist/one';
		await click('one');
		await page.waitForFrame((frame) => frame.url().startsWith(base));
		await click('two');
		await queued(1);
		await send('job');
		await send('ready');
		await click('three');
		await queued(2);
		expect(loaded).toEqual([one]);

		await send('failed');
		await Promise.all([
			page.waitForResponse((response) => response.url().startsWith(base)),
			click('one'),
		]);
		expect(loaded).toEqual([one, one]);
		await send('job');
		await page.focus('textarea');
		await page.keyboard.press('Escape');
		expect(await panelHidden()).toBe(false);
		await page.focus('#sc-gate-dl-panel .sc-gate-dl-server');
		await page.keyboard.press('Enter');
		await page.keyboard.press('Escape');
		expect(await panelHidden()).toBe(false);
		expect(await posted()).toEqual([]);

		await page.focus('#sc-gate-dl-panel .sc-gate-dl-close');
		await page.keyboard.press('Escape');
		expect(await panelHidden()).toBe(true);
		expect(await posted()).toEqual([`${base}/api/job/1/cancel`]);
	} finally {
		await browser.close();
		await server.stop(true);
	}
}, 30_000);
