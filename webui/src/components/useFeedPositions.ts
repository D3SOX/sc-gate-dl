import { useCallback, useEffect, useState } from 'react';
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

	useEffect(() => {
		writeStorage(STORAGE_KEY, JSON.stringify(positions));
	}, [positions]);

	/** Starts from what is stored, which another tab may have changed. */
	const update = useCallback(
		(change: (positions: FeedPositions) => FeedPositions) => {
			const stored = readStorage(STORAGE_KEY);
			setPositions((prev) => change(stored ? parsePositions(stored) : prev));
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
