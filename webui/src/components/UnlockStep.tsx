import { Check, Monitor, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { formatElapsed, gateStepLabel } from './jobState';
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
	const [now, setNow] = useState(() => Date.now());
	const hasDownloadTotal = typeof job.progress?.totalBytes === 'number';
	const downloadPercent = Math.round(job.progress?.percent ?? 0);

	// Tick the elapsed time only while a job is running.
	useEffect(() => {
		if (!isWorking) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [isWorking]);

	return (
		<div className="step-block">
			{job.progress?.stage === 'waiting_bandcamp_track' ? (
				<>
					<p className="step-text">
						{job.progress.message ||
							'No track on this Bandcamp album matched. Pick the one to download.'}
					</p>
					<ol className="picklist">
						{(job.progress.bandcampAlbumTracks ?? []).map((track) => (
							<li key={track.url}>
								<button
									type="button"
									className="picklist-option"
									disabled={isLoading}
									onClick={() => void handleBandcampTrackSelect(track.url)}
								>
									<span className="picklist-title">{track.title}</span>
									{track.score > 0 ? (
										<span className="picklist-score">
											{Math.round(track.score * 100)}% match
										</span>
									) : null}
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
							{job.progress?.requiresAttention && job.progress.attentionId
								? 'Waiting for you'
								: isHandlingGate &&
										job.progress?.stage === 'handling_gates' &&
										gateLog.length > 0
									? 'Unlocking the download'
									: job.progress?.message ||
										(job.progress?.downloadBytes !== undefined
											? 'Downloading'
											: 'Starting')}
						</h2>
						{job.progress?.currentGate && (
							<p className="step-text">
								Gate: {gateStepLabel(job.progress.currentGate)}
							</p>
						)}
					</div>
					{isHandlingGate && gateLog.length > 0 && (
						<ol className="gate-log" aria-label="Gate actions">
							{gateLog.map((entry, index) => {
								const isRunning =
									index === gateLog.length - 1 &&
									job.progress?.stage === 'handling_gates';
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
							<div
								className="meter"
								role="progressbar"
								aria-label="Gate progress"
								aria-valuetext={job.progress?.message || 'Handling gate'}
							>
								<div className="meter-fill is-indeterminate" />
							</div>
							{startedAt !== null ? (
								<p className="meter-stats">
									<span />
									<span>{formatElapsed(now - startedAt)} elapsed</span>
								</p>
							) : null}
						</div>
					)}
					{step === 'download' && (
						<div className="meter-group">
							{hasDownloadTotal ? (
								<div
									className="meter"
									role="progressbar"
									aria-label="Download progress"
									aria-valuemin={0}
									aria-valuemax={100}
									aria-valuenow={downloadPercent}
								>
									<div
										className="meter-fill"
										style={{ width: `${job.progress?.percent || 0}%` }}
									/>
								</div>
							) : (
								<div
									className="meter"
									role="progressbar"
									aria-label="Download progress"
									aria-valuetext={job.progress?.message || 'Downloading'}
								>
									<div className="meter-fill is-indeterminate" />
								</div>
							)}
							<p className="meter-stats">
								{hasDownloadTotal ? <span>{downloadPercent}%</span> : <span />}
								<span>
									{job.progress?.downloadBytes !== undefined
										? `${toMegabytes(job.progress.downloadBytes)}${
												typeof job.progress.totalBytes === 'number'
													? ` of ${toMegabytes(job.progress.totalBytes)}`
													: ''
											} MB`
										: null}
									{job.progress?.downloadBytes !== undefined &&
									startedAt !== null
										? ' · '
										: null}
									{startedAt !== null
										? `${formatElapsed(now - startedAt)} elapsed`
										: null}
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
