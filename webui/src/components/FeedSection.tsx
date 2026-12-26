import { LogIn, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { SearchResult } from '../../../src/types';
import { FeedPositionMenu } from './FeedPositionMenu';
import {
	type FeedPositions,
	type FeedTarget,
	findInFeed,
} from './feedPosition';
import { OptionsDisclosure } from './parts';
import { SearchPlaceholder } from './SearchResults';
import { TrackRow } from './TrackRow';
import { formatPostedAgo } from './trackSearch';
import type { Feed } from './useFeed';
import type { TrackPlayer } from './usePlayer';

/** The most the server loads at once, to look through the feed quickly. */
const FIND_PAGE_SIZE = 50;

/** Scrolls to a row, points it out and lets the keyboard go on from there. */
function showRow(row: Element) {
	row.scrollIntoView({ block: 'center' });
	row.querySelector('button')?.focus({ preventScroll: true });
	row.animate(
		{ backgroundColor: ['var(--hairline)', 'var(--hairline)', 'transparent'] },
		2400,
	);
}

/** What the user's own account follows on SoundCloud, to play and download. */
export function FeedSection({
	feed,
	positions,
	forgetPosition,
	player,
	isLoading,
	signingIn,
	onSignIn,
	onPick,
}: {
	feed: Feed;
	positions: FeedPositions;
	forgetPosition: (end: keyof FeedPositions) => void;
	player: TrackPlayer;
	isLoading: boolean;
	signingIn: boolean;
	onSignIn: () => void;
	onPick: (track: SearchResult) => void;
}) {
	const { items, loading, error, signIn, nextCursor, loadMore } = feed;
	const endRef = useRef<HTMLDivElement>(null);
	const listRef = useRef<HTMLUListElement>(null);
	/** Looked for page by page until it shows up. */
	const [target, setTarget] = useState<FeedTarget | null>(null);
	const hasMore = !error && !signIn && (items === null || nextCursor !== null);

	// The end loads the next page once it comes near. It never does while the
	// section is closed, so SoundCloud is only asked for a feed that is shown.
	useEffect(() => {
		const end = endRef.current;
		if (!end || !hasMore || loading || target) return;
		const observer = new IntersectionObserver(
			([entry]) => {
				if (entry?.isIntersecting) void loadMore();
			},
			{ rootMargin: '0px 0px 400px' },
		);
		observer.observe(end);
		return () => observer.disconnect();
	}, [hasMore, loading, loadMore, target]);

	useEffect(() => {
		if (!target || !items || loading) return;
		if (error) {
			setTarget(null);
			toast.error('Could not look further through your feed', {
				description: error,
			});
			return;
		}
		const index = findInFeed(items, target, hasMore);
		if (index === null) {
			// A closed section does not load, so closing it ends the search too.
			if (endRef.current?.checkVisibility()) void loadMore(FIND_PAGE_SIZE);
			else setTarget(null);
			return;
		}
		setTarget(null);
		const row = listRef.current?.children[index];
		if (!row) {
			toast.error('The track is not in your feed');
			return;
		}
		showRow(row);
		if ('id' in target && items[index]?.id !== target.id) {
			toast.info(`${target.title} is no longer at this place in your feed`, {
				description: 'This is the track closest to it.',
			});
		}
	}, [target, items, loading, error, hasMore, loadMore]);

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
					<>
						<p className="field-hint">
							New tracks and reposts from the people you follow.
						</p>
						<div className="feed-bar">
							{target ? (
								<>
									<span className="feed-finding" role="status">
										<span className="spinner" aria-hidden="true" />
										Searching
									</span>
									<span className="feed-checked">
										{items?.length.toLocaleString()} tracks
									</span>
									<button
										type="button"
										className="btn-text"
										onClick={() => setTarget(null)}
									>
										Cancel
									</button>
								</>
							) : (
								<>
									<FeedPositionMenu
										positions={positions}
										disabled={!items?.length || signIn !== null}
										onFind={setTarget}
										onForget={forgetPosition}
									/>
									<button
										type="button"
										className="btn-text"
										disabled={loading !== null}
										onClick={() => void feed.refresh()}
									>
										{refreshing ? (
											<span className="spinner" aria-hidden="true" />
										) : (
											<RefreshCw />
										)}
										Refresh
									</button>
								</>
							)}
						</div>
					</>
				)}
				{items && items.length > 0 ? (
					<ul
						ref={listRef}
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
								onClick={() => void feed.retry()}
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
