import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatLogEntry, startRunLog } from './runLog';

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'sc-gate-run-log-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test('keeps console output in the file without colours', async () => {
	const screen: string[] = [];
	const target = {
		log: (...args: unknown[]) => screen.push(args.join(' ')),
		info: () => {},
		warn: () => {},
		error: (...args: unknown[]) => screen.push(args.join(' ')),
		debug: () => {},
	};
	const log = startRunLog(join(dir, 'logs', 'run.log'), ['Command: x'], target);
	if (!log) throw new Error('no log');
	target.log('\u001b[32mstarted\u001b[0m', { step: 1 });
	target.error('✗ failed');
	log.write('Error: failed\n    at main');

	expect(screen).toEqual([
		'\u001b[32mstarted\u001b[0m [object Object]',
		'✗ failed',
	]);
	const text = await readFile(log.path, 'utf8');
	expect(text).toContain('Command: x');
	expect(text).toMatch(/\] started \{ step: 1 \}\n/);
	expect(text).toMatch(/ error\] ✗ failed\n/);
	expect(text).toContain('Error: failed\n    at main\n');
	expect(text).not.toContain('\u001b');
});

test('leaves codes and tokens in URLs out of the file', () => {
	expect(
		formatLogEntry([
			'OAuth waiting…',
			'https://x.test/cb?code=abc123&state=s1&next=/a | https://y.test/#access_token=t0k',
		]),
	).toBe(
		'OAuth waiting… https://x.test/cb?code=[redacted]&state=[redacted]&next=/a | https://y.test/#access_token=[redacted]',
	);
});

test('returns null when the file cannot be created', () => {
	const target = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
	expect(startRunLog(join(dir, '\u0000bad', 'run.log'), [], target)).toBeNull();
});
