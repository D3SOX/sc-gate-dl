import { describe, expect, test } from 'bun:test';
import {
	buildXvfbBrowserEnv,
	CancellableBrowserLaunch,
	getBrowserTempEnv,
	isXvfbSupported,
	readXvfbDisplay,
} from './browserLaunch';

const streamOf = (text: string) =>
	new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(text));
			controller.close();
		},
	});

describe('readXvfbDisplay', () => {
	test('parses the display number written by -displayfd', async () => {
		expect(await readXvfbDisplay(streamOf('99\n'))).toBe(':99');
	});

	test('rejects invalid or empty output', async () => {
		await expect(readXvfbDisplay(streamOf('nope\n'))).rejects.toThrow(
			'invalid display number',
		);
		await expect(readXvfbDisplay(streamOf(''))).rejects.toThrow(
			'invalid display number',
		);
	});
});

describe('buildXvfbBrowserEnv', () => {
	test('forces X11 and removes the inherited Wayland display', () => {
		expect(
			buildXvfbBrowserEnv(':99', {
				DISPLAY: ':0',
				WAYLAND_DISPLAY: 'wayland-0',
				XDG_SESSION_TYPE: 'wayland',
				PATH: '/usr/bin',
			}),
		).toEqual({
			DISPLAY: ':99',
			XDG_SESSION_TYPE: 'x11',
			PATH: '/usr/bin',
		});
	});
});

describe('isXvfbSupported', () => {
	test('only enables Xvfb on Linux with the Xvfb binary installed', () => {
		const installed = () => '/usr/bin/Xvfb';
		expect(isXvfbSupported('linux', installed)).toBeTrue();
		expect(isXvfbSupported('linux', () => null)).toBeFalse();
		expect(isXvfbSupported('darwin', installed)).toBeFalse();
		expect(isXvfbSupported('win32', installed)).toBeFalse();
	});
});

describe('CancellableBrowserLaunch', () => {
	test('closes a browser that finishes launching after close()', async () => {
		const events: string[] = [];
		let resolveLaunch!: (browser: { close: () => Promise<void> }) => void;
		const launchPromise = new Promise<{ close: () => Promise<void> }>(
			(resolve) => {
				resolveLaunch = resolve;
			},
		);

		const session = new CancellableBrowserLaunch(
			() => launchPromise as Promise<never>,
		);
		const launching = session.launch();
		const closing = session.close();
		resolveLaunch({
			close: async () => {
				events.push('close');
			},
		});

		await expect(launching).rejects.toThrow('Download cancelled');
		await closing;
		expect(events).toEqual(['close']);
	});

	test('rejects a late launch after close()', async () => {
		const session = new CancellableBrowserLaunch(async () => {
			throw new Error('should not launch');
		});
		await session.close();
		await expect(session.launch()).rejects.toThrow('Download cancelled');
	});
});

describe('getBrowserTempEnv', () => {
	test('moves Chromium off a TMPDIR too long for its profile socket', () => {
		expect(
			getBrowserTempEnv({ TMPDIR: `/home/${'x'.repeat(70)}` }, 'linux'),
		).toEqual({
			TMPDIR: '/tmp',
		});
		expect(getBrowserTempEnv({ TMPDIR: '/home/user/tmp' }, 'linux')).toEqual(
			{},
		);
		expect(
			getBrowserTempEnv({ TMPDIR: `C:\\${'x'.repeat(120)}` }, 'win32'),
		).toEqual({});
		expect(getBrowserTempEnv({})).toEqual({});
	});
});
