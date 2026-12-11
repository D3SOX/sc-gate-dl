import { describe, expect, test } from 'bun:test';
import {
	browserModeFromEnv,
	collectCliUrls,
	parseCliArgs,
	parseUrlList,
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
