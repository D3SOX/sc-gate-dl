import { Download } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { JobDestination } from '../../../src/types';
import { API_BASE, errorMessage, readAnswer } from './apiBase';
import { SaveToField } from './parts';
import type { ServerOptions } from './serverOptions';
import { readStorage, writeStorage } from './storage';

const SAVE_TO_STORAGE_KEY = 'sc-gate-dl-batch-save-to';
const STREAM_STORAGE_KEY = 'sc-gate-dl-batch-stream';

/** Downloads the selected tracks of a playlist on the server, one by one. */
export function PlaylistBatch({
	playlistUrl,
	selected,
	options,
	onStarted,
}: {
	playlistUrl: string;
	selected: ReadonlySet<number>;
	options: ServerOptions;
	/** Tells whether the playlist is still on the page. */
	onStarted: (stillShown: boolean) => void;
}) {
	// Batches go to the library by default: nobody wants to fetch 50 files by hand.
	const [saveToChoice, setSaveToChoice] = useState<JobDestination>(() =>
		readStorage(SAVE_TO_STORAGE_KEY) === 'client' ? 'client' : 'library',
	);
	const [streamFallback, setStreamFallback] = useState(
		() => readStorage(STREAM_STORAGE_KEY) === 'true',
	);
	const [starting, setStarting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const saveTo = options.libraryAvailable ? saveToChoice : 'client';
	const onStartedRef = useRef(onStarted);
	onStartedRef.current = onStarted;
	const shownRef = useRef(true);
	useEffect(() => {
		shownRef.current = true;
		return () => {
			shownRef.current = false;
		};
	}, []);

	const start = async () => {
		setStarting(true);
		setError(null);
		try {
			await readAnswer(
				await fetch(`${API_BASE}/api/batch`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						playlistUrl,
						trackIds: [...selected],
						outputFormat: options.outputFormat,
						browserMode: options.browserMode,
						destination: saveTo,
						fallback: streamFallback ? 'ytdlp' : 'skip',
					}),
				}),
				'The server could not queue these tracks.',
			);
			onStartedRef.current(shownRef.current);
			setStarting(false);
		} catch (err) {
			setError(errorMessage(err));
			setStarting(false);
		}
	};

	return (
		<div className="playlist-batch">
			{options.libraryAvailable ? (
				<SaveToField
					name="batch-save-to"
					value={saveTo}
					disabled={starting}
					onChange={(destination) => {
						setSaveToChoice(destination);
						writeStorage(SAVE_TO_STORAGE_KEY, destination);
					}}
				/>
			) : null}
			<label className="checkbox-row">
				<input
					type="checkbox"
					checked={streamFallback}
					disabled={starting}
					onChange={(event) => {
						setStreamFallback(event.target.checked);
						writeStorage(STREAM_STORAGE_KEY, String(event.target.checked));
					}}
				/>
				<span>
					Get the SoundCloud stream of tracks without a gate
					<span className="checkbox-hint">
						Usually lower quality. Otherwise the queue sets them aside for you.
					</span>
				</span>
			</label>
			<button
				type="button"
				className="btn-primary"
				disabled={starting || selected.size === 0}
				onClick={() => void start()}
			>
				{starting ? (
					<span className="spinner" aria-hidden="true" />
				) : (
					<Download />
				)}
				Download {selected.size} track{selected.size === 1 ? '' : 's'}
			</button>
			{error ? (
				<p className="playlist-batch-error" role="alert">
					{error}
				</p>
			) : null}
		</div>
	);
}
