import { timeout } from './utils';

export interface Point {
	x: number;
	y: number;
}

/** The keys used for shortcuts. */
export type Key = 'Control' | 'Shift' | 'Enter' | 'a' | 'l' | 'r';

const random = (min: number, max: number) => min + Math.random() * (max - min);

/**
 * Mouse and keyboard input through the operating system, the same path real
 * devices take: the browser gets ordinary OS events and no automation is
 * attached. Subclasses send the events; this moves and types like a hand.
 */
export abstract class DesktopInput {
	abstract close(): void;
	abstract pointer(): Point;
	/**
	 * Gets the window of `pids` ready to be read and clicked; false when it is
	 * not there yet or just moved, so positions have to be read again.
	 */
	abstract raiseWindow(pids: Set<number>): boolean;
	/** Raises and focuses the largest visible window owned by one of `pids`. */
	abstract focusWindow(pids: Set<number>): boolean;
	/** Whether `typeText` has a key for every character. */
	abstract canType(text: string): boolean;

	/** Whether a click under the pointer reaches the raised window. */
	protected abstract onWindow(): boolean;
	protected abstract move(to: Point): void;
	/** False when the system did not take the event. */
	protected abstract button(down: boolean): boolean;
	/** One notch of the mouse wheel. */
	protected abstract wheel(down: boolean): void;
	/** False when the key is missing or cannot be sent. */
	protected abstract key(key: Key, down: boolean): boolean;
	protected abstract typeChar(char: string): Promise<boolean>;

	/** Presses a key combination (modifiers first, released in reverse); false when a key is missing or refused. */
	pressKeys(keys: Key[]): Promise<boolean> {
		return this.press(keys, (key, down) => this.key(key, down));
	}

	protected async press<T>(
		keys: T[],
		send: (key: T, down: boolean) => boolean,
	): Promise<boolean> {
		const pressed: T[] = [];
		let sent = true;
		for (const key of keys) {
			sent = send(key, true);
			if (!sent) break;
			pressed.push(key);
			await timeout(random(40, 80));
		}
		if (sent) await timeout(random(40, 80));
		for (const key of pressed.reverse()) {
			if (!send(key, false)) sent = false;
			await timeout(random(30, 60));
		}
		return sent;
	}

	/** Types `text` at a typing pace; false when a key is missing or `signal` aborts. */
	async typeText(text: string, signal?: AbortSignal): Promise<boolean> {
		if (!this.canType(text)) return false;
		for (const char of text) {
			if (signal?.aborted) return false;
			if (!(await this.typeChar(char))) return false;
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

	/** Turns the mouse wheel over `at`; positive notches scroll down. */
	async scroll(at: Point, notches: number): Promise<void> {
		await this.moveTo(at);
		for (let i = 0; i < Math.abs(notches); i++) {
			if (!this.onWindow()) return;
			this.wheel(notches > 0);
			await timeout(random(40, 90));
		}
	}

	/** The pointer can miss `target`, such as when someone moves the mouse. */
	private isAt(target: Point): boolean {
		const { x, y } = this.pointer();
		return Math.hypot(x - target.x, y - target.y) <= 3;
	}

	/**
	 * Clicks `target`; false when `signal` aborted first, the pointer is not on
	 * it, something covers it or the system refused the click.
	 */
	async click(target: Point, signal?: AbortSignal): Promise<boolean> {
		await this.moveTo(target);
		await timeout(random(80, 200));
		if (signal?.aborted || !this.isAt(target) || !this.onWindow()) return false;
		if (!this.button(true)) return false;
		await timeout(random(60, 130));
		return this.button(false);
	}

	/**
	 * Drags like a hand on a slider: speeds up, slows down, wobbles a little
	 * vertically, overshoots and settles on the target before letting go.
	 */
	async drag(from: Point, to: Point): Promise<void> {
		await this.moveTo(from);
		await timeout(random(150, 300));
		if (!this.isAt(from) || !this.onWindow() || !this.button(true)) return;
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
