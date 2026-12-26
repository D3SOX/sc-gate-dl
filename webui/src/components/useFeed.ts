import { useCallback, useRef, useState } from 'react';
import type { FeedItem, FeedResponse } from '../../../src/types';
import { API_BASE, errorMessage, readAnswer } from './apiBase';
import { appendSearchResults } from './trackSearch';

interface FeedState {
	/** Null until the first page loaded. */
	items: FeedItem[] | null;
	nextCursor: string | null;
	loading: 'new' | 'more' | null;
	error: string | null;
	/** Nobody is signed in, or SoundCloud no longer accepts the sign-in. */
	signIn: 'missing' | 'expired' | null;
}

const EMPTY_FEED: FeedState = {
	items: null,
	nextCursor: null,
	loading: null,
	error: null,
	signIn: null,
};

export type Feed = ReturnType<typeof useFeed>;

/** The feed of the user's own account, page by page. */
export function useFeed() {
	const [feed, setFeed] = useState(EMPTY_FEED);
	/** Counts loads; a refresh starts over, so an older page no longer fits. */
	const latestRef = useRef(0);
	/** What the last load asked for, to try the same again. */
	const cursorRef = useRef<string | null>(null);

	const load = useCallback(async (cursor: string | null, limit?: number) => {
		const request = ++latestRef.current;
		cursorRef.current = cursor;
		setFeed((prev) => ({
			...prev,
			loading: cursor ? 'more' : 'new',
			error: null,
		}));
		let status = 0;
		try {
			const params = new URLSearchParams({
				...(cursor && { cursor }),
				...(limit && { limit: String(limit) }),
			});
			const response = await fetch(`${API_BASE}/api/feed?${params}`);
			status = response.status;
			const page = await readAnswer<FeedResponse>(
				response,
				'The server could not load the feed.',
			);
			if (request !== latestRef.current) return;
			setFeed((prev) => ({
				...EMPTY_FEED,
				items: appendSearchResults(
					cursor ? (prev.items ?? []) : [],
					page.results,
				),
				nextCursor: page.nextCursor,
			}));
		} catch (error) {
			if (request !== latestRef.current) return;
			if (status === 409) {
				setFeed({ ...EMPTY_FEED, signIn: 'missing' });
				return;
			}
			setFeed((prev) => ({
				...prev,
				loading: null,
				error: errorMessage(error),
				signIn: status === 401 ? 'expired' : null,
			}));
		}
	}, []);

	return {
		...feed,
		refresh: useCallback(() => load(null), [load]),
		retry: useCallback(() => load(cursorRef.current), [load]),
		/** Forgets another account's feed. The section loads the new one once it shows. */
		reset: useCallback(() => {
			latestRef.current++;
			setFeed(EMPTY_FEED);
		}, []),
		loadMore: useCallback(
			(limit?: number) => load(feed.nextCursor, limit),
			[load, feed.nextCursor],
		),
	};
}
