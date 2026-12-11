/**
 * Times the phases of one gate run, so the log shows where a slow download
 * spends its time before anything is changed to speed it up.
 */
export class PhaseTimer {
	private readonly startedAt: number;
	private readonly phases: [name: string, ms: number][] = [];

	constructor(
		private readonly label: string,
		private readonly log: (line: string) => void = console.log,
		private readonly now: () => number = () => performance.now(),
	) {
		this.startedAt = now();
	}

	/**
	 * Runs `fn` and records how long it took, even when it throws. Phases of a
	 * second or more are logged as they end; the summary has them all.
	 */
	async time<T>(name: string, fn: () => Promise<T>): Promise<T> {
		const start = this.now();
		try {
			return await fn();
		} finally {
			const ms = this.now() - start;
			this.phases.push([name, ms]);
			if (ms >= 1_000) {
				this.log(`${this.label}: ${name} took ${formatSeconds(ms)}`);
			}
		}
	}

	/**
	 * `PumpYourSound: finished in 41.2s (soundcloud 18.0s, comment 12.1s, …)`.
	 * Repeated phases are summed; the slowest come first.
	 */
	summary(outcome = 'finished'): string {
		const totals = new Map<string, number>();
		for (const [name, ms] of this.phases) {
			totals.set(name, (totals.get(name) ?? 0) + ms);
		}
		const parts = [...totals]
			.sort((a, b) => b[1] - a[1])
			.map(([name, ms]) => `${name} ${formatSeconds(ms)}`);
		const total = formatSeconds(this.now() - this.startedAt);
		return `${this.label}: ${outcome} in ${total}${parts.length ? ` (${parts.join(', ')})` : ''}`;
	}
}

export function formatSeconds(ms: number): string {
	return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}
