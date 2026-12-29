import { useRef, useState } from 'react';
import type {
	PlaylistResponse,
	SearchResponse,
	SearchResult,
} from '../../../src/types';
import { API_BASE, errorMessage, readAnswer } from './apiBase';
import { appendSearchResults } from './trackSearch';

export interface SearchState {
	/** A new one for every search and every time a playlist loads. */
	id: number;
	query: string;
	results: SearchResult[];
	nextOffset: number | null;
	/** Set when the results are a playlist's tracks. */
	playlist?: Omit<PlaylistResponse, 'results'>;
}

/** The search or playlist shown under the link field. */
export function useTrackSearch(setError: (message: string | null) => void) {
	const [search, setSearch] = useState<SearchState | null>(null);
	const [searchLoading, setSearchLoading] = useState<'new' | 'more' | null>(
		null,
	);
	/** Counts searches and playlist loads; only the latest may show its results. */
	const searchRequestRef = useRef(0);

	/** Lists a playlist's tracks where search results go, to pick one. */
	const showPlaylist = async (url: string, query: string) => {
		const request = ++searchRequestRef.current;
		const current = () => searchRequestRef.current === request;
		setSearchLoading('new');
		setError(null);
		try {
			const { results, ...playlist } = await readAnswer<PlaylistResponse>(
				await fetch(`${API_BASE}/api/playlist?${new URLSearchParams({ url })}`),
				'Could not load the playlist.',
			);
			if (!current()) return;
			// Keep the link that worked: a private playlist's own one lacks its secret.
			setSearch({
				id: request,
				query,
				results,
				nextOffset: null,
				playlist: { ...playlist, url },
			});
		} catch (err) {
			if (current()) setError(errorMessage(err));
		} finally {
			if (current()) setSearchLoading(null);
		}
	};

	const runSearch = async (query: string, offset = 0) => {
		// More results belong to the search shown; a new search replaces it.
		const request =
			offset > 0 ? searchRequestRef.current : ++searchRequestRef.current;
		const current = () => searchRequestRef.current === request;
		setSearchLoading(offset > 0 ? 'more' : 'new');
		setError(null);

		try {
			const params = new URLSearchParams({ q: query, offset: String(offset) });
			const page = await readAnswer<SearchResponse>(
				await fetch(`${API_BASE}/api/search?${params}`),
				'The search failed. Try again.',
			);
			if (!current()) return;
			setSearch((prev) => {
				if (offset > 0) {
					// The search was cleared while more results loaded.
					if (!prev || prev.query !== query) return prev;
					return {
						...prev,
						results: appendSearchResults(prev.results, page.results),
						nextOffset: page.nextOffset,
					};
				}
				return {
					id: request,
					query,
					results: page.results,
					nextOffset: page.nextOffset,
				};
			});
		} catch (err) {
			if (current()) setError(errorMessage(err));
		} finally {
			if (current()) setSearchLoading(null);
		}
	};

	const loadMoreSearchResults = () => {
		if (search && search.nextOffset !== null) {
			void runSearch(search.query, search.nextOffset);
		}
	};

	/** Drops a search still loading, so it cannot replace what is shown. */
	const stopSearch = () => {
		searchRequestRef.current++;
		setSearchLoading(null);
	};

	const clearSearch = () => {
		stopSearch();
		setSearch(null);
	};

	return {
		search,
		searchLoading,
		showPlaylist,
		runSearch,
		loadMoreSearchResults,
		stopSearch,
		clearSearch,
	};
}
