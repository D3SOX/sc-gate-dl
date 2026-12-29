import { describe, expect, spyOn, test } from 'bun:test';
import type { Page } from 'puppeteer-core';
import { GaterushDownloader } from './gaterush';

describe('GateRush expired OAuth after interactive login', () => {
	test.each([false, true])(
		'handles a slow login with gate already completed: %s',
		async (completedDuringLogin) => {
			let now = 0;
			const clock = spyOn(Date, 'now').mockImplementation(() => now);
			let popupClosed = false;
			let reconnects = 0;
			let gateCompleted = false;
			const context = { cookies: async () => [] };
			const popup = {
				isClosed: () => popupClosed,
				url: () => 'https://secure.soundcloud.com/authorize',
				frames: () => [],
				bringToFront: async () => {
					now = 61_000;
				},
				browserContext: () => context,
				evaluate: async () => {
					// The person signs in slowly once the popup is in front.
					popupClosed = now > 0;
					gateCompleted = popupClosed && completedDuringLogin;
					return {
						text: popupClosed ? '' : 'Sign in or create an account',
						hasApproval: false,
					};
				},
			};
			const gate = {
				isClosed: () => false,
				browserContext: () => context,
				evaluate: async () => gateCompleted || reconnects > 0,
				$$eval: async (
					_selector: string,
					callback: (buttons: HTMLButtonElement[]) => boolean,
				) =>
					callback(
						gateCompleted
							? []
							: [
									{
										click: () => {
											reconnects++;
										},
									} as HTMLButtonElement,
								],
					),
			} as unknown as Page;
			const downloader = new GaterushDownloader({
				comment: '',
				browserMode: 'headed',
			});
			Object.assign(downloader, { browser: { pages: async () => [popup] } });
			try {
				// biome-ignore lint/complexity/useLiteralKeys: Test the private OAuth loop without exposing it publicly.
				await downloader['completeSoundcloudOauth'](gate);
				expect(reconnects).toBe(completedDuringLogin ? 0 : 1);
				expect(popupClosed).toBeTrue();
			} finally {
				clock.mockRestore();
			}
		},
	);
});
