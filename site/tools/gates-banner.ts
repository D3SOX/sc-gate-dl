/// <reference types="bun" />
/**
 * Renders the README's gates banner (.github/gates.webp) from the site's list
 * of sources and their logos.
 *
 * Usage: bun run banner:gates
 */
import { fileURLToPath } from 'node:url';
import { dev } from 'astro';
import { launchAppBrowser } from '../../src/browserLaunch';

const output = fileURLToPath(
	new URL('../../.github/gates.webp', import.meta.url),
);

// The page is only added here, so it never ends up on the published site.
const server = await dev({
	root: fileURLToPath(new URL('..', import.meta.url)),
	logLevel: 'warn',
	server: { host: '127.0.0.1' },
	integrations: [
		{
			name: 'gates-banner',
			hooks: {
				'astro:config:setup': ({ injectRoute }) =>
					injectRoute({
						pattern: '/gates-banner',
						entrypoint: './tools/gates-banner.astro',
					}),
			},
		},
	],
});

try {
	const browser = await launchAppBrowser({ headless: true, humanize: false });
	try {
		const page = await browser.newPage();
		// GitHub shows the README at most about 1000 px wide; 2x keeps it sharp.
		await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 2 });
		const response = await page.goto(
			`http://127.0.0.1:${server.address.port}/gates-banner`,
			{ waitUntil: 'networkidle0' },
		);
		if (!response?.ok()) {
			throw new Error(`The banner page returned ${response?.status()}`);
		}
		const banner = await page.$('.banner');
		if (!banner) throw new Error('The banner is missing from its page');
		await banner.screenshot({
			path: output,
			type: 'webp',
			quality: 90,
			omitBackground: true,
		});
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
console.log(`Wrote ${output}`);
process.exit(0);
