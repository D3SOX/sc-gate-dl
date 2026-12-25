import { LogIn, RefreshCw } from 'lucide-react';
import { useEffect, useRef } from 'react';
import type { SearchResult } from '../../../src/types';
import { OptionsDisclosure } from './parts';
import { SearchPlaceholder } from './SearchResults';
import { TrackRow } from './TrackRow';
import { formatPostedAgo } from './trackSearch';
import type { Feed } from './useFeed';
import type { TrackPlayer } from './usePlayer';

/** What the user's own account follows on SoundCloud, to play and download. */
export function FeedSection({
	feed,
	player,
	isLoading,
	signingIn,
	onSignIn,
	onPick,
}: {
	feed: Feed;
	player: TrackPlayer;
	isLoading: boolean;
	signingIn: boolean;
	onSignIn: () => void;
	onPick: (track: SearchResult) => void;
}) {
	const { items, loading, error, signIn, nextCursor, loadMore, refresh } = feed;
	const endRef = useRef<HTMLDivElement>(null);
	const hasMore = !error && !signIn && (items === null || nextCursor !== null);

	// The end loads the next page once it comes near. It never does while the
	// section is closed, so SoundCloud is only asked for a feed that is shown.
	useEffect(() => {
		const end = endRef.current;
		if (!end || !hasMore || loading) return;
		const observer = new IntersectionObserver(
			([entry]) => {
				if (entry?.isIntersecting) void loadMore();
			},
			{ rootMargin: '0px 0px 400px' },
		);
		observer.observe(end);
		return () => observer.disconnect();
	}, [hasMore, loading, loadMore]);

	const refreshing = loading === 'new' && items !== null;
	const signInButton = (
		<button
			type="button"
			className="btn-secondary btn-small"
			disabled={signingIn}
			onClick={onSignIn}
		>
			<LogIn />
			{signingIn ? 'Signing in…' : 'Sign in to your account'}
		</button>
	);

	return (
		<section className="feed" aria-label="Your feed">
			<OptionsDisclosure
				title="Your feed"
				storageKey="sc-gate-dl-feed-open"
				defaultOpen
				current={signIn === 'missing' ? 'Not signed in' : ''}
			>
				{signIn === 'missing' ? (
					<div className="feed-note">
						<p className="step-text">
							Sign in with the SoundCloud account you listen with to play its
							feed here. The server only reads from it and never uses it for
							gates.
						</p>
						{signInButton}
					</div>
				) : (
					<div className="feed-header">
						<p className="field-hint">
							New tracks and reposts from the people you follow.
						</p>
						<button
							type="button"
							className="btn-text"
							disabled={loading !== null}
							onClick={() => void refresh()}
						>
							{refreshing ? (
								<span className="spinner" aria-hidden="true" />
							) : (
								<RefreshCw />
							)}
							Refresh
						</button>
					</div>
				)}
				{items && items.length > 0 ? (
					<ul
						className="search-result-list"
						data-stale={loading === 'new' || undefined}
					>
						{items.map((item) => (
							<li key={item.id}>
								<TrackRow
									track={item}
									list={items}
									player={player}
									disabled={isLoading}
									detail={[
										item.postedAt ? formatPostedAgo(item.postedAt) : null,
										item.repostedBy ? `Reposted by ${item.repostedBy}` : null,
									]
										.filter(Boolean)
										.join(' · ')}
									onPick={onPick}
								/>
							</li>
						))}
					</ul>
				) : items && !hasMore && !error ? (
					<p className="step-text">
						Your feed is empty. Follow artists on SoundCloud to fill it.
					</p>
				) : null}
				{error ? (
					<div className="feed-note" role="alert">
						<p className="feed-error">{error}</p>
						{signIn ? (
							signInButton
						) : (
							<button
								type="button"
								className="btn-secondary btn-small"
								onClick={() => void loadMore()}
							>
								<RefreshCw />
								Try again
							</button>
						)}
					</div>
				) : null}
				<div ref={endRef} className="feed-end">
					{hasMore ? <SearchPlaceholder /> : null}
				</div>
			</OptionsDisclosure>
		</section>
	);
}
