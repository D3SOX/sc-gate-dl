// @ts-check
import react from '@astrojs/react';
import { defineConfig } from 'astro/config';

export default defineConfig({
	server: {
		host: true,
	},
	devToolbar: {
		enabled: false,
	},
	integrations: [react()],
	vite: {
		server: {
			fs: {
				allow: ['.', '../src', '../node_modules'],
			},
		},
	},
});
