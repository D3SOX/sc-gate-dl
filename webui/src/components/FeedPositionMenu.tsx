import {
	ArrowDownToLine,
	ArrowUpToLine,
	ListVideo,
	Search,
	X,
} from 'lucide-react';
import { type FormEvent, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { SearchResponse } from '../../../src/types';
import { API_BASE, errorMessage, readAnswer } from './apiBase';
import {
	type FeedPositions,
	type FeedTarget,
	isShareLink,
	trackPath,
} from './feedPosition';
import { formatPostedAgo } from './trackSearch';

const ENDS = [
	{ end: 'newest', label: 'Newest played', Icon: ArrowUpToLine },
	{ end: 'oldest', label: 'Oldest played', Icon: ArrowDownToLine },
] as const;

/** The [trackPath] of a share link's track, which the server's search looks up. */
async function sharedTrackPath(link: string): Promise<string | null> {
	const response = await fetch(
		`${API_BASE}/api/search?${new URLSearchParams({ q: link })}`,
	);
	const { results } = await readAnswer<SearchResponse>(
		response,
		'The server could not open the link.',
	);
	// A playlist link has several.
	return results.length === 1 && results[0] ? trackPath(results[0].url) : null;
}

/** Jumps to where the user stopped listening, or to any track of the feed. */
export function FeedPositionMenu({
	positions,
	disabled,
	onFind,
	onForget,
}: {
	positions: FeedPositions;
	disabled: boolean;
	onFind: (target: FeedTarget) => void;
	onForget: (end: keyof FeedPositions) => void;
}) {
	const menuRef = useRef<HTMLDivElement>(null);
	const find = (target: FeedTarget) => {
		menuRef.current?.hidePopover();
		onFind(target);
	};
	/** The server looks up a share link. */
	const [resolving, setResolving] = useState(false);

	const findLink = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const form = event.currentTarget;
		const input = form.elements.namedItem('feed-track-url') as HTMLInputElement;
		const link = input.value.trim();
		let path = trackPath(link);
		if (!path && isShareLink(link)) {
			setResolving(true);
			try {
				path = await sharedTrackPath(link);
			} catch (error) {
				toast.error('Could not open the share link', {
					description: errorMessage(error),
				});
				return;
			} finally {
				setResolving(false);
			}
			// The menu or the whole feed closed meanwhile, or another search began.
			if (!form.checkVisibility()) return;
		}
		if (path) {
			input.value = '';
			find({ path });
		} else {
			input.setCustomValidity(
				'Paste a track link, like https://soundcloud.com/artist/track',
			);
			input.reportValidity();
		}
	};

	return (
		<>
			<button
				type="button"
				className="btn-text feed-position-button"
				popoverTarget="feed-position-menu"
				disabled={disabled}
			>
				<ListVideo />
				Position
			</button>
			<div
				id="feed-position-menu"
				ref={menuRef}
				popover="auto"
				className="menu feed-position-menu"
			>
				{ENDS.map(({ end, label, Icon }) => {
					const position = positions[end];
					return (
						<div key={end} className="feed-position">
							<button
								type="button"
								className="menu-item"
								disabled={!position}
								onClick={() => position && find(position)}
							>
								<Icon />
								{label}
								<span className="menu-hint">
									{position
										? `${formatPostedAgo(position.postedAt)} · ${position.artist} – ${position.title}`
										: 'Play a track from the feed to set it.'}
								</span>
							</button>
							{position ? (
								<button
									type="button"
									className="btn-icon"
									aria-label={`Forget ${label.toLowerCase()}`}
									title="Forget, so the next track you play sets it"
									onClick={() => onForget(end)}
								>
									<X size={18} />
								</button>
							) : null}
						</div>
					);
				})}
				<form
					className="field feed-position-find"
					onSubmit={(event) => void findLink(event)}
				>
					<label htmlFor="feed-track-url">Find a track in the feed</label>
					<div className="feed-position-find-row">
						<input
							id="feed-track-url"
							name="feed-track-url"
							type="text"
							inputMode="url"
							placeholder="Paste its link"
							autoComplete="off"
							required
							onInput={(event) => event.currentTarget.setCustomValidity('')}
						/>
						<button
							type="submit"
							className="btn-icon"
							aria-label="Find the track"
							title="Find the track"
							disabled={resolving}
						>
							{resolving ? (
								<span className="spinner" aria-hidden="true" />
							) : (
								<Search size={20} />
							)}
						</button>
					</div>
				</form>
			</div>
		</>
	);
}
