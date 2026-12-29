export interface SoundcloudReadQueueOptions {
	now?: () => number;
	sleep?: (milliseconds: number) => Promise<void>;
}

export interface SoundcloudReadOptions {
	/** For someone waiting for the answer: a rate limit fails at once. */
	failFast?: boolean;
}

const READ_GAP_MS = 2_000;
/** Longer than the gap between two reads, so only a rate limit exceeds it. */
const FAIL_FAST_MS = 5_000;
const READ_TIMEOUT_MS = 30_000;

export class SoundcloudRateLimitError extends Error {
	constructor(waitMs: number) {
		super(
			`SoundCloud limits requests right now (HTTP 429). Try again in ${Math.ceil(waitMs / 1000)} s.`,
		);
		this.name = 'SoundcloudRateLimitError';
	}
}

/** soundcloud.ts puts no time limit on its requests. */
function withTimeout<T>(answer: Promise<T>): Promise<T> {
	const { promise, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => reject(new Error('SoundCloud did not answer within 30 seconds')),
		READ_TIMEOUT_MS,
	);
	return Promise.race([answer, promise]).finally(() => clearTimeout(timer));
}

/** Sends reads one at a time and waits out SoundCloud's rate limits. */
export class SoundcloudReadQueue {
	private tail: Promise<unknown> = Promise.resolve();
	private nextReadAt = 0;
	private consecutiveLimits = 0;
	private readonly now: () => number;
	private readonly sleep: (milliseconds: number) => Promise<void>;
	constructor(options: SoundcloudReadQueueOptions = {}) {
		this.now = options.now ?? Date.now;
		this.sleep =
			options.sleep ??
			((delay) => new Promise((resolve) => setTimeout(resolve, delay)));
	}

	async run<T>(
		operation: () => Promise<T>,
		{ failFast = false }: SoundcloudReadOptions = {},
	): Promise<T> {
		for (let attempt = 1; ; attempt++) {
			try {
				// Before joining the queue: a read in it may wait for minutes.
				if (failFast) this.throwIfLimited();
				// A retry joins the end, so a fail-fast read behind it gets its turn.
				const task = this.tail.then(() => this.read(operation, failFast));
				// A rejected read must not poison the queue for later requests.
				this.tail = task.catch(() => {});
				return await task;
			} catch (error) {
				const retry = error instanceof SoundcloudRateLimitError && !failFast;
				if (!retry || attempt === 3) throw error;
			}
		}
	}

	private throwIfLimited(): void {
		const delay = this.nextReadAt - this.now();
		if (delay > FAIL_FAST_MS) throw new SoundcloudRateLimitError(delay);
	}

	private async read<T>(
		operation: () => Promise<T>,
		failFast: boolean,
	): Promise<T> {
		if (failFast) this.throwIfLimited();
		const delay = this.nextReadAt - this.now();
		if (delay > 0) {
			if (this.consecutiveLimits) {
				console.warn(
					`SoundCloud limits requests right now (HTTP 429). Waiting ${Math.ceil(delay / 1000)} s...`,
				);
			}
			await this.sleep(delay);
		}
		try {
			const result = await withTimeout(operation());
			this.consecutiveLimits = 0;
			this.nextReadAt = this.now() + READ_GAP_MS;
			return result;
		} catch (error) {
			this.nextReadAt = this.now() + READ_GAP_MS;
			// How soundcloud.ts and `searchTracks` report an HTTP error.
			if (!(error instanceof Error) || error.message !== 'Status code 429') {
				throw error;
			}
			const backoff = Math.min(
				300_000,
				30_000 * 2 ** Math.min(this.consecutiveLimits++, 4),
			);
			this.nextReadAt = this.now() + backoff;
			throw new SoundcloudRateLimitError(backoff);
		}
	}
}
