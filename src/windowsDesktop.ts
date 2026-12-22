import {
	CFunction,
	dlopen,
	FFIType,
	type Pointer,
	ptr,
	read,
	toArrayBuffer,
} from 'bun:ffi';
import type { AccessibleNode } from './atspi';
import { DesktopInput, type Key, type Point } from './desktopInput';

/**
 * The Windows side of what AT-SPI and XTest do on Linux: reads what Firefox
 * shows through UI Automation, the interface screen readers use, and sends
 * mouse and keyboard input with SendInput. All coordinates are physical
 * pixels of the virtual screen.
 */

type Win32 = ReturnType<typeof loadWin32>;

function loadWin32() {
	const { ptr: pointer, i32, u32, u64, i64 } = FFIType;
	const user32 = dlopen('user32.dll', {
		SetThreadDpiAwarenessContext: { args: [i64], returns: i64 },
		OpenInputDesktop: { args: [u32, i32, u32], returns: u64 },
		CloseDesktop: { args: [u64], returns: i32 },
		GetSystemMetrics: { args: [i32], returns: i32 },
		GetCursorPos: { args: [pointer], returns: i32 },
		SendInput: { args: [u32, pointer, i32], returns: u32 },
		MapVirtualKeyW: { args: [u32, u32], returns: u32 },
		FindWindowExW: { args: [u64, u64, pointer, pointer], returns: u64 },
		GetWindowThreadProcessId: { args: [u64, pointer], returns: u32 },
		IsWindowVisible: { args: [u64], returns: i32 },
		IsZoomed: { args: [u64], returns: i32 },
		GetWindowRect: { args: [u64, pointer], returns: i32 },
		ShowWindowAsync: { args: [u64, i32], returns: i32 },
		SetWindowPos: {
			args: [u64, i64, i32, i32, i32, i32, u32],
			returns: i32,
		},
		SetForegroundWindow: { args: [u64], returns: i32 },
		GetForegroundWindow: { args: [], returns: u64 },
		// Takes a POINT by value: x in the low half, y in the high half.
		WindowFromPoint: { args: [u64], returns: u64 },
		GetAncestor: { args: [u64, u32], returns: u64 },
	}).symbols;
	const kernel32 = dlopen('kernel32.dll', {
		CreateToolhelp32Snapshot: { args: [u32, u32], returns: i64 },
		Process32FirstW: { args: [i64, pointer], returns: i32 },
		Process32NextW: { args: [i64, pointer], returns: i32 },
		CloseHandle: { args: [i64], returns: i32 },
	}).symbols;
	const ole32 = dlopen('ole32.dll', {
		CoInitializeEx: { args: [pointer, u32], returns: i32 },
		CoCreateInstance: {
			args: [pointer, pointer, u32, pointer, pointer],
			returns: i32,
		},
	}).symbols;
	const oleaut32 = dlopen('oleaut32.dll', {
		SysFreeString: { args: [u64], returns: FFIType.void },
		SysStringLen: { args: [u64], returns: u32 },
	}).symbols;
	return { ...user32, ...kernel32, ...ole32, ...oleaut32 };
}

let win32: Win32 | null | undefined;

function win32Library(): Win32 | null {
	if (win32 === undefined) {
		try {
			win32 = process.platform === 'win32' ? loadWin32() : null;
			// Per-monitor aware, so scaled displays use physical pixels everywhere.
			win32?.SetThreadDpiAwarenessContext(-4n);
		} catch {
			win32 = null;
		}
	}
	return win32;
}

/** `pid` and its descendants: firefox.exe is a launcher for the browser. */
export function windowsProcessTree(pid: number): Set<number> {
	const pids = new Set([pid]);
	const lib = win32Library();
	if (!lib) return pids;
	const snapshot = lib.CreateToolhelp32Snapshot(2 /* processes */, 0);
	if (snapshot === -1n) return pids;
	const children = new Map<number, number[]>();
	// PROCESSENTRY32W on 64-bit: process id @ 8, parent @ 32.
	const entry = new Uint32Array(568 / 4);
	entry[0] = 568;
	try {
		let more = lib.Process32FirstW(snapshot, ptr(entry));
		while (more) {
			const parent = entry[8] as number;
			children.set(parent, [
				...(children.get(parent) ?? []),
				entry[2] as number,
			]);
			more = lib.Process32NextW(snapshot, ptr(entry));
		}
	} finally {
		lib.CloseHandle(snapshot);
	}
	// Sets also visit what is added during the loop.
	for (const parent of pids) {
		for (const child of children.get(parent) ?? []) pids.add(child);
	}
	return pids;
}

const FIREFOX_WINDOW_CLASS = Buffer.from('MozillaWindowClass\0', 'utf16le');

