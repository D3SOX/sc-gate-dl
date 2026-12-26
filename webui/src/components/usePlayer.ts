import { useState } from 'react';
import type { SearchResult } from '../../../src/types';
import { readStorage, writeStorage } from './storage';

const VOLUME_STORAGE_KEY = 'sc-gate-dl-volume';

export type TrackPlayer = ReturnType<typeof usePlayer>;

/** What the page plays. The [Player] bar owns the audio and reports back. */
export function usePlayer() {
	/** The tracks of the list something was played from, and the one playing. */
	const [queue, setQueue] = useState<{
		tracks: SearchResult[];
		index: number;
	} | null>(null);
	const [paused, setPaused] = useState(false);
	/** In percent. */
	const [volume, setVolume] = useState(() =>
		Number(readStorage(VOLUME_STORAGE_KEY) ?? 50),
	);

	const hasNext = queue !== null && queue.index < queue.tracks.length - 1;
	const hasPrevious = queue !== null && queue.index > 0;

	const skip = (by: 1 | -1) => {
		if (!queue || !(by > 0 ? hasNext : hasPrevious)) return;
		setQueue({ ...queue, index: queue.index + by });
		setPaused(false);
	};

	return {
		track: queue?.tracks[queue.index] ?? null,
		hasNext,
		hasPrevious,
		paused,
		setPaused,
		volume,
		setVolume: (percent: number) => {
			setVolume(percent);
			writeStorage(VOLUME_STORAGE_KEY, String(percent));
		},
		/** Plays [track], one of [list], and then what follows it there. */
		play: (track: SearchResult, list: SearchResult[]) => {
			const tracks = list.filter(({ playback }) => playback !== 'none');
			setQueue({ tracks, index: tracks.indexOf(track) });
			setPaused(false);
		},
		next: () => skip(1),
		previous: () => skip(-1),
		close: () => setQueue(null),
	};
}
