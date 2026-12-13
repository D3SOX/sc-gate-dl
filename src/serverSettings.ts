import { outputBitrateFromEnv } from './audioProcessor';
import { formatEnvValue } from './envFile';
import type { SettingField, SettingValue } from './types';

/**
 * The `.env` settings the Web UI can change. Logins are not here (Accounts
 * signs in and saves them), and neither is `SC_GATE_DL_LIBRARY_DIR`: it
 * would let anyone with the Web UI choose where the server writes files.
 */

export const SETTING_FIELDS: SettingField[] = [
	{
		key: 'GATE_NAME',
		group: 'gate',
		label: 'Name',
		kind: 'text',
		hint: 'Typed into gates that ask for a name.',
		placeholder: 'Alex',
	},
	{
		key: 'GATE_EMAIL',
		group: 'gate',
		label: 'Email',
		kind: 'email',
		hint: 'Typed into gates that ask for an email.',
		placeholder: 'you@example.com',
	},
	{
		key: 'SC_COMMENT',
		group: 'gate',
		label: 'SoundCloud comment',
		kind: 'text',
		hint: 'Posted when a gate asks for a comment. At least 2 characters.',
		placeholder: 'Great track!',
		required: true,
	},
	{
		key: 'INSTAGRAM_HANDLE',
		group: 'handles',
		label: 'Instagram',
		kind: 'text',
		placeholder: 'name',
	},
	{
		key: 'TIKTOK_HANDLE',
		group: 'handles',
		label: 'TikTok',
		kind: 'text',
		placeholder: 'name',
	},
	{ key: 'X_HANDLE', group: 'handles', label: 'X', kind: 'text' },
	{ key: 'YOUTUBE_HANDLE', group: 'handles', label: 'YouTube', kind: 'text' },
	{
		key: 'SC_GATE_DL_BITRATE',
		group: 'audio',
		label: 'Bitrate (kbps)',
		kind: 'bitrate',
		hint: 'MP3 and AAC bitrate for lossless sources, 64 to 320. Lossy sources keep their own bitrate, up to this value.',
		placeholder: '320',
	},
	{
		key: 'SC_API_PROXY',
		group: 'network',
		label: 'SoundCloud API proxy',
		kind: 'proxy',
		hint: 'For likes, reposts and comments when SoundCloud blocks this IP.',
		placeholder: 'http://user:pass@host:port',
	},
	{
		key: 'CLOAKBROWSER_PROXY',
		group: 'network',
		label: 'Gate browser proxy',
		kind: 'proxy',
		hint: 'The gate browser connects through it.',
		placeholder: 'http://user:pass@host:port',
	},
	{
		key: 'SC_GATE_DL_DISABLE_GPU',
		group: 'network',
		label: 'Turn off the gate browser’s GPU',
		kind: 'switch',
		hint: 'Try it when the browser shows blank pages or crashes. Takes effect for the next browser.',
	},
	{
		key: 'SC_GATE_DL_KEEP_HISTORY',
		group: 'history',
		label: 'Keep a download history',
		kind: 'switch',
		hint: 'Lists finished, failed and cancelled downloads in History.',
		defaultOn: true,
	},
];

const FIELDS = new Map(SETTING_FIELDS.map((field) => [field.key, field]));

type Env = Record<string, string | undefined>;

/**
 * Reads a switch the way the code that uses it does: an on-by-default switch
 * is off only for 0, false, no or off, any other only on for true or 1.
 */
export function switchIsOn(
	field: Pick<SettingField, 'defaultOn'>,
	raw: string | undefined,
): boolean {
	const value = raw?.trim().toLowerCase() ?? '';
	if (field.defaultOn) return !['0', 'false', 'no', 'off'].includes(value);
	return value === 'true' || value === '1';
}

export function settingsView(env: Env): SettingValue[] {
	return SETTING_FIELDS.map((field) => {
		const raw = env[field.key]?.trim() ?? '';
		if (field.kind === 'switch') {
			return { key: field.key, value: switchIsOn(field, raw), set: raw !== '' };
		}
		if (field.kind === 'proxy') {
			return { key: field.key, value: null, set: raw !== '' };
		}
		return { key: field.key, value: raw, set: raw !== '' };
	});
}

/**
 * Checks a save and turns it into `.env` values; an empty string clears a
 * key. Unknown keys and bad values reject the whole save. A proxy sent as
 * null keeps its value.
 */
export function parseSettingsUpdate(
	input: unknown,
): { values: Record<string, string> } | { error: string } {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		return { error: 'Send the settings as an object.' };
	}
	const values: Record<string, string> = {};
	for (const [key, raw] of Object.entries(input)) {
		const field = FIELDS.get(key);
		if (!field) return { error: `${key} is not a setting the Web UI changes.` };
		if (raw === null && field.kind === 'proxy') continue;
		if (field.kind === 'switch') {
			if (typeof raw !== 'boolean') {
				return { error: `${field.label}: send true or false.` };
			}
			values[key] = raw ? 'true' : 'false';
			continue;
		}
		if (typeof raw !== 'string') return { error: `${field.label}: send text.` };
		const value = raw.trim();
		if (/[\r\n]/.test(value) || formatEnvValue(value) === null) {
			return {
				error: `${field.label}: use one line, and not \\$ or all three kinds of quotes.`,
			};
		}
		if (field.required && value.length < 2) {
			return { error: `${field.label} needs at least 2 characters.` };
		}
		if (
			field.kind === 'email' &&
			value &&
			!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
		) {
			return {
				error: `${field.label}: enter an address like you@example.com.`,
			};
		}
		if (
			field.kind === 'proxy' &&
			value &&
			!/^(https?|socks5h?):\/\/\S+$/i.test(value)
		) {
			return {
				error: `${field.label}: start it with http://, https:// or socks5://.`,
			};
		}
		if (field.kind === 'bitrate' && value) {
			try {
				outputBitrateFromEnv(value);
			} catch {
				return { error: `${field.label}: a whole number from 64 to 320.` };
			}
		}
		values[key] = value;
	}
	return { values };
}
