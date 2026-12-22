import { dlopen, FFIType, JSCallback, type Pointer, ptr, read } from 'bun:ffi';
import { timeout } from './utils';

/**
 * Pointer input through the X server (XTest), the same path a real mouse
 * takes: the browser gets ordinary OS events and no automation is attached.
 * Works on X11 displays, such as the Xvfb of the remote browser stack.
 */

export interface Point {
	x: number;
	y: number;
}

type X11 = ReturnType<typeof loadX11>;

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
	return { ...x11.symbols, ...xtst.symbols };
}

let x11: X11 | null | undefined;

/**
 * Copies a variable into the C environment, where native libraries read it.
 * Values Bun loads from `.env` only reach `process.env`.
 */
export function exportToNativeEnv(name: string): void {
	const value = process.env[name];
	if (process.platform !== 'linux' || value === undefined) return;
	try {
		const { symbols } = dlopen('libc.so.6', {
			setenv: {
				args: [FFIType.ptr, FFIType.ptr, FFIType.i32],
				returns: FFIType.i32,
			},
		});
		symbols.setenv(
			ptr(Buffer.from(`${name}\0`, 'utf8')),
			ptr(Buffer.from(`${value}\0`, 'utf8')),
			1,
		);
	} catch {
		// Not glibc; the variable keeps whatever the process started with.
	}
}

function x11Library(): X11 | null {
	if (x11 === undefined) {
		try {
			x11 = loadX11();
		} catch {
			x11 = null;
		}
	}
	return x11;
}

const random = (min: number, max: number) => min + Math.random() * (max - min);

const XK_SHIFT_L = 0xffe1;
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

export class X11Input {
	private constructor(
		private readonly lib: X11,
		private readonly display: Pointer,
	) {}

	/** Null without an X display or the X libraries. */
	static open(display = process.env.DISPLAY): X11Input | null {
		if (process.platform !== 'linux' || !display) return null;
		const lib = x11Library();
		exportToNativeEnv('XAUTHORITY');
		const handle = lib?.XOpenDisplay(ptr(Buffer.from(`${display}\0`, 'utf8')));
		return lib && handle ? new X11Input(lib, handle as Pointer) : null;
	}

	close(): void {
		this.lib.XCloseDisplay(this.display);
	}

	pointer(): Point {
		const ints = new Int32Array(4);
		const windows = new BigUint64Array(2);
		const mask = new Uint32Array(1);
		this.lib.XQueryPointer(
			this.display,
			this.lib.XDefaultRootWindow(this.display),
			ptr(windows),
			ptr(windows, 8),
			ptr(ints),
			ptr(ints, 4),
			ptr(ints, 8),
			ptr(ints, 12),
			ptr(mask),
		);
		return { x: ints[0] ?? 0, y: ints[1] ?? 0 };
	}

	private move({ x, y }: Point): void {
		this.lib.XTestFakeMotionEvent(
			this.display,
			-1,
			Math.round(x),
			Math.round(y),
			0,
		);
		this.lib.XFlush(this.display);
	}

	private button(down: boolean): void {
		this.lib.XTestFakeButtonEvent(this.display, 1, down ? 1 : 0, 0);
		this.lib.XFlush(this.display);
	}

	private key(keysym: number, down: boolean): boolean {
		const code = this.lib.XKeysymToKeycode(this.display, keysym);
		if (!code) return false;
		this.lib.XTestFakeKeyEvent(this.display, code, down ? 1 : 0, 0);
		this.lib.XFlush(this.display);
		return true;
	}

