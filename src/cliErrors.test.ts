import { describe, expect, test } from 'bun:test';
import { CliError, classifyError, EXIT } from './cliErrors';

describe('classifyError', () => {
	test('keeps the fields of a CliError', () => {
		const info = classifyError(
			new CliError('No gate.', {
				code: 'NO_GATE',
				exitCode: EXIT.notFound,
				fix: 'Use --fallback ytdlp',
			}),
		);
		expect(info).toEqual({
			code: 'NO_GATE',
			message: 'No gate.',
			fix: 'Use --fallback ytdlp',
			transient: false,
			exitCode: EXIT.notFound,
		});
	});

	test.each([
		['Status code 404', 'NOT_FOUND', EXIT.notFound, false],
		['Status code 401', 'AUTH', EXIT.auth, false],
		[
			'SoundCloud token refresh failed with HTTP 400. Log in again with `bun start --login`.',
			'AUTH',
			EXIT.auth,
			false,
		],
		['Status code 429', 'RATE_LIMITED', EXIT.transient, true],
		['Status code 503', 'RATE_LIMITED', EXIT.transient, true],
		[
			'SoundCloud token refresh failed with HTTP 503. Log in again with `bun start --login`.',
			'RATE_LIMITED',
			EXIT.transient,
			true,
		],
		[
			'Direct download failed: HTTP 404 Not Found',
			'NOT_FOUND',
			EXIT.notFound,
			false,
		],
		['Direct download failed: HTTP 429', 'RATE_LIMITED', EXIT.transient, true],
		['Direct download failed: HTTP 403', 'FAILED', EXIT.failure, false],
		[
			'StillHype file download failed (503 Service Unavailable)',
			'RATE_LIMITED',
			EXIT.transient,
			true,
		],
		['Download request failed: 404', 'NOT_FOUND', EXIT.notFound, false],
		['fetch failed', 'NETWORK', EXIT.transient, true],
		['The operation timed out.', 'NETWORK', EXIT.transient, true],
		['Hypeddit step 3 never finished', 'FAILED', EXIT.failure, false],
		[
			'Timed out waiting for SoundCloud OAuth Allow / StillHype callback.',
			'FAILED',
			EXIT.failure,
			false,
		],
		[
			'SoundCloud blocked this browser or network.',
			'FAILED',
			EXIT.failure,
			false,
		],
	])('%p is %p', (message, code, exitCode, transient) => {
		const info = classifyError(new Error(message));
		expect(info).toMatchObject({ code, exitCode, transient, message });
		expect(info.fix).not.toBe('');
	});

	test('reads network errno codes', () => {
		const error = Object.assign(new Error('connect failed'), {
			code: 'ECONNRESET',
		});
		expect(classifyError(error).code).toBe('NETWORK');
		expect(
			classifyError(new Error('Could not open a.test', { cause: error })).code,
		).toBe('NETWORK');
	});

	test('takes non-Error values', () => {
		expect(classifyError('boom')).toMatchObject({
			code: 'FAILED',
			message: 'boom',
		});
	});

	test('no exit code clashes with a Bun panic on Windows (3)', () => {
		expect(Object.values(EXIT)).not.toContain(3);
	});
});