/** The largest visible Firefox window owned by one of `pids`. */
function firefoxWindow(lib: Win32, pids: Set<number>): bigint | null {
	const owner = new Uint32Array(1);
	const rect = new Int32Array(4);
	let best: bigint | null = null;
	let bestArea = 0;
	let window = 0n;
	for (;;) {
		window = lib.FindWindowExW(0n, window, ptr(FIREFOX_WINDOW_CLASS), null);
		if (!window) return best;
		lib.GetWindowThreadProcessId(window, ptr(owner));
		if (!pids.has(owner[0] as number) || !lib.IsWindowVisible(window)) continue;
		lib.GetWindowRect(window, ptr(rect));
		const [left = 0, top = 0, right = 0, bottom = 0] = rect;
		const area = (right - left) * (bottom - top);
		if (area > bestArea) {
			best = window;
			bestArea = area;
		}
	}
}

const VIRTUAL_KEYS: Record<Key, number> = {
	Control: 0x11,
	Shift: 0x10,
	Enter: 0x0d,
	a: 0x41,
	l: 0x4c,
	r: 0x52,
};
const VK_MENU = 0x12;
const KEYEVENTF_KEYUP = 2;
const KEYEVENTF_UNICODE = 4;
/** sizeof(INPUT) on 64-bit; the event starts at 8. */
const INPUT_SIZE = 40;

export class WindowsInput extends DesktopInput {
	/** The window `raiseWindow` chose; clicks and keys go nowhere else. */
	private window: bigint | null = null;

	private constructor(private readonly lib: Win32) {
		super();
	}

	/** Null without a desktop that takes input: a service or a locked screen. */
	static open(): WindowsInput | null {
		const lib = win32Library();
		if (!lib) return null;
		const desktop = lib.OpenInputDesktop(0, 0, 0x0100 /* switch */);
		if (!desktop) return null;
		lib.CloseDesktop(desktop);
		return new WindowsInput(lib);
	}

	close(): void {}

	pointer(): Point {
		const point = new Int32Array(2);
		this.lib.GetCursorPos(ptr(point));
		return { x: point[0] ?? 0, y: point[1] ?? 0 };
	}

	/** False when Windows did not take the event. */
	private sendMouse(flags: number, dx = 0, dy = 0, data = 0): boolean {
		const input = new DataView(new ArrayBuffer(INPUT_SIZE));
		input.setInt32(8, dx, true);
		input.setInt32(12, dy, true);
		input.setInt32(16, data, true);
		input.setUint32(20, flags, true);
		return this.lib.SendInput(1, ptr(input), INPUT_SIZE) === 1;
	}

	protected move({ x, y }: Point): void {
		// Absolute positions run from 0 to 65535 across the virtual screen.
		const [left, top, width, height] = [76, 77, 78, 79].map((metric) =>
			this.lib.GetSystemMetrics(metric),
		) as [number, number, number, number];
		const scale = (offset: number, size: number) =>
			Math.ceil((Math.round(offset) * 65536) / size);
		this.sendMouse(
			0x0001 | 0x4000 | 0x8000, // move, virtual desktop, absolute
			scale(x - left, width),
			scale(y - top, height),
		);
	}

	protected button(down: boolean): boolean {
		// SendInput presses physical buttons, which left-handed users swap.
		const swapped = this.lib.GetSystemMetrics(23) !== 0;
		return this.sendMouse(swapped ? (down ? 0x08 : 0x10) : down ? 0x02 : 0x04);
	}

	protected wheel(down: boolean): void {
		this.sendMouse(0x0800, 0, 0, down ? -120 : 120);
	}

	private sendKey(
		virtualKey: number,
		scanCode: number,
		flags: number,
	): boolean {
		const input = new DataView(new ArrayBuffer(INPUT_SIZE));
		input.setUint32(0, 1, true); // keyboard
		input.setUint16(8, virtualKey, true);
		input.setUint16(10, scanCode, true);
		input.setUint32(12, flags, true);
		return this.lib.SendInput(1, ptr(input), INPUT_SIZE) === 1;
	}

	/** Someone may switch windows meanwhile; never type into theirs. */
	private focused(): boolean {
		return (
			this.window !== null && this.lib.GetForegroundWindow() === this.window
		);
	}

	protected key(key: Key, down: boolean): boolean {
		if (down && !this.focused()) return false;
		const virtualKey = VIRTUAL_KEYS[key];
		return this.sendKey(
			virtualKey,
			this.lib.MapVirtualKeyW(virtualKey, 0),
			down ? 0 : KEYEVENTF_KEYUP,
		);
	}

	canType(): boolean {
		return true;
	}

