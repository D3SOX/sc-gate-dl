import { ChevronDown, Music2, X } from 'lucide-react';
import { useState } from 'react';
import type { SearchResult } from '../../../src/types';
import { API_BASE } from './apiBase';
import { PlaylistBatch } from './PlaylistBatch';
import type { ServerOptions } from './serverOptions';
import {
	formatDuration,
	SEARCH_SOURCE_LABELS,
	searchThumbnailUrl,
} from './trackSearch';
import type { SearchState } from './useTrackSearch';

/** Placeholder rows while the first results load. */
export function SearchPlaceholder() {
	return (
		<ul className="search-result-list is-loading" aria-hidden="true">
			{[62, 44, 70, 52, 58].map((width) => (
				<li key={width}>
					<span className="search-result">
						<span className="search-result-artwork" />
						<span className="search-result-info">
							<span className="skeleton" style={{ width: `${width}%` }} />
							<span className="skeleton" style={{ width: '24%' }} />
						</span>
					</span>
				</li>
			))}
		</ul>
	);
}

/** Tracks to pick from; a playlist's can also be downloaded together. */
export function SearchResults({
	search,
	searchLoading,
	isLoading,
	options,
	onPick,
	onLoadMore,
	onClear,
	onBatchStarted,
}: {
	search: SearchState;
	searchLoading: 'new' | 'more' | null;
	isLoading: boolean;
	options: ServerOptions;
	onPick: (result: SearchResult) => void;
	onLoadMore: () => void;
	onClear: () => void;
	onBatchStarted: (stillShown: boolean) => void;
}) {
	const { playlist } = search;
	const [selected, setSelected] = useState<ReadonlySet<number>>(
		() =>
			new Set(
				search.results
					.filter((result) => !result.downloaded)
					.map((result) => result.id),
			),
	);
	const allSelected = selected.size === search.results.length;
	const toggle = (id: number) =>
		setSelected((prev) => {
			const next = new Set(prev);
			if (!next.delete(id)) next.add(id);
			return next;
		});

	return (
		<section className="search-results" aria-label="Search results">
			<div className="search-results-header">
				{search.playlist ? (
					<div>
						<h2 className="step-heading search-results-heading">
							{search.playlist.title}
						</h2>
						<p className="field-hint">
							{[
								search.playlist.uploader,
								`${search.playlist.trackCount} track${search.playlist.trackCount === 1 ? '' : 's'}`,
								search.playlist.trackCount > search.results.length
									? `${search.playlist.trackCount - search.results.length} not available`
									: null,
							]
								.filter(Boolean)
								.join(' · ')}
						</p>
					</div>
				) : (
					<h2 className="step-heading search-results-heading">
						{search.results.length > 0
							? `Results for “${search.query}”`
							: `No tracks found for “${search.query}”`}
					</h2>
				)}
				<button
					type="button"
					className="btn-text"
					disabled={isLoading}
					onClick={onClear}
				>
					<X />
					Clear
				</button>
			</div>
			{playlist && search.results.length > 0 ? (
				<PlaylistBatch
					playlistUrl={playlist.url}
					selected={selected}
					options={options}
					onStarted={onBatchStarted}
				/>
			) : null}
			{playlist && search.results.length > 1 ? (
				<label className="select-all">
					<span className="search-result-check">
						<input
							ref={(input) => {
								if (input) {
									input.indeterminate = selected.size > 0 && !allSelected;
								}
							}}
							type="checkbox"
							checked={allSelected}
							onChange={() =>
								setSelected(
									new Set(
										allSelected ? [] : search.results.map(({ id }) => id),
									),
								)
							}
						/>
					</span>
					Select all
				</label>
			) : null}
			{search.results.length > 0 ? (
				<ul
					className="search-result-list"
					data-stale={searchLoading === 'new' || undefined}
				>
					{search.results.map((result) => (
						<li key={result.id}>
							{playlist ? (
								<label className="search-result-check">
									<input
										type="checkbox"
										aria-label={`Select ${result.title}`}
										checked={selected.has(result.id)}
										onChange={() => toggle(result.id)}
									/>
								</label>
							) : null}
							<button
								type="button"
								className="search-result"
								disabled={isLoading}
								onClick={() => onPick(result)}
							>
								{result.artworkUrl ? (
									<img
										src={searchThumbnailUrl(API_BASE, result.artworkUrl)}
										alt=""
										className="search-result-artwork"
										loading="lazy"
									/>
								) : (
									<span className="search-result-artwork">
										<Music2 aria-hidden="true" />
									</span>
								)}
								<span className="search-result-info">
									<span className="search-result-title">{result.title}</span>
									<span className="search-result-artist">{result.artist}</span>
								</span>
								<span className="search-result-meta">
									{result.downloaded ? (
										<span className="search-result-source">Downloaded</span>
									) : SEARCH_SOURCE_LABELS[result.source] ? (
										<span
											className={`search-result-source search-result-source-${result.source}`}
										>
											{SEARCH_SOURCE_LABELS[result.source]}
										</span>
									) : null}
									<span className="search-result-duration">
										{formatDuration(result.durationMs)}
									</span>
								</span>
							</button>
						</li>
					))}
				</ul>
			) : (
				<p className="step-text">
					{search.playlist
						? 'None of its tracks can be loaded. They may be private or removed.'
						: 'Try other words, or paste the track link.'}
				</p>
			)}
			{search.nextOffset !== null ? (
				<button
					type="button"
					className="btn-secondary"
					disabled={isLoading || searchLoading !== null}
					onClick={onLoadMore}
				>
					{searchLoading === 'more' ? (
						<>
							<span className="spinner" aria-hidden="true" />
							Loading
						</>
					) : (
						<>
							<ChevronDown />
							Load more results
						</>
					)}
				</button>
			) : null}
		</section>
	);
}
