/// <reference types="bun" />

import { describe, expect, test } from 'bun:test';
import {
	shouldActivateBrowserView,
	shouldAutoCloseBrowserView,
} from './jobState';

describe('remote browser lifecycle', () => {
	test('only activates after a visible headed browser reports ready', () => {
		expect(
			shouldActivateBrowserView(
				'headed',
				{ browserActive: true },
				'http://pi:6080/vnc.html',
			),
		).toBeTrue();
		expect(
			shouldActivateBrowserView(
				'headed',
				{ browserActive: false },
				'http://pi:6080/vnc.html',
			),
		).toBeFalse();
		expect(
			shouldActivateBrowserView(
				'xvfb',
				{ browserActive: true },
				'http://pi:6080/vnc.html',
			),
		).toBeFalse();
	});

	test('auto-closes once when the file download begins', () => {
		expect(shouldAutoCloseBrowserView('handling_gates', false)).toBeFalse();
		expect(shouldAutoCloseBrowserView('downloading', false)).toBeTrue();
		expect(shouldAutoCloseBrowserView('downloading', true)).toBeFalse();
	});
});