	/** Types the character itself, whatever the keyboard layout. */
	protected typeChar(char: string): Promise<boolean> {
		// Characters outside the BMP are two units, sent like two keys.
		const units = Array.from({ length: char.length }, (_, i) =>
			char.charCodeAt(i),
		);
		return this.press(units, (unit, down) => {
			if (down && !this.focused()) return false;
			return this.sendKey(
				0,
				unit,
				KEYEVENTF_UNICODE | (down ? 0 : KEYEVENTF_KEYUP),
			);
		});
	}

	protected onWindow(): boolean {
		const { x, y } = this.pointer();
		const point =
			(BigInt.asUintN(32, BigInt(y)) << 32n) | BigInt.asUintN(32, BigInt(x));
		const window = this.lib.WindowFromPoint(point);
		return this.lib.GetAncestor(window, 2 /* root */) === this.window;
	}

	/** Never waits for Firefox, which may hang. */
	raiseWindow(pids: Set<number>): boolean {
		const window = firefoxWindow(this.lib, pids);
		this.window = window;
		if (!window) return false;
		if (!this.lib.IsZoomed(window)) {
			// Positions read before no longer apply; the caller tries again.
			this.lib.ShowWindowAsync(window, 3 /* maximize */);
			return false;
		}
		// Above every other window, so clicks cannot land in one of those.
		// No resize, no move, asynchronous.
		this.lib.SetWindowPos(window, -1n, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x4000);
		return true;
	}

	focusWindow(pids: Set<number>): boolean {
		if (!this.raiseWindow(pids) || !this.window) return false;
		if (this.focused()) return true;
		// Windows lets a background process take the focus only after input
		// from it; a lone Alt press counts.
		this.sendKey(VK_MENU, 0, 0);
		this.lib.SetForegroundWindow(this.window);
		this.sendKey(VK_MENU, 0, KEYEVENTF_KEYUP);
		return this.focused();
	}
}

/** The AT-SPI role names used elsewhere, by control type or else ARIA role. */
const ROLES: Record<string | number, string> = {
	50000: 'button',
	50004: 'entry',
	50030: 'document web',
	generic: 'section',
	status: 'status bar',
};

/** The AT-SPI name of a role, so both systems share the same page finders. */
export function roleName(controlType: number, ariaRole: string): string {
	return ROLES[controlType] ?? ROLES[ariaRole] ?? ariaRole;
}

const { ptr: P, i32: I32, u64: U64 } = FFIType;
type Signature = { args: FFIType[]; returns: FFIType };
/** The COM methods used, by their position in the interface's vtable. */
const COM = {
	release: [2, { args: [P], returns: FFIType.u32 }],
	// IUIAutomation
	elementFromHandleBuildCache: [10, { args: [P, U64, P, P], returns: I32 }],
	rawViewCondition: [17, { args: [P, P], returns: I32 }],
	createCacheRequest: [20, { args: [P, P], returns: I32 }],
	// IUIAutomation2
	putConnectionTimeout: [61, { args: [P, FFIType.u32], returns: I32 }],
	putTransactionTimeout: [63, { args: [P, FFIType.u32], returns: I32 }],
	// IUIAutomationCacheRequest
	addProperty: [3, { args: [P, I32], returns: I32 }],
	putTreeScope: [7, { args: [P, I32], returns: I32 }],
	putTreeFilter: [9, { args: [P, P], returns: I32 }],
	putElementMode: [11, { args: [P, I32], returns: I32 }],
	// IUIAutomationElement
	cachedChildren: [19, { args: [P, P], returns: I32 }],
	cachedControlType: [53, { args: [P, P], returns: I32 }],
	cachedName: [55, { args: [P, P], returns: I32 }],
	cachedRectangle: [75, { args: [P, P], returns: I32 }],
	cachedAriaRole: [77, { args: [P, P], returns: I32 }],
	// IUIAutomationElementArray
	arrayLength: [3, { args: [P, P], returns: I32 }],
	arrayElement: [4, { args: [P, I32, P], returns: I32 }],
} satisfies Record<string, [number, Signature]>;

const comFunctions = new Map<string, (...args: unknown[]) => number>();

function com(
	object: Pointer,
	method: keyof typeof COM,
	...args: Array<number | bigint | Pointer | null>
): number {
	const [slot, signature] = COM[method];
	const address = read.ptr(read.ptr(object, 0) as Pointer, slot * 8);
	const key = `${method}:${address}`;
	let call = comFunctions.get(key);
	if (!call) {
		call = CFunction({
			ptr: address as Pointer,
			...signature,
		}) as unknown as (...args: unknown[]) => number;
		comFunctions.set(key, call);
	}
	return call(object, ...args);
}

