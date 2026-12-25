import {
	type AccessibleNode,
	atspiAvailable,
	accessibleNodes as atspiNodes,
	processTree as linuxProcessTree,
} from './atspi';
import {
	buildXvfbBrowserEnv,
	isXvfbSupported,
	startXvfb,
} from './browserLaunch';
import type { DesktopInput } from './desktopInput';
import {
	uiaAvailable,
	WindowsInput,
	windowsAccessibleNodes,
	windowsProcessTree,
} from './windowsDesktop';
import { X11Input, x11InputAvailable } from './x11Input';

/** This system's way to read and operate a window: Linux with X11, or Windows. */

const windows = process.platform === 'win32';

export const accessibilityAvailable = (): boolean =>
	windows ? uiaAvailable() : atspiAvailable();

export const accessibleNodes = (pid: number): AccessibleNode[] =>
	windows ? windowsAccessibleNodes(pid) : atspiNodes(pid);

export const processTree = (pid: number): Set<number> =>
	windows ? windowsProcessTree(pid) : linuxProcessTree(pid);

/** A display Firefox can run on, and the input that reaches it there. */
export interface Desktop {
	input: DesktopInput;
	/** Puts a program on this display. */
	env: Record<string, string | undefined>;
	close(): void;
}

/** The user's own desktop. XTest does not reach the windows of a Wayland one. */
function openSessionInput(): DesktopInput | null {
	if (windows) return WindowsInput.open();
	return process.env.WAYLAND_DISPLAY ? null : X11Input.open();
}

const privateDisplayAvailable = () => isXvfbSupported() && x11InputAvailable();

export function desktopAvailable(): boolean {
	const input = openSessionInput();
	input?.close();
	return input !== null || privateDisplayAvailable();
}

/**
 * The user's desktop, or an invisible X display of its own on Wayland and
 * without a screen. Null when neither is there.
 */
export async function openDesktop(): Promise<Desktop | null> {
	const input = openSessionInput();
	if (input) return { input, env: process.env, close: () => input.close() };
	if (!privateDisplayAvailable()) return null;

	const xvfb = await startXvfb();
	const xvfbInput = X11Input.open(xvfb.display);
	if (!xvfbInput) {
		xvfb.process.kill();
		return null;
	}
	return {
		input: xvfbInput,
		env: {
			...buildXvfbBrowserEnv(xvfb.display),
			// Either one set for the user's session would bring Firefox back to it.
			MOZ_ENABLE_WAYLAND: '0',
			GDK_BACKEND: 'x11',
		},
		close: () => {
			xvfbInput.close();
			xvfb.process.kill();
		},
	};
}
