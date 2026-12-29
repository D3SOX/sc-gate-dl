import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { DroploudDownloader } from './droploud';
import { SoundcloudClient } from './soundcloud';

const env = { ...process.env };
afterEach(() => {
	mock.restore();
	process.env = env;
});

test('without Firefox a refused API repost fails at once with what is missing', async () => {
	process.env = { ...env, SC_CLIENT_ID: 'client', SC_OAUTH_TOKEN: 'token' };
	const track = 'https://soundcloud.com/artist/track';
	const urls = ['https://soundcloud.com/web-auth/start', track];
	let closed = false;
	const popup = {
		isClosed: () => closed,
		url: () => (urls.length > 1 ? urls.shift() : track),
		close: async () => {
			closed = true;
		},
	};
	spyOn(SoundcloudClient.prototype, 'isTrackReposted').mockResolvedValue(false);
	const repost = spyOn(
		SoundcloudClient.prototype,
		'repostTrack',
	).mockRejectedValue(new Error('HTTP 403.'));
	const downloader = new DroploudDownloader({
		browserMode: 'headless',
		comment: '',
	});
	Object.assign(downloader, {
		browser: { pages: async () => [] },
		paneSignature: async () => 'repost',
		paneTitle: async () => 'Repost',
		clickPaneButton: async () => true,
		waitForNewPage: async () => popup,
	});
	// biome-ignore lint/complexity/useLiteralKeys: the step is private.
	const step = downloader['handleSoundcloudRepostStep'](
		{} as Parameters<(typeof downloader)['handleSoundcloudRepostStep']>[0],
	);
	await expect(step).rejects.toThrow(
		/Droploud needs a SoundCloud repost: HTTP 403\. .*SC_GATE_DL_FIREFOX/,
	);
	expect(repost.mock.calls).toEqual([[track]]);
	expect(closed).toBeTrue();
});
