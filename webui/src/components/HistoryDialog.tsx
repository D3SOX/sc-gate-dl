import { Download, Trash2, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import type { HistoryEntry, HistoryStatus } from '../../../src/types';
import {
	filterHistory,
	formatFinishedAt,
	HISTORY_STATUS_LABELS,
} from './serverTools';
import { ToolDialog } from './ToolDialog';
import { searchThumbnailUrl } from './trackSearch';

type HistoryDialogProps = {
	open: boolean;
	apiBase: string;
	onClose: () => void;
	/** Null while a download runs, so another one cannot start. */
	onDownloadAgain: ((url: string) => void) | null;
};

export function HistoryDialog({
	open,
	apiBase,
	onClose,
	onDownloadAgain,
}: HistoryDialogProps) {
	const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [query, setQuery] = useState('');
	const [status, setStatus] = useState<HistoryStatus | 'all'>('all');
	const [confirmingClear, setConfirmingClear] = useState(false);

	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		setLoadError(null);
		setConfirmingClear(false);
		// Show the fresh list only, so nothing removed meanwhile comes back.
		setEntries(null);
		void (async () => {
			try {
				const response = await fetch(`${apiBase}/api/history`);
				const data = (await response.json()) as {
					entries?: HistoryEntry[];
					error?: string;
				};
				if (!response.ok) {
					throw new Error(data.error || 'The server could not load it.');
				}
				if (!cancelled) setEntries(data.entries ?? []);
			} catch (error) {
				if (!cancelled) {
					setLoadError(
						error instanceof Error ? error.message : 'Check the server.',
					);
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [open, apiBase]);

	const remove = async (id?: string) => {
		try {
			const params = id ? `?${new URLSearchParams({ id })}` : '';
			const response = await fetch(`${apiBase}/api/history${params}`, {
				method: 'DELETE',
			});
			if (!response.ok) throw new Error('The server could not change it.');
			setEntries((current) =>
				id ? (current ?? []).filter((entry) => entry.id !== id) : [],
			);
		} catch (error) {
			toast.error(id ? 'Not removed' : 'History not cleared', {
				description: error instanceof Error ? error.message : undefined,
			});
		} finally {
			setConfirmingClear(false);
		}
	};

	const shown = filterHistory(entries ?? [], query, status);

	return (
		<ToolDialog
			open={open}
			title="History"
			onClose={onClose}
			footer={
				entries && entries.length > 0 ? (
					confirmingClear ? (
						<>
							<p className="tool-dialog-footer-note">
								Forget all {entries.length} downloads?
							</p>
							<button
								type="button"
								className="btn-secondary btn-small"
								onClick={() => setConfirmingClear(false)}
							>
								Cancel
							</button>
							<button
								type="button"
								className="btn-primary btn-small"
								onClick={() => void remove()}
							>
								<Trash2 />
								Clear history
							</button>
						</>
					) : (
						<button
							type="button"
							className="btn-secondary btn-small"
							onClick={() => setConfirmingClear(true)}
						>
							<Trash2 />
							Clear history
						</button>
					)
				) : null
			}
		>
			{loadError ? (
				<p className="tool-status" role="alert">
					Could not load the history: {loadError}
				</p>
			) : !entries ? (
				<p className="tool-status">Loading…</p>
			) : entries.length === 0 ? (
				<p className="tool-status">
					Finished downloads show up here. Turn the history off in Settings.
				</p>
			) : (
				<section className="tool-section" aria-label="Downloads">
					<div className="history-filters field">
						<input
							type="search"
							aria-label="Search the history"
							placeholder="Title or artist"
							value={query}
							onChange={(event) => setQuery(event.target.value)}
						/>
						<select
							aria-label="Show"
							value={status}
							onChange={(event) =>
								setStatus(event.target.value as HistoryStatus | 'all')
							}
						>
							<option value="all">All</option>
							{Object.entries(HISTORY_STATUS_LABELS).map(([value, label]) => (
								<option key={value} value={value}>
									{label}
								</option>
							))}
						</select>
					</div>
					{shown.length === 0 ? (
						<p className="tool-status">No downloads match.</p>
					) : (
						<ul className="history-list">
							{shown.map((entry) => (
								<li key={entry.id} className="history-entry">
									{entry.artworkUrl ? (
										<img
											src={searchThumbnailUrl(apiBase, entry.artworkUrl)}
											alt=""
											className="search-result-artwork"
											loading="lazy"
										/>
									) : (
										<span className="search-result-artwork" />
									)}
									<span className="history-entry-info">
										<span className="history-entry-title">
											<a
												href={entry.soundcloudUrl}
												target="_blank"
												rel="noopener noreferrer"
											>
												{entry.title ?? entry.soundcloudUrl}
											</a>
										</span>
										<span className="history-entry-meta">
											{[entry.artist, formatFinishedAt(entry.finishedAt)]
												.filter(Boolean)
												.join(' · ')}
										</span>
										{entry.status !== 'ready' ? (
											<span
												className="history-entry-meta"
												title={entry.error ?? undefined}
											>
												<span className={`is-${entry.status}`}>
													{HISTORY_STATUS_LABELS[entry.status]}
												</span>
												{entry.error ? `: ${entry.error}` : ''}
											</span>
										) : null}
									</span>
									<span className="history-entry-actions">
										<button
											type="button"
											className="btn-icon"
											aria-label={`Download ${entry.title ?? 'this track'} again`}
											title={
												onDownloadAgain
													? 'Download again'
													: 'Finish the current download first'
											}
											disabled={!onDownloadAgain}
											onClick={() => onDownloadAgain?.(entry.soundcloudUrl)}
										>
											<Download size={18} />
										</button>
										<button
											type="button"
											className="btn-icon"
											aria-label={`Remove ${entry.title ?? 'this download'} from the history`}
											title="Remove from the history"
											onClick={() => void remove(entry.id)}
										>
											<X size={18} />
										</button>
									</span>
								</li>
							))}
						</ul>
					)}
				</section>
			)}
		</ToolDialog>
	);
}