/** Calls a method that returns an object through its last parameter. */
function comObject(
	object: Pointer,
	method: keyof typeof COM,
	...args: Array<number | bigint | Pointer | null>
): Pointer | null {
	const out = new BigUint64Array(1);
	if (com(object, method, ...args, ptr(out)) < 0 || !out[0]) return null;
	return Number(out[0]) as Pointer;
}

/** A COM id in memory layout. */
function guid(text: string): Buffer {
	const hex = Buffer.from(text.replaceAll('-', ''), 'hex');
	hex.subarray(0, 4).reverse();
	hex.subarray(4, 6).reverse();
	hex.subarray(6, 8).reverse();
	return hex;
}

interface Uia {
	automation: Pointer;
	/** Fetches a window's whole tree in one call. */
	request: Pointer;
}

let uia: Uia | null | undefined;

function loadUia(lib: Win32): Uia | null {
	// Fails when COM already runs in another mode here, which works as well.
	lib.CoInitializeEx(null, 0);
	const out = new BigUint64Array(1);
	const status = lib.CoCreateInstance(
		ptr(guid('e22ad333-b25f-460c-83d0-0581107395c9')), // CUIAutomation8
		null,
		1, // in-process
		ptr(guid('34723aff-0c9d-49d0-9896-7ab52df8cd8a')), // IUIAutomation2
		ptr(out),
	);
	if (status < 0 || !out[0]) return null;
	const automation = Number(out[0]) as Pointer;
	// A read blocks this process, and a Firefox that is still starting may not
	// answer for minutes; give up early and let the caller try again.
	com(automation, 'putConnectionTimeout', 2_000);
	com(automation, 'putTransactionTimeout', 5_000);
	const request = comObject(automation, 'createCacheRequest');
	const everything = comObject(automation, 'rawViewCondition');
	if (!request || !everything) return null;
	// Bounding rectangle, control type, name and ARIA role.
	for (const property of [30001, 30003, 30005, 30101]) {
		com(request, 'addProperty', property);
	}
	com(request, 'putTreeScope', 7); // the element and its descendants
	com(request, 'putTreeFilter', everything);
	com(request, 'putElementMode', 0); // only the cached values
	com(everything, 'release');
	return { automation, request };
}

function uiaLibrary(): Uia | null {
	if (uia === undefined) {
		try {
			const lib = win32Library();
			uia = lib ? loadUia(lib) : null;
		} catch {
			uia = null;
		}
	}
	return uia;
}

export function uiaAvailable(): boolean {
	return uiaLibrary() !== null;
}

function cachedString(
	lib: Win32,
	element: Pointer,
	method: 'cachedName' | 'cachedAriaRole',
): string {
	const out = new BigUint64Array(1);
	if (com(element, method, ptr(out)) < 0 || !out[0]) return '';
	const length = lib.SysStringLen(out[0]);
	const text = length
		? Buffer.from(
				toArrayBuffer(Number(out[0]) as Pointer, 0, length * 2),
			).toString('utf16le')
		: '';
	lib.SysFreeString(out[0]);
	return text;
}

/**
 * Every node of the Firefox started as `pid`; see `accessibleNodes` in
 * atspi.ts. Firefox reports empty boxes while other windows cover it.
 */
export function windowsAccessibleNodes(pid: number): AccessibleNode[] {
	const lib = win32Library();
	const { automation, request } = uiaLibrary() ?? {};
	if (!lib || !automation || !request) return [];
	const window = firefoxWindow(lib, windowsProcessTree(pid));
	if (!window) return [];
	const nodes: AccessibleNode[] = [];
	const int = new Int32Array(1);
	const rect = new Int32Array(4);
	let docs = 0;
	const walk = (element: Pointer, doc: number) => {
		com(element, 'cachedControlType', ptr(int));
		const role = roleName(
			int[0] as number,
			cachedString(lib, element, 'cachedAriaRole'),
		);
		const own = role === 'document web' ? ++docs : doc;
		com(element, 'cachedRectangle', ptr(rect));
		const [left = 0, top = 0, right = 0, bottom = 0] = rect;
		nodes.push({
			role,
			name: cachedString(lib, element, 'cachedName'),
			x: left,
			y: top,
			width: right - left,
			height: bottom - top,
			doc: own,
		});
		const children = comObject(element, 'cachedChildren');
		if (!children) return;
		com(children, 'arrayLength', ptr(int));
		const count = int[0] as number;
		for (let i = 0; i < count; i++) {
			const child = comObject(children, 'arrayElement', i);
			if (!child) continue;
			walk(child, own);
			com(child, 'release');
		}
		com(children, 'release');
	};
	const root = comObject(
		automation,
		'elementFromHandleBuildCache',
		window,
		request,
	);
	if (!root) return [];
	walk(root, 0);
	com(root, 'release');
	return nodes;
}
