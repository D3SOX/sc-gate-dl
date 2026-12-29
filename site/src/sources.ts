/**
 * The supported sources, shown on the home page (`how`) and in the README's
 * gates banner (`short`). Logos are in components/GateLogo.astro.
 *
 * After changing this list or a logo, run `bun run banner:gates` and update the
 * banner's alt text in README.md.
 */
export const sources = [
	{
		name: 'Hypeddit',
		short: 'Plain HTTP, mostly',
		how: 'Plain HTTP for most gates, no browser needed. Uses the browser for Spotify and OAuth.',
	},
	{
		name: 'Droploud',
		short: 'In the browser',
		how: 'In the browser, with the SoundCloud repost in regular Firefox where supported.',
	},
	{
		name: 'GateRush',
		short: 'In the browser',
		how: 'In the browser, including gates leading to Bandcamp.',
	},
	{
		name: 'DownloadGater',
		short: 'In the browser',
		how: 'In the browser, handling SoundCloud, email, social visits, and Spotify OAuth.',
	},
	{
		name: 'StillHype',
		short: 'In the browser',
		how: 'In the browser, submitting your social handles when follow checks ask.',
	},
	{
		name: 'PumpYourSound',
		short: 'In the browser',
		how: 'In the browser, blocking images, media, and trackers so steps load faster.',
	},
	{
		name: 'MyPressKit',
		short: 'In the browser',
		how: 'In the browser, with SoundCloud and Spotify OAuth plus email and social steps.',
	},
	{
		name: 'Fangate',
		short: 'JSON API',
		how: 'Over its JSON API, using the browser only for SoundCloud and Spotify sign-ins.',
	},
	{
		name: 'Backyard Mix',
		short: 'JSON API',
		how: 'Over its JSON API, using the browser only for the SoundCloud sign-in.',
	},
	{
		name: 'Artistfy',
		short: 'JSON API',
		how: 'Over its JSON API. Artistfy only checks the SoundCloud steps, so sc-gate-dl does them over the SoundCloud API, falling back to regular Firefox where supported.',
	},
	{
		name: 'Bandcamp',
		short: 'Free or streamed',
		how: 'Free releases as MP3 320, paid ones via the stream, matching the right track on album links.',
	},
	{
		name: 'File links',
		short: 'Dropbox, Drive, direct',
		how: 'Dropbox, Google Drive, and direct audio or archive links, downloaded without a browser.',
	},
	{
		name: 'SoundCloud',
		short: 'Creator downloads',
		how: 'Creator-enabled downloads grab the original upload directly, skipping any gate.',
	},
];
