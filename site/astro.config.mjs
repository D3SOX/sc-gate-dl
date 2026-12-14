// @ts-check
import { defineConfig } from 'astro/config';

// https://astro.build/config
export default defineConfig({
	site: 'https://sc-gate-dl.d3sox.me',
	devToolbar: {
		enabled: false,
	},
	markdown: {
		// Colors come from the --astro-code-* variables in global.css.
		shikiConfig: { theme: 'css-variables' },
	},
});
