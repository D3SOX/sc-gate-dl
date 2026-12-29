import { dlopen, FFIType, JSCallback, type Pointer, ptr, read } from 'bun:ffi';
import { DesktopInput, type Key, type Point } from './desktopInput';
import { exportToNativeEnv, lazyNative } from './nativeLibrary';

/**
 * Input through the X server (XTest). Works on X11 displays, such as the
 * Xvfb of the remote browser stack.
 */

type X11 = ReturnType<typeof loadX11>;

/** Kept, because Xlib calls it whenever a request fails or a display is lost. */
let ignoreError: JSCallback | undefined;

function loadX11() {
	const x11 = dlopen('libX11.so.6', {
		XOpenDisplay: { args: [FFIType.ptr], returns: FFIType.ptr },
		XCloseDisplay: { args: [FFIType.ptr], returns: FFIType.i32 },
		XFlush: { args: [FFIType.ptr], returns: FFIType.i32 },
		XDefaultRootWindow: { args: [FFIType.ptr], returns: FFIType.u64 },
		XInternAtom: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.i32],
			returns: FFIType.u64,
		},
		XQueryTree: {
			args: [
				FFIType.ptr,
				FFIType.u64,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
			],
			returns: FFIType.i32,
		},
		XGetWindowProperty: {
			args: [
				FFIType.ptr,
				FFIType.u64,
				FFIType.u64,
				FFIType.i64,
				FFIType.i64,
				FFIType.i32,
				FFIType.u64,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
			],
			returns: FFIType.i32,
		},
		XGetWindowAttributes: {
			args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
			returns: FFIType.i32,
		},
		XRaiseWindow: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
		XSetInputFocus: {
			args: [FFIType.ptr, FFIType.u64, FFIType.i32, FFIType.u64],
			returns: FFIType.i32,
		},
		XGetInputFocus: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		XSync: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
		XSetErrorHandler: { args: [FFIType.ptr], returns: FFIType.ptr },
		XFree: { args: [FFIType.ptr], returns: FFIType.i32 },
		XKeysymToKeycode: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.u8 },
		XQueryPointer: {
			args: [
				FFIType.ptr,
				FFIType.u64,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
			],
			returns: FFIType.i32,
		},
	});
	const xtst = dlopen('libXtst.so.6', {
		XTestFakeMotionEvent: {
			args: [FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.i32, FFIType.u64],
			returns: FFIType.i32,
		},
		XTestFakeButtonEvent: {
			args: [FFIType.ptr, FFIType.u32, FFIType.i32, FFIType.u64],
			returns: FFIType.i32,
		},
		XTestFakeKeyEvent: {
			args: [FFIType.ptr, FFIType.u32, FFIType.i32, FFIType.u64],
			returns: FFIType.i32,
		},
	});
	// By default Xlib ends the process when a request fails, such as one about
	// a window that just closed.
	ignoreError ??= new JSCallback(() => 0, {
		args: [FFIType.ptr, FFIType.ptr],
		returns: FFIType.i32,
	});
	x11.symbols.XSetErrorHandler(ignoreError.ptr);
	return { ...x11.symbols, ...xtst.symbols };
}

const x11Library = lazyNative('X11 input', 'linux', loadX11);

/**
 * Xlib ends the whole process when an X server goes away, unless both of its
 * handlers for that return; then calls on that display do nothing.
 */
function surviveLostDisplay(display: Pointer): void {
	try {
		const { symbols } = dlopen('libX11.so.6', {
			XSetIOErrorHandler: { args: [FFIType.ptr], returns: FFIType.ptr },
			// Since libX11 1.7.
			XSetIOErrorExitHandler: {
				args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
				returns: FFIType.void,
			},
		});
		const ignore = ignoreError?.ptr ?? null;
		symbols.XSetIOErrorHandler(ignore);
		symbols.XSetIOErrorExitHandler(display, ignore, null);
	} catch {
		// An older libX11 still ends the process.
	}
}

/** Whether the X libraries are installed; there may still be no display. */
export function x11InputAvailable(): boolean {
	return x11Library() !== null;
}

