import { describe, expect, test } from 'bun:test';
import {
	buildXvfbBrowserEnv,
	CancellableBrowserLaunch,
	createXvfbManager,
	getBrowserTempEnv,
	getGpuWorkaroundArgs,
	isXvfbSupported,
	readXvfbDisplay,
	type XvfbSession,
} from './browserLaunch';

const streamOf = (text: string) =>
	new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(text));
			controller.close();
		},
	});

const fakeSession = (display: string, kill: () => void): XvfbSession => ({
	display,
	users: 0,
	process: {
		stdout: streamOf(''),
		stderr: streamOf(''),
		exited: new Promise<number>(() => {}),
		kill,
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

describe('createXvfbManager', () => {
	test('kills the shared process only after the final release', async () => {
		let kills = 0;
		const acquire = createXvfbManager(async () =>
			fakeSession(':1', () => {
				kills += 1;
			}),
		);
		const first = await acquire();
		const second = await acquire();

		first.release();
		expect(kills).toBe(0);
		second.release();
		second.release();
		expect(kills).toBe(1);
	});

	test('retries when the active session is released during acquire', async () => {
		const kills = [0, 0];
		let starts = 0;
		const acquire = createXvfbManager(async () => {
			const index = starts++;
			return fakeSession(`:${index + 1}`, () => {
				kills[index] = (kills[index] ?? 0) + 1;
			});
		});
		const first = await acquire();
		const pendingSecond = acquire();
		first.release();

		const second = await pendingSecond;
		expect(second.display).toBe(':2');
		expect(kills).toEqual([1, 0]);
		second.release();
		expect(kills).toEqual([1, 1]);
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
			OZONE_PLATFORM: 'x11',
			PATH: '/usr/bin',
		});
	});
});

describe('getGpuWorkaroundArgs', () => {
	test('enables GPU and shared-memory workarounds independently', () => {
		expect(getGpuWorkaroundArgs({ SC_GATE_DL_DISABLE_GPU: ' TRUE ' })).toEqual([
			'--disable-gpu',
		]);
		expect(getGpuWorkaroundArgs({ SC_GATE_DL_DISABLE_DEV_SHM: '1' })).toEqual([
			'--disable-dev-shm-usage',
		]);
		expect(getGpuWorkaroundArgs({})).toEqual([]);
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
		let closed = false;
		resolveLaunch({
			close: async () => {
				if (closed) return;
				closed = true;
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
