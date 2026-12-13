import { expect, test } from 'bun:test';
import { addGateFollows } from './gateFollows';

const read = (ids: number[], accountId = '1') => ({
	accountId,
	ids: new Set(ids),
});

test('a retry keeps the failed attempt’s follows but not the user’s in between', () => {
	// The first attempt follows 7, then fails; the user follows 9; the retry follows 8.
	const first = addGateFollows(undefined, read([5]), read([5, 7]));
	const retry = addGateFollows(first, read([5, 7, 9]), read([5, 7, 9, 8]));
	expect(retry).toEqual({ accountId: '1', followed: new Set([7, 8]) });
});

test('an attempt that could not read its followings makes the record unknown', () => {
	const first = addGateFollows(undefined, read([5]), null);
	expect(first).toEqual({ accountId: '1', followed: null });
	expect(addGateFollows(first, read([5]), read([5, 8])).followed).toBeNull();
});

test('a retry on another account makes the record unknown', () => {
	const first = addGateFollows(undefined, read([5]), read([5, 7]));
	expect(addGateFollows(first, read([], '2'), read([8], '2'))).toEqual({
		accountId: '1',
		followed: null,
	});
});
