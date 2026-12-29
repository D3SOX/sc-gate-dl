import { expect, spyOn, test } from 'bun:test';
import { DownloadgaterDownloader } from './downloadgater';
import { MypresskitDownloader } from './mypresskit';
import { StillhypeDownloader } from './stillhype';

// Signing in took longer than the wait for Allow, which only shows a few polls
// after the sign-in.
for (const [Downloader, connect, gateUrl] of [
	[
		DownloadgaterDownloader,
		'handleSoundcloudConnect',
		'https://www.downloadgater.com/g/x',
	],
	[
		MypresskitDownloader,
		'approveSoundcloudOauth',
		'https://www.mypresskit.info/gate/x',
	],
	[
		StillhypeDownloader,
		'completeSoundcloudOauth',
		'https://www.stillhype.io/g/x',
	],
] as const) {
	test(`${Downloader.name} still clicks Allow after a slow sign-in`, async () => {
		let now = 0;
		const clock = spyOn(Date, 'now').mockImplementation(() => now);
		let pollsSinceLogin = -1;
		let allowed = false;
		const button = {
			click: async () => {
				allowed = true;
			},
			dispose: async () => {},
		};
		const authorize = {
			isClosed: () => allowed,
			url: () => 'https://secure.soundcloud.com/authorize',
			browserContext: () => ({ cookies: async () => [] }),
			bringToFront: async () => {
				if (pollsSinceLogin >= 0) return;
				pollsSinceLogin = 0;
				now = 200_000;
			},
			frames: () =>
				pollsSinceLogin < 3
					? []
					: [
							{
								url: () => '',
								evaluateHandle: async () => ({ asElement: () => button }),
							},
						],
			evaluate: async () => {
				if (pollsSinceLogin < 0)
					return { text: 'Sign in or create an account', hasApproval: false };
				pollsSinceLogin++;
				return { text: '', hasApproval: false };
			},
		};
		const gate = {
			isClosed: () => false,
			url: () => gateUrl,
			frames: () => [],
			focus: async () => {},
			evaluate: async () => true,
		};
		const downloader = new Downloader({
			comment: 'Nice',
			browserMode: 'headed',
		});
		Object.assign(downloader, {
			browser: {
				pages: async () => [gate, authorize],
				defaultBrowserContext: authorize.browserContext,
			},
			soundcloudStepDone: async () => allowed,
		});
		try {
			await (
				downloader as unknown as Record<
					string,
					(...args: unknown[]) => Promise<void>
				>
			)[connect]?.(
				...(connect === 'approveSoundcloudOauth'
					? ['test', async () => allowed]
					: [gate]),
			);
			expect(allowed).toBeTrue();
		} finally {
			clock.mockRestore();
		}
	}, 10_000);
}
