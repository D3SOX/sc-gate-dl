/// <reference types="bun" />

import { describe, expect, test } from 'bun:test';
import {
	parseAvailableBrowserModes,
	parseBrowserViewUrl,
	readRequestedBrowserMode,
	readRequestedOutputFormat,
	shouldUseEmbeddedLayout,
} from './deepLink';

describe('embedded layout query parameter', () => {
	test('enables the compact layout only for embedded=1', () => {
		expect(shouldUseEmbeddedLayout('?url=track&embedded=1')).toBeTrue();
		expect(shouldUseEmbeddedLayout('?url=track')).toBeFalse();
		expect(shouldUseEmbeddedLayout('?embedded=0')).toBeFalse();
	});
});

describe('output format from the link', () => {
	test('reads a valid output format from a userscript deep link', () => {
		expect(readRequestedOutputFormat('?outputFormat=flac')).toBe('flac');
		expect(readRequestedOutputFormat('?outputFormat=invalid')).toBeNull();
	});
});

describe('browser mode from the link', () => {
	test('reads a valid browser mode from a userscript deep link', () => {
		expect(readRequestedBrowserMode('?browserMode=xvfb')).toBe('xvfb');
		expect(readRequestedBrowserMode('?browserMode=invalid')).toBeNull();
	});
});

describe('browser-mode capabilities', () => {
	test('accepts the browser modes advertised by a Linux server', () => {
		expect(
			parseAvailableBrowserModes({
				browserModes: ['headless', 'xvfb', 'headed'],
			}),
		).toEqual(['headless', 'xvfb', 'headed']);
	});

	test('falls back to portable modes for an invalid response', () => {
		expect(parseAvailableBrowserModes(null)).toEqual(['headless', 'headed']);
		expect(parseAvailableBrowserModes({ browserModes: ['invalid'] })).toEqual([
			'headless',
			'headed',
		]);
	});
});

describe('browser-view capability', () => {
	test('accepts an HTTP browser viewer URL', () => {
		expect(
			parseBrowserViewUrl({
				browserViewUrl: 'http://192.168.178.57:6080/vnc.html?autoconnect=true',
			}),
		).toBe('http://192.168.178.57:6080/vnc.html?autoconnect=true');
	});

	test('uses the Web UI hostname for a host template', () => {
		const capability = {
			browserViewUrl: 'http://{host}:6080/vnc.html?autoconnect=true',
		};
		expect(parseBrowserViewUrl(capability, '192.168.178.57')).toBe(
			'http://192.168.178.57:6080/vnc.html?autoconnect=true',
		);
		expect(parseBrowserViewUrl(capability, 'homelan')).toBe(
			'http://homelan:6080/vnc.html?autoconnect=true',
		);
		expect(parseBrowserViewUrl(capability, 'fd7a:115c:a1e0::1')).toBe(
			'http://[fd7a:115c:a1e0::1]:6080/vnc.html?autoconnect=true',
		);
	});

	test('rejects invalid and executable URLs', () => {
		expect(
			parseBrowserViewUrl({ browserViewUrl: 'javascript:alert(1)' }),
		).toBeNull();
		expect(parseBrowserViewUrl({ browserViewUrl: 'not a URL' })).toBeNull();
	});
});
