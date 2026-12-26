import { useCallback, useEffect, useState } from 'react';
import type { SearchResult } from '../../../src/types';
import {
	extendPositions,
	type FeedPositions,
	feedPositionOf,
	parsePositions,
} from './feedPosition';
import { readStorage, writeStorage } from './storage';

const STORAGE_KEY = 'sc-gate-dl-feed-positions';

/** Remembers how far up and down the feed the user played, in this browser. */
export function useFeedPositions(playing: SearchResult | null) {
	const [positions, setPositions] = useState(() =>
		parsePositions(readStorage(STORAGE_KEY)),
	);

	useEffect(() => {
		const played = playing && feedPositionOf(playing);
		if (played) setPositions((prev) => extendPositions(prev, played));
	}, [playing]);

	useEffect(() => {
		writeStorage(STORAGE_KEY, JSON.stringify(positions));
	}, [positions]);

	return {
		positions,
		forgetPosition: useCallback(
			(end: keyof FeedPositions) =>
				setPositions((prev) => ({ ...prev, [end]: null })),
			[],
		),
	};
}
