import { useCallback, useRef, useState } from 'react';
import type { SearchResult } from '../../../src/types';
import {
	extendPositions,
	type FeedPositions,
	feedPositionOf,
	NO_POSITIONS,
	parsePositions,
} from './feedPosition';
import { readStorage, writeStorage } from './storage';

const STORAGE_KEY = 'sc-gate-dl-feed-positions';

/** Remembers how far up and down the feed the user played, in this browser. */
export function useFeedPositions() {
	const [positions, setPositions] = useState(() =>
		parsePositions(readStorage(STORAGE_KEY)),
	);

	/** For when storage is blocked. */
	const latestRef = useRef(positions);

	/**
	 * Starts from what is stored, which another tab may have changed, and stores
	 * the result at once, so the other tab does not start from an old state.
	 */
	const update = useCallback(
		(change: (positions: FeedPositions) => FeedPositions) => {
			const stored = readStorage(STORAGE_KEY);
			const next = change(stored ? parsePositions(stored) : latestRef.current);
			latestRef.current = next;
			writeStorage(STORAGE_KEY, JSON.stringify(next));
			setPositions(next);
		},
		[],
	);

	return {
		positions,
		recordPlayed: useCallback(
			(track: SearchResult) => {
				const played = feedPositionOf(track);
				if (played) update((prev) => extendPositions(prev, played));
			},
			[update],
		),
		forgetPosition: useCallback(
			(end: keyof FeedPositions) =>
				update((prev) => ({ ...prev, [end]: null })),
			[update],
		),
		/** For when the account is gone whose feed they belong to. */
		forgetAllPositions: useCallback(() => update(() => NO_POSITIONS), [update]),
	};
}
