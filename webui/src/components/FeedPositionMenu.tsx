import {
	ArrowDownToLine,
	ArrowUpToLine,
	ListVideo,
	Search,
	X,
} from 'lucide-react';
import { useRef } from 'react';
import { type FeedPositions, type FeedTarget, trackPath } from './feedPosition';
import { formatPostedAgo } from './trackSearch';

const ENDS = [
	{ end: 'newest', label: 'Newest played', Icon: ArrowUpToLine },
	{ end: 'oldest', label: 'Oldest played', Icon: ArrowDownToLine },
] as const;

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
					onSubmit={(event) => {
						event.preventDefault();
						const input = event.currentTarget.elements.namedItem(
							'feed-track-url',
						) as HTMLInputElement;
						const path = trackPath(input.value);
						if (path) {
							input.value = '';
							find({ path });
						} else {
							input.setCustomValidity(
								'Paste a track link, like https://soundcloud.com/artist/track',
							);
							input.reportValidity();
						}
					}}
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
						>
							<Search size={20} />
						</button>
					</div>
				</form>
			</div>
		</>
	);
}
