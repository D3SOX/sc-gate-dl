import {
	Download,
	Info,
	Music2,
	Pause,
	Play,
	SkipBack,
	SkipForward,
	Volume1,
	Volume2,
	VolumeX,
	X,
} from 'lucide-react';
import { type CSSProperties, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { SearchResult } from '../../../src/types';
import { API_BASE, errorMessage, readAnswer } from './apiBase';
import { CopyLinkButton } from './CopyLinkButton';
import { PLAYER_DETAILS_ID, PlayerDetails } from './PlayerDetails';
import {
	artworkProxyUrl,
	formatDuration,
	searchThumbnailUrl,
	streamUrl,
} from './trackSearch';
import type { TrackPlayer } from './usePlayer';
import './Player.css';

/** Going back later than this restarts the track instead. */
const RESTART_AFTER_SECONDS = 3;

/** Why the server cannot stream a track, which the audio element keeps to itself. */
async function streamError(url: string): Promise<string> {
	const stop = new AbortController();
	try {
		const response = await fetch(url, { signal: stop.signal });
		if (response.ok) return 'The browser could not play the stream.';
		await readAnswer(response, 'The server could not stream it.');
		return '';
	} catch (error) {
		return errorMessage(error);
	} finally {
		stop.abort();
	}
}

/** The bar that plays a track while the rest of the page is used. */
export function Player({
	player,
	track,
	onPlaying,
	onDownload,
}: {
	player: TrackPlayer;
	track: SearchResult;
	/** The track can be heard, also again after it paused or buffered. */
	onPlaying: (track: SearchResult) => void;
	/** Null while a download runs, so another one cannot start. */
	onDownload: ((url: string) => void) | null;
}) {
	const { paused, setPaused, volume, hasNext, hasPrevious, next } = player;
	const audioRef = useRef<HTMLAudioElement>(null);
	const [time, setTime] = useState(0);
	const [duration, setDuration] = useState(0);
	const [buffering, setBuffering] = useState(true);
	const src = streamUrl(API_BASE, track.url);

	// Before the effect that plays, so the first track never starts at full volume.
	useEffect(() => {
		if (audioRef.current) audioRef.current.volume = volume / 100;
	}, [volume]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: another track starts by itself.
	useEffect(() => {
		const audio = audioRef.current;
		if (!audio) return;
		if (paused) {
			audio.pause();
			return;
		}
		if (audio.error) {
			// Loading again is the only way out of an error; go on where it stopped.
			const { currentTime } = audio;
			audio.load();
			audio.currentTime = currentTime;
		}
		audio.play().catch((error) => {
			// Errors of the stream arrive as an event as well.
			if (error?.name === 'NotAllowedError') setPaused(true);
		});
	}, [paused, src, setPaused]);

	const previous = () => {
		const audio = audioRef.current;
		if (audio && (!hasPrevious || audio.currentTime > RESTART_AFTER_SECONDS)) {
			audio.currentTime = 0;
		} else {
			player.previous();
		}
	};
	const previousRef = useRef(previous);
	previousRef.current = previous;
	const nextRef = useRef(next);
	nextRef.current = next;

	// Media keys and the desktop's media controls.
	useEffect(() => {
		const session = navigator.mediaSession;
		if (!session) return;
		session.metadata = new MediaMetadata({
			title: track.title,
			artist: track.artist,
			artwork: track.artworkUrl
				? [
						{
							src: artworkProxyUrl(API_BASE, track.artworkUrl),
							sizes: '500x500',
						},
					]
				: [],
		});
		return () => {
			session.metadata = null;
		};
	}, [track]);
	useEffect(() => {
		const session = navigator.mediaSession;
		if (!session) return;
		session.setActionHandler('previoustrack', () => previousRef.current());
		session.setActionHandler(
			'nexttrack',
			hasNext ? () => nextRef.current() : null,
		);
		return () => {
			session.setActionHandler('previoustrack', null);
			session.setActionHandler('nexttrack', null);
		};
	}, [hasNext]);

	const onError = async () => {
		setPaused(true);
		setBuffering(false);
		toast.error(`Could not play ${track.title}`, {
			id: 'player-error',
			description: await streamError(src),
		});
	};

	const position = `${formatDuration(time * 1000)} / ${formatDuration(duration * 1000)}`;
	const toggleLabel = paused ? 'Play' : 'Pause';
	const VolumeIcon = volume === 0 ? VolumeX : volume < 50 ? Volume1 : Volume2;

	return (
		<section className="player" aria-label="Player">
			{/* biome-ignore lint/a11y/useMediaCaption: SoundCloud has no captions. */}
			<audio
				ref={audioRef}
				src={src}
				onLoadStart={() => {
					setTime(0);
					setDuration(0);
					setBuffering(true);
				}}
				onDurationChange={(event) => {
					const { duration } = event.currentTarget;
					setDuration(Number.isFinite(duration) ? duration : 0);
				}}
				onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)}
				onWaiting={() => setBuffering(true)}
				onPlaying={() => {
					setBuffering(false);
					onPlaying(track);
				}}
				onPlay={() => setPaused(false)}
				onPause={(event) => {
					// The end pauses too, but the next track goes on.
					if (!event.currentTarget.ended || !hasNext) setPaused(true);
				}}
				onEnded={next}
				onError={() => void onError()}
			/>
			<input
				type="range"
				className="player-slider player-position"
				aria-label="Position"
				aria-valuetext={position}
				min={0}
				max={duration || 1}
				step={1}
				value={time}
				disabled={duration === 0}
				style={
					{
						'--filled': `${duration ? (100 * time) / duration : 0}%`,
					} as CSSProperties
				}
				onChange={(event) => {
					const seconds = Number(event.target.value);
					setTime(seconds);
					if (audioRef.current) audioRef.current.currentTime = seconds;
				}}
			/>
			<div className="player-bar">
				{track.artworkUrl ? (
					<img
						src={searchThumbnailUrl(API_BASE, track.artworkUrl)}
						alt=""
						className="search-result-artwork player-artwork"
					/>
				) : (
					<span className="search-result-artwork player-artwork">
						<Music2 aria-hidden="true" />
					</span>
				)}
				<span className="player-info">
					<a
						className="player-title player-title-link"
						href={track.url}
						target="_blank"
						rel="noopener noreferrer"
						title="Open on SoundCloud"
					>
						{track.title}
					</a>
					<button
						type="button"
						className="player-title player-title-button"
						title="Track details"
						popoverTarget={PLAYER_DETAILS_ID}
					>
						{track.title}
					</button>
					<span className="player-artist">
						{track.artist}
						{track.playback === 'preview' ? ' · 30-second preview' : ''}
					</span>
				</span>
				<span className="player-time">{position}</span>
				<span className="player-buttons">
					<button
						type="button"
						className="btn-icon player-volume-toggle"
						aria-label="Volume"
						title="Volume"
						popoverTarget="player-volume"
					>
						<VolumeIcon size={20} />
					</button>
					<span id="player-volume" className="player-volume" popover="auto">
						<VolumeIcon size={20} aria-hidden="true" />
						<input
							type="range"
							className="player-slider"
							aria-label="Volume"
							aria-valuetext={`${volume}%`}
							title={`Volume: ${volume}%`}
							min={0}
							max={100}
							value={volume}
							style={{ '--filled': `${volume}%` } as CSSProperties}
							onChange={(event) => player.setVolume(Number(event.target.value))}
						/>
					</span>
					<button
						type="button"
						className="btn-icon player-previous"
						aria-label="Previous track"
						title="Previous track"
						onClick={previous}
					>
						<SkipBack size={20} />
					</button>
					<button
						type="button"
						className="btn-icon player-toggle"
						aria-label={toggleLabel}
						title={toggleLabel}
						onClick={() => setPaused(!paused)}
					>
						{buffering && !paused ? (
							<span className="spinner" aria-hidden="true" />
						) : paused ? (
							<Play size={20} />
						) : (
							<Pause size={20} />
						)}
					</button>
					<button
						type="button"
						className="btn-icon"
						aria-label="Next track"
						title="Next track"
						disabled={!hasNext}
						onClick={next}
					>
						<SkipForward size={20} />
					</button>
					<CopyLinkButton track={track} className="player-copy" />
					<button
						type="button"
						className="btn-icon player-details-button"
						aria-label="Track details"
						title="Track details"
						popoverTarget={PLAYER_DETAILS_ID}
					>
						<Info size={20} />
					</button>
					<button
						type="button"
						className="btn-icon"
						aria-label={`Download ${track.title}`}
						title={
							onDownload ? 'Download' : 'Finish the current download first'
						}
						disabled={!onDownload}
						onClick={() => onDownload?.(track.url)}
					>
						<Download size={20} />
					</button>
					<button
						type="button"
						className="btn-icon"
						aria-label="Close the player"
						title="Close the player"
						onClick={player.close}
					>
						<X size={20} />
					</button>
				</span>
			</div>
			<PlayerDetails track={track} />
		</section>
	);
}