const XK_SHIFT_L = 0xffe1;
const KEYSYMS: Record<Key, number> = {
	Control: 0xffe3,
	Shift: XK_SHIFT_L,
	Enter: 0xff0d,
	a: 0x0061,
	l: 0x006c,
	r: 0x0072,
};
/** Keys that need Shift on a US layout (Xvfb's default), by the key they are on. */
const SHIFTED = '~!@#$%^&*()_+{}|:"<>?';
const UNSHIFTED = "`1234567890-=[]\\;',./";

/**
 * The key presses that type `text` on a US layout: the keysym of the key and
 * whether Shift is held. Null when it has a character such a keyboard lacks.
 */
export function keystrokes(
	text: string,
): Array<{ keysym: number; shift: boolean }> | null {
	const strokes: Array<{ keysym: number; shift: boolean }> = [];
	for (const char of text) {
		const shifted = SHIFTED.indexOf(char);
		if (/^[A-Z]$/.test(char)) {
			strokes.push({ keysym: char.toLowerCase().charCodeAt(0), shift: true });
		} else if (shifted >= 0) {
			strokes.push({
				keysym: (UNSHIFTED[shifted] as string).charCodeAt(0),
				shift: true,
			});
		} else if (/^[ -~]$/.test(char)) {
			// Printable ASCII keysyms are the character codes.
			strokes.push({ keysym: char.charCodeAt(0), shift: false });
		} else {
			return null;
		}
	}
	return strokes;
}

export class X11Input extends DesktopInput {
	/** The window `raiseWindow` chose; clicks and keys go nowhere else. */
	private window = 0n;

	private constructor(
		private readonly lib: X11,
		private readonly display: Pointer,
	) {
		super();
	}

	/** Null without an X display or the X libraries. */
	static open(display = process.env.DISPLAY): X11Input | null {
		if (process.platform !== 'linux' || !display) return null;
		const lib = x11Library();
		exportToNativeEnv('XAUTHORITY');
		const handle = lib?.XOpenDisplay(ptr(Buffer.from(`${display}\0`, 'utf8')));
		if (!lib || !handle) return null;
		surviveLostDisplay(handle as Pointer);
		return new X11Input(lib, handle as Pointer);
	}

	close(): void {
		this.lib.XCloseDisplay(this.display);
	}

	/** The pointer's position, and the window inside `window` it is on. */
	private queryPointer(window: bigint): Point & { child: bigint } {
		const ints = new Int32Array(4);
		const windows = new BigUint64Array(2);
		const mask = new Uint32Array(1);
		this.lib.XQueryPointer(
			this.display,
			window,
			ptr(windows),
			ptr(windows, 8),
			ptr(ints),
			ptr(ints, 4),
			ptr(ints, 8),
			ptr(ints, 12),
			ptr(mask),
		);
		return { x: ints[0] ?? 0, y: ints[1] ?? 0, child: windows[1] ?? 0n };
	}

	pointer(): Point {
		const { x, y } = this.queryPointer(
			this.lib.XDefaultRootWindow(this.display),
		);
		return { x, y };
	}

	protected move({ x, y }: Point): void {
		this.lib.XTestFakeMotionEvent(
			this.display,
			-1,
			Math.round(x),
			Math.round(y),
			0,
		);
		this.lib.XFlush(this.display);
	}

	protected button(down: boolean): boolean {
		this.lib.XTestFakeButtonEvent(this.display, 1, down ? 1 : 0, 0);
		this.lib.XFlush(this.display);
		return true;
	}

	protected wheel(down: boolean): void {
		// X11 reports the wheel as buttons 4 (up) and 5 (down).
		const button = down ? 5 : 4;
		this.lib.XTestFakeButtonEvent(this.display, button, 1, 0);
		this.lib.XTestFakeButtonEvent(this.display, button, 0, 0);
		this.lib.XFlush(this.display);
	}

	private keysym(keysym: number, down: boolean): boolean {
		if (down && !this.focused()) return false;
		const code = this.lib.XKeysymToKeycode(this.display, keysym);
		if (!code) return false;
		this.lib.XTestFakeKeyEvent(this.display, code, down ? 1 : 0, 0);
		this.lib.XFlush(this.display);
		return true;
	}

	protected key(key: Key, down: boolean): boolean {
		return this.keysym(KEYSYMS[key], down);
	}

	canType(text: string): boolean {
		return keystrokes(text) !== null;
	}

