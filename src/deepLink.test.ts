import { describe, expect, test } from 'bun:test';
import {
	parseAvailableBrowserModes,
	parseBrowserViewUrl,
	parseOutdatedServer,
	parseReviewTags,
	readRequestedBrowserMode,
	readRequestedOutputFormat,
	readStoredBrowserMode,
	readStoredOutputFormat,
	shouldAutoStartDeepLink,
	shouldUseEmbeddedLayout,
} from '../webui/src/components/deepLink';

describe('deep-link startup predicate', () => {
	test('waits for browser-mode hydration', () => {
		const queryUrl = 'https://soundcloud.com/artist/track';
		expect(shouldAutoStartDeepLink(false, false, queryUrl)).toBeFalse();
		expect(shouldAutoStartDeepLink(true, false, queryUrl)).toBeTrue();
	});

	test('does not restart an already-started deep link', () => {
		expect(
			shouldAutoStartDeepLink(
				true,
				true,
				'https://soundcloud.com/artist/track',
			),
		).toBeFalse();
	});

	test('requires a query URL', () => {
		expect(shouldAutoStartDeepLink(true, false, null)).toBeFalse();
	});
});

describe('embedded layout query parameter', () => {
	test('enables the compact layout only for embedded=1', () => {
		expect(shouldUseEmbeddedLayout('?url=track&embedded=1')).toBeTrue();
		expect(shouldUseEmbeddedLayout('?url=track')).toBeFalse();
		expect(shouldUseEmbeddedLayout('?embedded=0')).toBeFalse();
	});
});

describe('output-format preference hydration', () => {
	test('reads a valid output format from a userscript deep link', () => {
		expect(readRequestedOutputFormat('?outputFormat=flac')).toBe('flac');
		expect(readRequestedOutputFormat('?outputFormat=invalid')).toBeNull();
	});

	test('reads stored formats through the same helper used by the UI', () => {
		const storage = { getItem: () => 'original' };
		expect(readStoredOutputFormat(storage, 'output-format')).toBe('original');
	});

	test('ignores invalid stored formats', () => {
		const storage = { getItem: () => 'mp3' };
		expect(readStoredOutputFormat(storage, 'output-format')).toBeNull();
	});
});

describe('browser-mode preference hydration', () => {
	test('reads a valid browser mode from a userscript deep link', () => {
		expect(readRequestedBrowserMode('?browserMode=xvfb')).toBe('xvfb');
		expect(readRequestedBrowserMode('?browserMode=invalid')).toBeNull();
	});
	test('reads stored Xvfb through the same helper used by the UI', () => {
		const storage = { getItem: () => 'xvfb' };
		expect(readStoredBrowserMode(storage, 'browser-mode')).toBe('xvfb');
	});

	test('ignores invalid stored modes', () => {
		const storage = { getItem: () => 'invalid' };
		expect(readStoredBrowserMode(storage, 'browser-mode')).toBeNull();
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

describe('output format and review settings', () => {
	test('accepts M4A/AAC from a deep link and storage', () => {
		expect(readRequestedOutputFormat('?outputFormat=m4a-aac')).toBe('m4a-aac');
		expect(readStoredOutputFormat({ getItem: () => 'm4a-aac' }, 'key')).toBe(
			'm4a-aac',
		);
	});

	test('reviews tags unless the server turns it off', () => {
		expect(parseReviewTags({ reviewTags: false })).toBeFalse();
		expect(parseReviewTags({ reviewTags: true })).toBeTrue();
		expect(parseReviewTags({})).toBeTrue();
		expect(parseReviewTags(null)).toBeTrue();
	});
});

describe('outdated server notice', () => {
	test('returns both versions when the server is outdated', () => {
		expect(
			parseOutdatedServer({
				version: '1.0.0',
				latestVersion: '1.1.0',
				releaseUrl: 'https://github.com/D3SOX/sc-gate-dl/releases/tag/v1.1.0',
				outdated: true,
			}),
		).toEqual({
			version: '1.0.0',
			latestVersion: '1.1.0',
			releaseUrl: 'https://github.com/D3SOX/sc-gate-dl/releases/tag/v1.1.0',
		});
	});

	test('ignores up-to-date and malformed responses', () => {
		expect(
			parseOutdatedServer({
				version: '1.0.0',
				latestVersion: '1.0.0',
				outdated: false,
			}),
		).toBeNull();
		expect(
			parseOutdatedServer({
				version: null,
				latestVersion: '1.1.0',
				outdated: true,
			}),
		).toBeNull();
		expect(parseOutdatedServer(null)).toBeNull();
	});
});
