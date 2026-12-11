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

test('leaves private SoundCloud link tokens out of the file', () => {
	expect(
		formatLogEntry([
			'https://soundcloud.com/artist/track/s-XyZ?si=1 https://soundcloud.com/artist/track?secret_token=s-XyZ https://soundcloud.com:443/a/b/s-XyZ',
		]),
	).toBe(
		'https://soundcloud.com/artist/track/s-[redacted]?si=1 https://soundcloud.com/artist/track?secret_token=[redacted] https://soundcloud.com:443/a/b/s-[redacted]',
	);
});

test('redacts the header lines too', async () => {
	const path = join(dir, 'run.log');
	startRunLog(path, ['Command: bun start https://soundcloud.com/a/b/s-XyZ'], {
		log: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		debug: () => {},
	});
	expect(await readFile(path, 'utf8')).toContain(
		'Command: bun start https://soundcloud.com/a/b/s-[redacted]',
	);
});

test('returns null when the file cannot be created', () => {
	const target = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
	expect(startRunLog(join(dir, '\u0000bad', 'run.log'), [], target)).toBeNull();
});
