import { describe, expect, test } from 'bun:test';
import { EXIT } from './cliErrors';
import {
	jsonEnvelope,
	jsonError,
	openFolderCommand,
	runError,
	shellCommand,
	type TrackResult,
} from './cliReport';

const ok: TrackResult = {
	url: 'https://soundcloud.com/a/one',
	path: 'downloads/One.mp3',
	track: 'A – One',
	size: 1234,
	gate: { provider: 'hypeddit', url: 'https://hypeddit.com/x' },
};
const failed = (transient: boolean, url = 'https://soundcloud.com/a/two') =>
	({
		url,
		path: null,
		error: {
			code: transient ? 'NETWORK' : 'FAILED',
			message: 'went wrong',
			fix: 'do this',
			transient,
			exitCode: transient ? EXIT.transient : EXIT.failure,
		},
	}) satisfies TrackResult;

describe('runError', () => {
	test('is null when every track succeeded or was planned', () => {
		expect(runError([ok, { url: 'u', path: null, planned: true }], 'x')).toBe(
			null,
		);
	});

	test('a single failed track keeps its own error and exit code', () => {
		expect(runError([failed(true)], 'x')).toMatchObject({
			code: 'NETWORK',
			exitCode: EXIT.transient,
		});
	});

	test('several failures point at the retry command', () => {
		const error = runError(
			[ok, failed(false), failed(true, 'u3')],
			'bun start -i logs/failed-urls.txt',
		);
		expect(error).toMatchObject({
			code: 'TRACKS_FAILED',
			message: '2 of 3 tracks failed.',
			fix: 'Retry the failed tracks: bun start -i logs/failed-urls.txt',
			transient: false,
			exitCode: EXIT.failure,
		});
	});

	test('only transient failures exit 75, so a script may retry', () => {
		expect(runError([failed(true), failed(true, 'u3')], 'x')?.exitCode).toBe(
			EXIT.transient,
		);
	});
});

describe('jsonEnvelope', () => {
	test('reports every track with a fixed set of fields', () => {
		const envelope = jsonEnvelope({
			results: [ok, failed(false)],
			format: 'mp3',
			dryRun: false,
			warnings: ['careful'],
			retryCommand: 'bun start https://soundcloud.com/a/two',
		});
		expect(envelope).toEqual({
			status: 'error',
			data: {
				dry_run: false,
				downloaded: 1,
				failed: 1,
				tracks: [
					{
						url: ok.url,
						status: 'downloaded',
						title: 'A – One',
						path: 'downloads/One.mp3',
						size_bytes: 1234,
						format: 'mp3',
						gate: { provider: 'hypeddit', url: 'https://hypeddit.com/x' },
						error: null,
					},
					{
						url: 'https://soundcloud.com/a/two',
						status: 'failed',
						title: null,
						path: null,
						size_bytes: null,
						format: null,
						gate: null,
						error: {
							code: 'FAILED',
							message: 'went wrong',
							fix: 'do this',
							transient: false,
						},
					},
				],
			},
			error: {
				code: 'TRACKS_FAILED',
				message: '1 of 2 tracks failed.',
				fix: 'Retry the failed tracks: bun start https://soundcloud.com/a/two',
				transient: false,
			},
			warnings: ['careful'],
		});
	});

	test('a dry run is ok and marks the tracks planned', () => {
		const envelope = jsonEnvelope({
			results: [{ ...ok, path: null, planned: true }],
			format: 'mp3',
			dryRun: true,
			warnings: [],
			retryCommand: 'x',
		});
		expect(envelope.status).toBe('ok');
		expect(envelope).not.toHaveProperty('error');
		expect(envelope.data.tracks[0]?.status).toBe('planned');
		expect(envelope.data.dry_run).toBeTrue();
	});
});

test('jsonError has the error envelope shape', () => {
	expect(
		jsonError({
			code: 'CONFIG_INVALID',
			message: 'bad',
			fix: 'fix it',
			transient: false,
			exitCode: EXIT.config,
		}),
	).toEqual({
		status: 'error',
		error: {
			code: 'CONFIG_INVALID',
			message: 'bad',
			fix: 'fix it',
			transient: false,
		},
		warnings: [],
	});
});

test('openFolderCommand uses the platform file manager', () => {
	expect(openFolderCommand('D:\\Music', 'win32')).toEqual([
		'explorer',
		'D:\\Music',
	]);
	expect(openFolderCommand('/m', 'darwin')).toEqual(['open', '/m']);
	expect(openFolderCommand('/m', 'linux')).toEqual(['xdg-open', '/m']);
});

test('shellCommand quotes parts for the shell that will run them', () => {
	expect(shellCommand(['explorer', "C:\\Bob's $Music"], 'win32')).toBe(
		"explorer 'C:\\Bob''s $Music'",
	);
	expect(shellCommand(['xdg-open', '/home/me/Music'], 'linux')).toBe(
		'xdg-open /home/me/Music',
	);
	expect(shellCommand(['xdg-open', "/tmp/$HOME/Bob's Music"], 'linux')).toBe(
		`xdg-open '/tmp/$HOME/Bob'\\''s Music'`,
	);
	expect(shellCommand(['bun', 'start', '-o', '@Music'], 'win32')).toBe(
		"bun start -o '@Music'",
	);
	expect(shellCommand(['bun', 'start', '-o', 'My Music', 'URL'], 'linux')).toBe(
		"bun start -o 'My Music' URL",
	);
});
