import { describe, expect, test } from 'bun:test';
import type { HistoryEntry, SettingField } from '../../../src/types';
import { cleanupSummary, filterHistory, settingChanges } from './serverTools';

describe('settingChanges', () => {
	const fields: SettingField[] = [
		{ key: 'SC_COMMENT', group: 'gate', label: 'Comment', kind: 'text' },
		{ key: 'SC_API_PROXY', group: 'network', label: 'Proxy', kind: 'proxy' },
		{ key: 'GPU', group: 'network', label: 'GPU', kind: 'switch' },
	];
	const values = [
		{ key: 'SC_COMMENT', value: 'Nice', set: true },
		{ key: 'SC_API_PROXY', value: null, set: true },
		{ key: 'GPU', value: false, set: false },
	];

	test('sends only what changed, and keeps a proxy nobody touched', () => {
		expect(
			settingChanges(fields, values, {
				SC_COMMENT: 'Nice ',
				SC_API_PROXY: null,
				GPU: true,
			}),
		).toEqual({ GPU: true });
	});

	test('replaces or removes a saved proxy', () => {
		expect(
			settingChanges(fields, values, { SC_API_PROXY: 'http://h:1' }),
		).toEqual({ SC_API_PROXY: 'http://h:1' });
		expect(settingChanges(fields, values, { SC_API_PROXY: '' })).toEqual({
			SC_API_PROXY: '',
		});
	});
});

test('filterHistory matches every word and the status', () => {
	const entry = (id: string, status: HistoryEntry['status']) =>
		({
			id,
			soundcloudUrl: `https://soundcloud.com/x/${id}`,
			title: `Deep ${id}`,
			artist: 'Artist',
			artworkUrl: null,
			status,
			error: null,
			finishedAt: '2026-12-13T10:00:00.000Z',
		}) satisfies HistoryEntry;
	const entries = [entry('one', 'ready'), entry('two', 'error')];
	expect(filterHistory(entries, 'deep artist', 'all')).toHaveLength(2);
	expect(filterHistory(entries, 'two', 'all').map((e) => e.id)).toEqual([
		'two',
	]);
	expect(filterHistory(entries, '', 'ready').map((e) => e.id)).toEqual(['one']);
});

test('cleanupSummary names only what was removed', () => {
	expect(
		cleanupSummary({
			unfollowed: 2,
			unliked: 1,
			deletedComments: 0,
			deletedReposts: 1,
			failed: 0,
			firstError: null,
		}),
	).toBe('2 unfollows, 1 unlike, 1 repost deleted');
	expect(
		cleanupSummary({
			unfollowed: 0,
			unliked: 0,
			deletedComments: 0,
			deletedReposts: 0,
			failed: 0,
			firstError: null,
		}),
	).toBeNull();
});
