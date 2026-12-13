import { describe, expect, test } from 'bun:test';
import { parseSettingsUpdate, settingsView } from './serverSettings';

describe('settingsView', () => {
	test('never sends a proxy back, only whether it is set', () => {
		const view = settingsView({
			SC_API_PROXY: 'http://user:secret@host:1',
			SC_COMMENT: ' Nice ',
		});
		expect(view.find((v) => v.key === 'SC_API_PROXY')).toEqual({
			key: 'SC_API_PROXY',
			value: null,
			set: true,
		});
		expect(view.find((v) => v.key === 'SC_COMMENT')?.value).toBe('Nice');
	});

	test('reads switches the way the server does', () => {
		const value = (env: Record<string, string>, key: string) =>
			settingsView(env).find((v) => v.key === key)?.value;
		// Off unless true or 1, as getGpuWorkaroundArgs reads it.
		expect(
			value({ SC_GATE_DL_DISABLE_GPU: 'yes' }, 'SC_GATE_DL_DISABLE_GPU'),
		).toBe(false);
		expect(
			value({ SC_GATE_DL_DISABLE_GPU: '1' }, 'SC_GATE_DL_DISABLE_GPU'),
		).toBe(true);
		// History is on until turned off.
		expect(value({}, 'SC_GATE_DL_KEEP_HISTORY')).toBe(true);
		expect(
			value({ SC_GATE_DL_KEEP_HISTORY: 'off' }, 'SC_GATE_DL_KEEP_HISTORY'),
		).toBe(false);
	});
});

describe('parseSettingsUpdate', () => {
	test('turns a save into .env values', () => {
		expect(
			parseSettingsUpdate({
				SC_COMMENT: ' Great track! ',
				SC_GATE_DL_DISABLE_GPU: true,
				SC_GATE_DL_KEEP_HISTORY: false,
				SC_API_PROXY: null,
				CLOAKBROWSER_PROXY: '',
				SC_GATE_DL_BITRATE: '256',
			}),
		).toEqual({
			values: {
				SC_COMMENT: 'Great track!',
				SC_GATE_DL_DISABLE_GPU: 'true',
				SC_GATE_DL_KEEP_HISTORY: 'false',
				CLOAKBROWSER_PROXY: '',
				SC_GATE_DL_BITRATE: '256',
			},
		});
	});

	test.each([
		[{ SC_GATE_DL_LIBRARY_DIR: '/etc' }, 'not a setting'],
		[{ SC_COMMENT: 'x' }, 'at least 2'],
		[{ GATE_EMAIL: 'nope' }, 'Email'],
		[{ SC_API_PROXY: 'host:8080' }, 'http://'],
		[{ SC_GATE_DL_BITRATE: '500' }, '64 to 320'],
		[{ GATE_NAME: 'a\nB=1' }, 'one line'],
		[{ GATE_NAME: 'a\\$HOME' }, 'one line'],
		[{ SC_GATE_DL_DISABLE_GPU: 'true' }, 'true or false'],
	])('refuses %j', (input, message) => {
		const result = parseSettingsUpdate(input);
		expect('error' in result && result.error).toContain(message);
	});
});
