import { Download, LibraryBig, Plus, Undo2 } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { formatBytes } from '../../../src/format';
import { API_BASE } from './apiBase';
import { type DownloadJob, notifyParent } from './useDownloadJob';

/** Done: fetch the file, or see where it went. */
export function CompleteStep({
	download,
	libraryAvailable,
	onReset,
}: {
	download: DownloadJob;
	libraryAvailable: boolean;
	onReset: () => void;
}) {
	const { job, isLoading, gateTouchedAccount, trackCleanup, cleanupTrack } =
		download;
	const downloadLinkRef = useRef<HTMLAnchorElement>(null);
	const filename =
		job.libraryFilename || job.outputFilename || job.downloadFilename;
	const outputExtension =
		filename?.match(/\.([^.]+)$/)?.[1]?.toUpperCase() ?? null;

	// No automatic download, but the button is one key press away.
	useEffect(() => {
		downloadLinkRef.current?.focus();
	}, []);

	return (
		<div className="step-block">
			<div>
				<p className="filename">{filename}</p>
				{outputExtension || job.fileSize !== null ? (
					<p className="file-facts">
						{[
							job.libraryFilename ? "Saved to the server's music folder" : null,
							outputExtension,
							job.fileSize !== null ? formatBytes(job.fileSize) : null,
						]
							.filter(Boolean)
							.join(' · ')}
					</p>
				) : null}
			</div>
			<div className="actions">
				{job.libraryFilename ? null : (
					<>
						{/* Navigate independently of the panel; the API serves an attachment. */}
						<a
							ref={downloadLinkRef}
							href={
								// The file is on its way into the library.
								isLoading ? undefined : `${API_BASE}/api/job/${job.jobId}/file`
							}
							aria-disabled={isLoading || undefined}
							target="_blank"
							rel="noopener noreferrer"
							className="btn-primary"
							onClick={() => notifyParent('file-download')}
						>
							<Download />
							Download
						</a>
						{libraryAvailable ? (
							<button
								type="button"
								className="btn-secondary"
								disabled={isLoading}
								onClick={() => void download.saveToLibrary(job.jobId as string)}
							>
								<LibraryBig />
								Save on the server
							</button>
						) : null}
					</>
				)}
				<button
					type="button"
					onClick={onReset}
					className="btn-secondary"
					disabled={isLoading}
				>
					<Plus />
					Get another track
				</button>
			</div>
			{gateTouchedAccount && trackCleanup !== 'done' ? (
				<div className="track-cleanup">
					<button
						type="button"
						className="btn-text"
						disabled={trackCleanup === 'working'}
						onClick={() => void cleanupTrack()}
					>
						{trackCleanup === 'working' ? (
							<span className="spinner" aria-hidden="true" />
						) : (
							<Undo2 />
						)}
						Undo this gate on SoundCloud
					</button>
					<p className="field-hint">
						Unfollows whom this gate followed, and removes your like, repost and
						comments on this track.
					</p>
				</div>
			) : null}
		</div>
	);
}
