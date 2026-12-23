import type {
	HistoryEntry,
	HistoryStatus,
	SettingField,
	SettingValue,
} from '../../../src/types';

export type SoundcloudLogin = 'valid' | 'missing' | 'invalid' | 'unverifiable';
export type SpotifyLogin = 'present' | 'missing' | 'invalid' | 'expired';
export type LoginProvider = 'soundcloud' | 'feed' | 'spotify';

export const LOGIN_NAMES: Record<LoginProvider, string> = {
	soundcloud: 'SoundCloud',
	feed: 'SoundCloud feed',
	spotify: 'Spotify',
};

/** `GET /api/logins`. */
export interface Logins {
	soundcloud: SoundcloudLogin;
	spotify: SpotifyLogin;
	/** The user's own SoundCloud account and its name. */
	feed: SoundcloudLogin;
	feedAccount: string | null;
	signingIn: LoginProvider | null;
	last: { provider: LoginProvider; ok: boolean; message: string } | null;
	warning: string | null;
}

/** How a login state reads in Settings → Accounts. */
export function loginView(state: SoundcloudLogin | SpotifyLogin): {
	label: string;
	ok: boolean;
} {
	switch (state) {
		case 'valid':
		case 'present':
			return { label: 'Signed in', ok: true };
		case 'missing':
			return { label: 'Not signed in', ok: false };
		case 'expired':
			return { label: 'The login has expired', ok: false };
		case 'unverifiable':
			return { label: 'Could not check the login', ok: false };
		default:
			return { label: 'The login no longer works', ok: false };
	}
}

/** What Settings edits: text, a switch, or a proxy that is kept, replaced or removed. */
export type SettingDraft = Record<string, string | boolean | null>;

export function draftFromValues(values: SettingValue[]): SettingDraft {
	return Object.fromEntries(values.map(({ key, value }) => [key, value]));
}

/**
 * The fields that differ from what the server has. A proxy is null until
 * something is typed, so leaving it alone keeps it; '' removes it.
 */
export function settingChanges(
	fields: SettingField[],
	values: SettingValue[],
	draft: SettingDraft,
): Record<string, string | boolean> {
	const saved = new Map(values.map((value) => [value.key, value]));
	const changes: Record<string, string | boolean> = {};
	for (const field of fields) {
		const next = draft[field.key];
		if (next === null || next === undefined) continue;
		const current = saved.get(field.key);
		if (field.kind === 'proxy') {
			if (next === '' && !current?.set) continue;
			changes[field.key] = next;
			continue;
		}
		const before = current?.value ?? (field.kind === 'switch' ? false : '');
		const after = typeof next === 'string' ? next.trim() : next;
		if (after !== before) changes[field.key] = after;
	}
	return changes;
}

export const HISTORY_STATUS_LABELS: Record<HistoryStatus, string> = {
	ready: 'Downloaded',
	error: 'Failed',
	cancelled: 'Cancelled',
};

export function filterHistory(
	entries: HistoryEntry[],
	query: string,
	status: HistoryStatus | 'all',
): HistoryEntry[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	return entries.filter((entry) => {
		if (status !== 'all' && entry.status !== status) return false;
		const text =
			`${entry.title ?? ''} ${entry.artist ?? ''} ${entry.soundcloudUrl}`.toLowerCase();
		return words.every((word) => text.includes(word));
	});
}

/** "Today, 14:05", "Yesterday, 09:12" or a date, in the browser's locale. */
export function formatFinishedAt(iso: string, now = new Date()): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return '';
	const time = date.toLocaleTimeString(undefined, {
		hour: '2-digit',
		minute: '2-digit',
	});
	const day = (value: Date) =>
		new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
	const days = Math.round((day(now) - day(date)) / 86_400_000);
	if (days === 0) return `Today, ${time}`;
	if (days === 1) return `Yesterday, ${time}`;
	return date.toLocaleDateString(undefined, {
		day: 'numeric',
		month: 'short',
		year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
	});
}

/** `POST /api/soundcloud/cleanup` and `/api/job/:id/soundcloud-cleanup`. */
export interface CleanupResult {
	unfollowed: number;
	unliked: number;
	deletedComments: number;
	deletedReposts: number;
	failed?: number;
	firstError?: string | null;
	/** One track's cleanup did not know whom its gate followed. */
	unfollowsSkipped?: boolean;
}

function counted(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`;
}

/** "2 unfollows, 1 unlike", or null when nothing was removed. */
export function cleanupSummary(result: CleanupResult): string | null {
	const parts: string[] = [];
	if (result.unfollowed > 0) {
		parts.push(counted(result.unfollowed, 'unfollow', 'unfollows'));
	}
	if (result.unliked > 0) {
		parts.push(counted(result.unliked, 'unlike', 'unlikes'));
	}
	if (result.deletedComments > 0) {
		parts.push(
			counted(result.deletedComments, 'comment deleted', 'comments deleted'),
		);
	}
	if (result.deletedReposts > 0) {
		parts.push(
			counted(result.deletedReposts, 'repost deleted', 'reposts deleted'),
		);
	}
	return parts.length > 0 ? parts.join(', ') : null;
}
