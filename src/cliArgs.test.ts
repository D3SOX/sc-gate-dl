import { describe, expect, test } from 'bun:test';
import {
	browserModeFromEnv,
	collectCliUrls,
	parseCliArgs,
	parseUrlList,
	resolveCliMode,
} from './cliArgs';

describe('parseCliArgs', () => {
	test('defaults to no options and no URLs', () => {
		expect(parseCliArgs([])).toEqual({
			login: false,
			help: false,
			debug: false,
			urls: [],
			input: undefined,
			format: undefined,
			outputDir: undefined,
			browser: undefined,
			version: false,
			json: false,
			quiet: false,
			noInput: false,
			yes: false,
			dryRun: false,
			fallback: undefined,
		});
	});

	test('reads --login and URLs in any order', () => {
		const args = parseCliArgs([
			'https://soundcloud.com/a/b',
			'--login',
			'https://soundcloud.com/a/c',
		]);
		expect(args.login).toBeTrue();
		expect(args.urls).toEqual([
			'https://soundcloud.com/a/b',
			'https://soundcloud.com/a/c',
		]);
	});

	test('reads short and long options with values', () => {
		const args = parseCliArgs([
			'-f',
			'FLAC',
			'--output-dir=~/Music',
			'-b',
			'headed',
			'-i',
			'tracks.txt',
			'-h',
			'--debug',
		]);
		expect(args).toMatchObject({
			format: 'flac',
			outputDir: '~/Music',
			browser: 'headed',
			input: 'tracks.txt',
			help: true,
			debug: true,
		});
	});

	test('rejects unknown options and unsupported values', () => {
		expect(() => parseCliArgs(['--logn'])).toThrow("Unknown option '--logn'");
		expect(() => parseCliArgs(['--logn'])).toThrow('bun start --help');
		expect(() => parseCliArgs(['--format', 'ogg'])).toThrow(
			'--format ogg is not supported',
		);
		expect(() => parseCliArgs(['-b', 'visible'])).toThrow(
			'--browser visible is not supported',
		);
		expect(() => parseCliArgs(['--format'])).toThrow();
	});
});

describe('URL lists', () => {
	test('skips blank lines and comments, also with CRLF', () => {
		expect(
			parseUrlList('# my tracks\r\nhttps://a\r\n\r\n  https://b  \n#x\n'),
		).toEqual(['https://a', 'https://b']);
	});

	test('puts command-line URLs first and drops duplicates', async () => {
		const urls = await collectCliUrls(
			{ urls: ['https://a'], input: 'list.txt' },
			async () => 'https://b\nhttps://a\n',
		);
		expect(urls).toEqual(['https://a', 'https://b']);
	});

	test('explains an unreadable or empty input file', async () => {
		await expect(
			collectCliUrls({ urls: [], input: 'missing.txt' }, async () => {
				throw new Error('ENOENT');
			}),
		).rejects.toThrow('Could not read missing.txt: ENOENT');
		await expect(
			collectCliUrls({ urls: [], input: 'empty.txt' }, async () => '# none\n'),
		).rejects.toThrow('empty.txt contains no URLs');
	});

	test('needs no file without --input', async () => {
		expect(
			await collectCliUrls({ urls: [], input: undefined }, async () => {
				throw new Error('should not read');
			}),
		).toEqual([]);
	});
});

describe('browserModeFromEnv', () => {
	test('reads a browser mode in any case', () => {
		expect(browserModeFromEnv({ SC_GATE_DL_CLI_BROWSER: ' Headed ' })).toBe(
			'headed',
		);
	});

	test('unset, blank and ask leave the choice to config.json', () => {
		expect(browserModeFromEnv({})).toBeUndefined();
		expect(browserModeFromEnv({ SC_GATE_DL_CLI_BROWSER: '' })).toBeUndefined();
		expect(
			browserModeFromEnv({ SC_GATE_DL_CLI_BROWSER: 'ask' }),
		).toBeUndefined();
	});

	test('rejects other values', () => {
		expect(() =>
			browserModeFromEnv({ SC_GATE_DL_CLI_BROWSER: 'firefox' }),
		).toThrow('SC_GATE_DL_CLI_BROWSER=firefox is not supported');
	});
});

describe('agent and script flags', () => {
	test('reads --json, -q, --no-input, -y, --dry-run and --fallback', () => {
		const args = parseCliArgs([
			'--json',
			'-q',
			'--no-input',
			'-y',
			'--dry-run',
			'--fallback',
			'YTDLP',
			'-V',
		]);
		expect(args).toMatchObject({
			json: true,
			quiet: true,
			noInput: true,
			yes: true,
			dryRun: true,
			fallback: 'ytdlp',
			version: true,
		});
	});

	test('rejects an unknown --fallback with exit code 2', () => {
		expect(() => parseCliArgs(['--fallback', 'ask'])).toThrow(
			expect.objectContaining({
				name: 'CliUsageError',
				code: 'USAGE',
				exitCode: 2,
			}),
		);
	});

	test('--input - reads standard input through the reader', async () => {
		const urls = await collectCliUrls({ urls: [], input: '-' }, async (path) =>
			path === '-' ? 'https://soundcloud.com/a/b\n' : '',
		);
		expect(urls).toEqual(['https://soundcloud.com/a/b']);
	});

	test('a missing input file is a not-found error', async () => {
		const missing = Object.assign(new Error('no such file'), {
			code: 'ENOENT',
		});
		await expect(
			collectCliUrls({ urls: [], input: 'nope.txt' }, async () => {
				throw missing;
			}),
		).rejects.toMatchObject({ code: 'INPUT_NOT_FOUND', exitCode: 66 });
	});
});

describe('resolveCliMode', () => {
	const tty = { stdin: true, stdout: true };
	const flags = { json: false, quiet: false, noInput: false };

	test('a terminal is interactive', () => {
		expect(resolveCliMode(flags, {}, tty)).toEqual({
			terminal: true,
			interactive: true,
			json: false,
			quiet: false,
		});
	});

	test('a pipe on stdout is neither terminal nor interactive', () => {
		expect(
			resolveCliMode(flags, {}, { stdin: true, stdout: false }),
		).toMatchObject({ terminal: false, interactive: false });
	});

	test('--json, --no-input, CI and SC_GATE_DL_NO_INPUT never ask', () => {
		expect(resolveCliMode({ ...flags, json: true }, {}, tty)).toMatchObject({
			terminal: false,
			interactive: false,
		});
		expect(
			resolveCliMode({ ...flags, noInput: true }, {}, tty).interactive,
		).toBeFalse();
		expect(resolveCliMode(flags, { CI: 'true' }, tty).interactive).toBeFalse();
		expect(
			resolveCliMode(flags, { SC_GATE_DL_NO_INPUT: '1' }, tty).interactive,
		).toBeFalse();
		expect(resolveCliMode(flags, { CI: '0' }, tty).interactive).toBeTrue();
	});
});