	protected async typeChar(char: string): Promise<boolean> {
		const stroke = keystrokes(char)?.[0];
		if (!stroke) return false;
		return this.press(
			stroke.shift ? [XK_SHIFT_L, stroke.keysym] : [stroke.keysym],
			(keysym, down) => this.keysym(keysym, down),
		);
	}

	private parentAndChildren(window: bigint): {
		parent: bigint;
		children: bigint[];
	} {
		// Root, parent and the list of children.
		const out = new BigUint64Array(3);
		const count = new Uint32Array(1);
		this.lib.XQueryTree(
			this.display,
			window,
			ptr(out),
			ptr(out, 8),
			ptr(out, 16),
			ptr(count),
		);
		const children: bigint[] = [];
		if (out[2]) {
			const list = Number(out[2]) as Pointer;
			for (let i = 0; i < (count[0] ?? 0); i++) {
				children.push(read.u64(list, i * 8));
			}
			this.lib.XFree(list);
		}
		return { parent: out[1] ?? 0n, children };
	}

	/** Someone may switch windows meanwhile; never type into theirs. */
	private focused(): boolean {
		const focus = new BigUint64Array(1);
		this.lib.XGetInputFocus(this.display, ptr(focus), ptr(new Int32Array(1)));
		// Firefox may focus a window inside its own. 0 and 1 mean no window.
		let window = focus[0] ?? 0n;
		while (window > 1n && window !== this.window) {
			window = this.parentAndChildren(window).parent;
		}
		return window > 1n;
	}

	protected onWindow(): boolean {
		// A window manager puts Firefox inside a frame of its own.
		let window = this.lib.XDefaultRootWindow(this.display);
		while (window && window !== this.window) {
			window = this.queryPointer(window).child;
		}
		return window !== 0n;
	}

	raiseWindow(pids: Set<number>): boolean {
		this.window = this.largestWindow(pids);
		if (!this.window) return false;
		this.lib.XRaiseWindow(this.display, this.window);
		this.lib.XSync(this.display, 0);
		return true;
	}

	focusWindow(pids: Set<number>): boolean {
		if (!this.raiseWindow(pids)) return false;
		// RevertToPointerRoot = 1, CurrentTime = 0
		this.lib.XSetInputFocus(this.display, this.window, 1, 0);
		this.lib.XSync(this.display, 0);
		return this.focused();
	}

	/** The largest visible window owned by one of `pids`, or 0. */
	private largestWindow(pids: Set<number>): bigint {
		const pidAtom = this.lib.XInternAtom(
			this.display,
			ptr(Buffer.from('_NET_WM_PID\0', 'utf8')),
			0,
		);
		let best = 0n;
		let bestArea = 0;
		const actualType = new BigUint64Array(1);
		const actualFormat = new Int32Array(1);
		const nitems = new BigUint64Array(1);
		const bytesAfter = new BigUint64Array(1);
		const propOut = new BigUint64Array(1);
		// LP64 XWindowAttributes (136 bytes): width @ 8, height @ 12, map_state @ 92.
		const attrs = new Int32Array(34);

		const walk = (window: bigint) => {
			propOut[0] = 0n;
			this.lib.XGetWindowProperty(
				this.display,
				window,
				pidAtom,
				0,
				1,
				0,
				6, // XA_CARDINAL
				ptr(actualType),
				ptr(actualFormat),
				ptr(nitems),
				ptr(bytesAfter),
				ptr(propOut),
			);
			if (propOut[0]) {
				const propPtr = Number(propOut[0]) as Pointer;
				const pid = (nitems[0] ?? 0n) > 0n ? read.u32(propPtr, 0) : -1;
				this.lib.XFree(propPtr);
				if (
					pids.has(pid) &&
					this.lib.XGetWindowAttributes(this.display, window, ptr(attrs)) !==
						0 &&
					attrs[23] === 2 // IsViewable
				) {
					const area = (attrs[2] ?? 0) * (attrs[3] ?? 0);
					if (area > bestArea) {
						bestArea = area;
						best = window;
					}
				}
			}
			for (const child of this.parentAndChildren(window).children) walk(child);
		};
		walk(this.lib.XDefaultRootWindow(this.display));
		return best;
	}
}
