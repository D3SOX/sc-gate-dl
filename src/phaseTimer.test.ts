import { expect, test } from 'bun:test';
import { formatSeconds, PhaseTimer } from './phaseTimer';

function fakeClock() {
	let now = 0;
	return { now: () => now, advance: (ms: number) => (now += ms) };
}

test('logs phases of a second or more and sums repeats, slowest first', async () => {
	const clock = fakeClock();
	const lines: string[] = [];
	const timer = new PhaseTimer('Gate', (line) => lines.push(line), clock.now);
	await timer.time('page load', async () => clock.advance(1_200));
	await timer.time('wait', async () => clock.advance(300));
	await timer.time('comment', async () => clock.advance(5_000));
	await timer.time('wait', async () => clock.advance(400));
	expect(lines).toEqual([
		'Gate: page load took 1.2s',
		'Gate: comment took 5.0s',
	]);
	expect(timer.summary()).toBe(
		'Gate: finished in 6.9s (comment 5.0s, page load 1.2s, wait 0.7s)',
	);
});

test('records a phase that throws, and says how the run ended', async () => {
	const clock = fakeClock();
	const timer = new PhaseTimer('Gate', () => {}, clock.now);
	await expect(
		timer.time('oauth', async () => {
			clock.advance(2_000);
			throw new Error('denied');
		}),
	).rejects.toThrow('denied');
	expect(timer.summary('stopped')).toBe('Gate: stopped in 2.0s (oauth 2.0s)');
});

test('a run without phases has no list', () => {
	expect(
		new PhaseTimer(
			'Gate',
			() => {},
			() => 0,
		).summary(),
	).toBe('Gate: finished in 0.0s');
});

test('formatSeconds', () => {
	expect(formatSeconds(0)).toBe('0.0s');
	expect(formatSeconds(12_345)).toBe('12.3s');
	expect(formatSeconds(-5)).toBe('0.0s');
});
