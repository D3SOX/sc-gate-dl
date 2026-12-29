import { describe, expect, test } from 'bun:test';
import {
	parseBrowserMode,
	parseJobOptions,
	reviewTagsFromEnv,
} from './jobOptions';
import type { BrowserMode } from './types';

const linuxModes: BrowserMode[] = ['headless', 'xvfb', 'headed'];

describe('parseBrowserMode', () => {
	test('accepts an available mode', () => {
		expect(parseBrowserMode('headed', linuxModes)).toBe('headed');
	});

	test('rejects unknown and unavailable modes', () => {
		expect(parseBrowserMode('visible', linuxModes)).toBe(
			'Invalid browser mode',
		);
		expect(parseBrowserMode('xvfb', ['headless', 'headed'])).toBe(
			'Xvfb browser mode is only available on Linux',
		);
	});
});

describe('parseJobOptions', () => {
	const parse = (body: Record<string, unknown>, modes = linuxModes) =>
		parseJobOptions(body, modes, true);

	test('leaves what is omitted to the server defaults', () => {
		expect(parse({})).toEqual({ reviewTags: false });
	});

	test('passes every option through', () => {
		const options = {
			outputFormat: 'flac',
			destination: 'client',
			browserMode: 'headed',
			reviewTags: true,
		};
		expect(parse(options)).toEqual(options as never);
	});

	test('rejects an unavailable browser mode', () => {
		expect(parse({ browserMode: 'xvfb' }, ['headless', 'headed'])).toBe(
			'Xvfb browser mode is only available on Linux',
		);
	});

	test('rejects a non-boolean reviewTags', () => {
		expect(parse({ destination: 'library', reviewTags: 'yes' })).toBe(
			'reviewTags must be true or false',
		);
	});

	test('rejects tag review for Web UI jobs', () => {
		expect(parse({ reviewTags: true })).toContain('needs a destination');
		expect(parse({ reviewTags: false })).toEqual({ reviewTags: false });
	});
});

describe('reviewTagsFromEnv', () => {
	test('defaults to true when unset or blank', () => {
		expect(reviewTagsFromEnv(undefined)).toBeTrue();
		expect(reviewTagsFromEnv(' ')).toBeTrue();
	});

	test('reads true and false in any case', () => {
		expect(reviewTagsFromEnv('FALSE')).toBeFalse();
		expect(reviewTagsFromEnv('True')).toBeTrue();
	});

	test('rejects other values', () => {
		expect(() => reviewTagsFromEnv('0')).toThrow('SC_GATE_DL_REVIEW_TAGS');
	});
});
