import { ExternalLink } from 'lucide-react';
import type { SearchResult } from '../../../src/types';
import { CopyLinkButton } from './CopyLinkButton';
import { splitLinks, trackTags } from './trackSearch';

export const PLAYER_DETAILS_ID = 'player-details';

/** What the uploader wrote about the track, in a panel above the player. */
export function PlayerDetails({ track }: { track: SearchResult }) {
	const tags = trackTags(track);

	return (
		<section
			id={PLAYER_DETAILS_ID}
			className="player-details"
			popover="auto"
			aria-label="Track details"
		>
			{/* Another track starts at the top again. */}
			<div key={track.id} className="player-details-body">
				<div className="player-details-header">
					<div className="player-details-names">
						<p className="player-details-title">{track.title}</p>
						<p className="player-artist">{track.artist}</p>
					</div>
					<CopyLinkButton track={track} className="player-details-copy" />
					<a
						className="btn-icon"
						href={track.url}
						target="_blank"
						rel="noopener noreferrer"
						aria-label="Open on SoundCloud"
						title="Open on SoundCloud"
					>
						<ExternalLink size={20} />
					</a>
				</div>
				{tags.length > 0 ? (
					<ul className="player-tags" aria-label="Tags">
						{tags.map((tag) => (
							<li key={tag}>{tag}</li>
						))}
					</ul>
				) : null}
				<p className="player-description">
					{track.description
						? splitLinks(track.description).map((part, index) =>
								index % 2 ? (
									<a
										// biome-ignore lint/suspicious/noArrayIndexKey: the parts never move.
										key={index}
										href={part}
										target="_blank"
										rel="noopener noreferrer"
									>
										{part}
									</a>
								) : (
									part
								),
							)
						: 'No description.'}
				</p>
			</div>
		</section>
	);
}
