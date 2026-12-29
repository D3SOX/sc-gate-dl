import { expect, test } from 'bun:test';
import { isXvfbSupported, startXvfb } from './browserLaunch';
import { X11Input, x11InputAvailable } from './x11Input';

test.skipIf(!isXvfbSupported() || !x11InputAvailable())(
	'sends no clicks or keys while Firefox has no window',
	async () => {
		const xvfb = await startXvfb();
		const input = X11Input.open(xvfb.display);
		try {
			expect(input?.raiseWindow(new Set([process.pid]))).toBe(false);
			expect(input?.focusWindow(new Set([process.pid]))).toBe(false);
			expect(await input?.click({ x: 100, y: 100 })).toBe(false);
			expect(await input?.pressKeys(['Control', 'a'])).toBe(false);
			expect(await input?.typeText('comment')).toBe(false);
		} finally {
			input?.close();
			xvfb.process.kill();
		}
	},
);
