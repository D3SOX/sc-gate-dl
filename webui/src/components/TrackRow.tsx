import { Music2, Pause, Play } from 'lucide-react';
import type { SearchResult } from '../../../src/types';
import { API_BASE } from './apiBase';
import { CopyLinkButton } from './CopyLinkButton';
import {
	formatDuration,
	SEARCH_SOURCE_LABELS,
	searchThumbnailUrl,
} from './trackSearch';
import type { TrackPlayer } from './usePlayer';

function Cover({ track }: { track: SearchResult }) {
	return track.artworkUrl ? (
		<img
			src={searchThumbnailUrl(API_BASE, track.artworkUrl)}
			alt=""
			className="search-result-artwork"
			loading="lazy"
		/>
	) : (
		<span className="search-result-artwork">
			<Music2 aria-hidden="true" />
		</span>
	);
}

/** A track to download, whose cover plays it. */
export function TrackRow({
	track,
	list,
	player,
	disabled,
	detail,
	onPick,
}: {
	track: SearchResult;
	/** The tracks around it, which play after it. */
	list: SearchResult[];
	/** Null in the userscript's panel, where SoundCloud plays. */
	player: TrackPlayer | null;
	disabled: boolean;
	/** Goes before the genre, such as who reposted it. */
	detail?: string;
	onPick: (track: SearchResult) => void;
}) {
	const playable = player !== null && track.playback !== 'none';
	const current = playable && player.track?.id === track.id;
	const playing = current && !player.paused;
	const details = [detail, track.genre].filter(Boolean).join(' · ');
	const playLabel = `${playing ? 'Pause' : 'Play'} ${track.title}`;

	return (
		<>
			{playable ? (
				<button
					type="button"
					className={`track-play${current ? ' is-current' : ''}`}
					aria-label={playLabel}
					title={
						track.playback === 'preview' && !playing
							? 'Play the 30-second preview'
							: playing
								? 'Pause'
								: 'Play'
					}
					onClick={() =>
						current ? player.setPaused(playing) : player.play(track, list)
					}
				>
					<Cover track={track} />
					<span className="track-play-icon" aria-hidden="true">
						{playing ? <Pause /> : <Play />}
					</span>
				</button>
			) : null}
			<button
				type="button"
				className="search-result"
				title="Download"
				disabled={disabled}
				onClick={() => onPick(track)}
			>
				{playable ? null : <Cover track={track} />}
				<span className="search-result-info">
					<span className="search-result-title">{track.title}</span>
					<span className="search-result-artist">{track.artist}</span>
					{details ? (
						<span className="search-result-detail">{details}</span>
					) : null}
				</span>
				<span className="search-result-meta">
					{track.downloaded ? (
						<span className="search-result-source">Downloaded</span>
					) : SEARCH_SOURCE_LABELS[track.source] ? (
						<span
							className={`search-result-source search-result-source-${track.source}`}
						>
							{SEARCH_SOURCE_LABELS[track.source]}
						</span>
					) : null}
					<span className="search-result-duration">
						{formatDuration(track.durationMs)}
					</span>
				</span>
			</button>
			<CopyLinkButton track={track} className="track-copy" />
		</>
	);
}
