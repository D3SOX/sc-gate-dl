import {
	type AccessibleNode,
	atspiAvailable,
	accessibleNodes as atspiNodes,
	processTree as linuxProcessTree,
} from './atspi';
import type { DesktopInput } from './desktopInput';
import {
	uiaAvailable,
	WindowsInput,
	windowsAccessibleNodes,
	windowsProcessTree,
} from './windowsDesktop';
import { X11Input } from './x11Input';

/** This system's way to read and operate a window: Linux with X11, or Windows. */

const windows = process.platform === 'win32';

export const accessibilityAvailable = (): boolean =>
	windows ? uiaAvailable() : atspiAvailable();

export const accessibleNodes = (pid: number): AccessibleNode[] =>
	windows ? windowsAccessibleNodes(pid) : atspiNodes(pid);

export const processTree = (pid: number): Set<number> =>
	windows ? windowsProcessTree(pid) : linuxProcessTree(pid);

/** Null without a desktop to click on. */
export function openDesktopInput(): DesktopInput | null {
	if (windows) return WindowsInput.open();
	// XTest does not reach Wayland windows.
	return process.env.WAYLAND_DISPLAY ? null : X11Input.open();
}
