import { Check, Monitor, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { formatElapsed, gateStepLabel } from './jobState';
import { Meter } from './parts';
import type { DownloadJob } from './useDownloadJob';

const toMegabytes = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);

/** Unlock: gate handling, then download progress. */
export function UnlockStep({
	download,
	onWatchBrowser,
}: {
	download: DownloadJob;
	/** Null when no browser can be watched. */
	onWatchBrowser: (() => void) | null;
}) {
	const {
		step,
		job,
		gateLog,
		startedAt,
		isLoading,
		isCancelling,
		isHandlingGate,
		isWorking,
		cancelDownload,
		handleBandcampTrackSelect,
	} = download;
	const { progress } = job;
	const [now, setNow] = useState(() => Date.now());

	// Tick the elapsed time only while a job is running.
	useEffect(() => {
		if (!isWorking) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [isWorking]);

	if (!progress || startedAt === null) return null;
	const elapsed = `${formatElapsed(now - startedAt)} elapsed`;
	const { downloadBytes, totalBytes } = progress;
	const percent = totalBytes === undefined ? undefined : progress.percent;

	return (
		<div className="step-block">
			{progress.stage === 'waiting_bandcamp_track' ? (
				<>
					<p className="step-text">{progress.message}</p>
					<ol className="picklist">
						{(progress.bandcampAlbumTracks ?? []).map((track) => (
							<li key={track.url}>
								<button
									type="button"
									className="picklist-option"
									disabled={isLoading}
									onClick={() => void handleBandcampTrackSelect(track.url)}
								>
									<span className="picklist-title">{track.title}</span>
								</button>
							</li>
						))}
					</ol>
					<button
						type="button"
						className="btn-secondary"
						onClick={() => void cancelDownload()}
						disabled={isLoading || isCancelling}
					>
						<X />
						Cancel download
					</button>
				</>
			) : (
				<>
					<div>
						<h2 className="step-heading" aria-live="polite">
							{progress.requiresAttention && progress.attentionId
								? 'Waiting for you'
								: progress.stage === 'handling_gates' && gateLog.length > 0
									? 'Unlocking the download'
									: progress.message}
						</h2>
						{progress.currentGate && (
							<p className="step-text">
								Gate: {gateStepLabel(progress.currentGate)}
							</p>
						)}
					</div>
					{isHandlingGate && gateLog.length > 0 && (
						<ol className="gate-log" aria-label="Gate actions">
							{gateLog.map((entry, index) => {
								const isRunning =
									index === gateLog.length - 1 &&
									progress.stage === 'handling_gates';
								return (
									<li
										key={entry}
										className={`gate-log-item${isRunning ? ' is-running' : ' is-done'}`}
									>
										<span className="gate-log-mark" aria-hidden="true">
											{isRunning ? (
												<span className="spinner" />
											) : (
												<Check size={16} strokeWidth={2.5} />
											)}
										</span>
										<span>{entry}</span>
										<span className="visually-hidden">
											{isRunning ? ' (running)' : ' (done)'}
										</span>
									</li>
								);
							})}
						</ol>
					)}
					{isHandlingGate && (
						<div className="meter-group">
							<Meter label="Gate progress" text={progress.message} />
							<p className="meter-stats">
								<span />
								<span>{elapsed}</span>
							</p>
						</div>
					)}
					{step === 'download' && (
						<div className="meter-group">
							<Meter
								label="Download progress"
								percent={percent}
								text={percent === undefined ? progress.message : undefined}
							/>
							<p className="meter-stats">
								<span>
									{percent === undefined ? null : `${Math.round(percent)}%`}
								</span>
								<span>
									{downloadBytes === undefined
										? null
										: `${toMegabytes(downloadBytes)}${
												totalBytes === undefined
													? ''
													: ` of ${toMegabytes(totalBytes)}`
											} MB · `}
									{elapsed}
								</span>
							</p>
						</div>
					)}
					<div className="actions">
						{onWatchBrowser ? (
							<button
								type="button"
								className="btn-secondary"
								onClick={onWatchBrowser}
							>
								<Monitor />
								Watch the browser
							</button>
						) : null}
						<button
							type="button"
							className="btn-secondary"
							onClick={() => void cancelDownload()}
							disabled={isCancelling}
						>
							<X />
							Cancel download
						</button>
					</div>
				</>
			)}
		</div>
	);
}