	/** Raises and focuses the largest viewable window owned by one of `pids`. */
	focusWindow(pids: Set<number>): boolean {
		const root = this.lib.XDefaultRootWindow(this.display);
		const pidAtom = this.lib.XInternAtom(
			this.display,
			ptr(Buffer.from('_NET_WM_PID\0', 'utf8')),
			0,
		);
		let bestWin = 0n;
		let bestArea = 0;

		const rootOut = new BigUint64Array(1);
		const parentOut = new BigUint64Array(1);
		const childrenOut = new BigUint64Array(1);
		const countOut = new Uint32Array(1);
		const actualType = new BigUint64Array(1);
		const actualFormat = new Int32Array(1);
		const nitems = new BigUint64Array(1);
		const bytesAfter = new BigUint64Array(1);
		const propOut = new BigUint64Array(1);
		// LP64 XWindowAttributes (136 bytes): width @ 8, height @ 12, map_state @ 92.
		const attrs = new Int32Array(34);

		let hadError = false;
		const onError = new JSCallback(
			() => {
				hadError = true;
				return 0;
			},
			{ args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		);
		const previousHandler = this.lib.XSetErrorHandler(onError.ptr);

		const walk = (win: bigint) => {
			if (
				this.lib.XGetWindowProperty(
					this.display,
					win,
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
				) === 0 &&
				propOut[0]
			) {
				const propPtr = Number(propOut[0]) as Pointer;
				const winPid = (nitems[0] ?? 0n) > 0n ? read.u32(propPtr, 0) : -1;
				this.lib.XFree(propPtr);
				if (
					pids.has(winPid) &&
					this.lib.XGetWindowAttributes(this.display, win, ptr(attrs)) !== 0 &&
					attrs[23] === 2 // IsViewable
				) {
					const area = (attrs[2] ?? 0) * (attrs[3] ?? 0);
					if (area > bestArea) {
						bestArea = area;
						bestWin = win;
					}
				}
			}
			childrenOut[0] = 0n;
			countOut[0] = 0;
			if (
				this.lib.XQueryTree(
					this.display,
					win,
					ptr(rootOut),
					ptr(parentOut),
					ptr(childrenOut),
					ptr(countOut),
				) === 0 ||
				!childrenOut[0]
			) {
				return;
			}
			const listPtr = Number(childrenOut[0]) as Pointer;
			const children: bigint[] = [];
			for (let i = 0; i < (countOut[0] ?? 0); i++) {
				children.push(read.u64(listPtr, i * 8));
			}
			this.lib.XFree(listPtr);
			for (const child of children) walk(child);
		};

		try {
			walk(root);
			if (!bestWin) return false;
			hadError = false;
			this.lib.XRaiseWindow(this.display, bestWin);
			// RevertToPointerRoot = 1, CurrentTime = 0
			this.lib.XSetInputFocus(this.display, bestWin, 1, 0);
			this.lib.XSync(this.display, 0);
			return !hadError;
		} finally {
			this.lib.XSync(this.display, 0);
			this.lib.XSetErrorHandler(previousHandler);
			onError.close();
		}
	}

	/** Presses a key combination (modifiers first, released in reverse); false when a key is missing. */
	async pressKeys(keysyms: number[]): Promise<boolean> {
		const pressed: number[] = [];
		try {
			for (const keysym of keysyms) {
				if (!this.key(keysym, true)) return false;
				pressed.push(keysym);
				await timeout(random(40, 80));
			}
			await timeout(random(40, 80));
			return true;
		} finally {
			for (let i = pressed.length - 1; i >= 0; i--) {
				this.key(pressed[i] as number, false);
				await timeout(random(30, 60));
			}
		}
	}

	/** Types `text` at a typing pace; false when a key is missing or `signal` aborts. */
	async typeText(text: string, signal?: AbortSignal): Promise<boolean> {
		const strokes = keystrokes(text);
		if (!strokes) return false;
		for (const { keysym, shift } of strokes) {
			if (signal?.aborted) return false;
			if (!(await this.pressKeys(shift ? [XK_SHIFT_L, keysym] : [keysym]))) {
				return false;
			}
			await timeout(random(30, 120));
		}
		return true;
	}

	/** Moves along a slightly curved path with a slow start and end. */
	async moveTo(target: Point, durationMs = random(350, 700)): Promise<void> {
		const start = this.pointer();
		const bend = random(-0.15, 0.15);
		const started = Date.now();
		for (;;) {
			const t = Math.min(1, (Date.now() - started) / durationMs);
			const eased = t * t * (3 - 2 * t);
			const sideways = Math.sin(Math.PI * t) * bend;
			this.move({
				x:
					start.x +
					(target.x - start.x) * eased -
					(target.y - start.y) * sideways +
					random(-1, 1),
				y:
					start.y +
					(target.y - start.y) * eased +
					(target.x - start.x) * sideways +
					random(-1, 1),
			});
			if (t >= 1) break;
			await timeout(random(8, 20));
		}
		this.move(target);
	}

	/** Clicks `target`; false when `signal` aborted before the button went down. */
	async click(target: Point, signal?: AbortSignal): Promise<boolean> {
		await this.moveTo(target);
		await timeout(random(80, 200));
		if (signal?.aborted) return false;
		this.button(true);
		await timeout(random(60, 130));
		this.button(false);
		return true;
	}

	/**
	 * Drags like a hand on a slider: speeds up, slows down, wobbles a little
	 * vertically, overshoots and settles on the target before letting go.
	 */
	async drag(from: Point, to: Point): Promise<void> {
		await this.moveTo(from);
		await timeout(random(150, 300));
		this.button(true);
		await timeout(random(100, 200));
		const duration = random(1_200, 2_000);
		const overshoot = random(4, 9);
		const phase = random(0, 2 * Math.PI);
		const wobble = random(1.5, 3.5);
		const started = Date.now();
		for (;;) {
			const t = (Date.now() - started) / duration;
			if (t >= 1) break;
			const eased = t - Math.sin(2 * Math.PI * t) / (2 * Math.PI);
			this.move({
				x: from.x + (to.x + overshoot - from.x) * eased,
				y:
					from.y +
					(to.y - from.y) * eased +
					wobble * Math.sin(phase + t * 3) +
					random(-0.6, 0.6),
			});
			// Now and then a hand pauses for a moment.
			await timeout(random(8, 20) + (Math.random() < 0.04 ? 50 : 0));
		}
		for (let step = 1; step <= 4; step++) {
			this.move({
				x: to.x + overshoot * (1 - step / 4),
				y: to.y + random(-1, 1),
			});
			await timeout(random(30, 60));
		}
		await timeout(random(150, 350));
		this.button(false);
	}
}
