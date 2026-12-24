import { BrushCleaning, Download, Monitor, Music2, X } from 'lucide-react';
import type { QueueItem } from '../../../src/types';
import { API_BASE } from './apiBase';
import { OptionsDisclosure } from './parts';
import {
	countGroups,
	queueGroup,
	queueStatus,
	queueSummary,
	sortQueue,
} from './queue';
import { searchThumbnailUrl } from './trackSearch';
import type { DownloadQueue as Queue } from './useDownloadQueue';

/** Everything the server downloads apart from this page's own track. */
export function DownloadQueue({
	queue,
	onOpenByHand,
	onShowBrowser,
	onCleanup,
}: {
	queue: Queue;
	/** Null while this page is busy with another track. */
	onOpenByHand: ((item: QueueItem) => void) | null;
	/** Null when the server's browser cannot be watched. */
	onShowBrowser: (() => void) | null;
	onCleanup: () => void;
}) {
	const { items } = queue;
	if (items.length === 0) return null;
	const batch = items.filter((item) => item.batch);
	const { running, waiting } = countGroups(batch);
	const active = running + waiting;
	const { attention, done } = countGroups(items);
	const ended = attention + done;

	return (
		<section className="queue" aria-label="Queue">
			<OptionsDisclosure
				title="Queue"
				storageKey="sc-gate-dl-queue-open"
				defaultOpen
				current={queueSummary(items)}
			>
				{active > 0 ? (
					<div
						className="meter"
						role="progressbar"
						aria-label="Queue progress"
						aria-valuemin={0}
						aria-valuemax={items.length}
						aria-valuenow={ended}
					>
						<div
							className="meter-fill"
							style={{ width: `${(100 * ended) / items.length}%` }}
						/>
					</div>
				) : null}
				<ul className="queue-list">
					{sortQueue(items).map((item) => (
						<QueueRow
							key={item.id}
							item={item}
							queue={queue}
							onOpenByHand={onOpenByHand}
							onShowBrowser={onShowBrowser}
						/>
					))}
				</ul>
				{batch.length > 0 ? (
					<div className="actions">
						{active > 0 ? (
							<button
								type="button"
								className="btn-secondary btn-small"
								onClick={() => void queue.cancelAll()}
							>
								<X />
								Cancel the rest
							</button>
						) : batch.some((item) => item.usedAccount) ? (
							<button
								type="button"
								className="btn-secondary btn-small"
								onClick={onCleanup}
							>
								<BrushCleaning />
								Clean up SoundCloud
							</button>
						) : null}
						{active < batch.length ? (
							<button
								type="button"
								className="btn-text"
								onClick={() => void queue.clearFinished()}
							>
								{active > 0 ? 'Clear finished' : 'Clear the list'}
							</button>
						) : null}
					</div>
				) : null}
			</OptionsDisclosure>
		</section>
	);
}

function QueueRow({
	item,
	queue,
	onOpenByHand,
	onShowBrowser,
}: {
	item: QueueItem;
	queue: Queue;
	onOpenByHand: ((item: QueueItem) => void) | null;
	onShowBrowser: (() => void) | null;
}) {
	const group = queueGroup(item);
	const ended = group === 'attention' || group === 'done';
	const needsBrowser = item.progress.requiresAttention && onShowBrowser;
	const removeLabel = ended ? 'Remove from the list' : 'Cancel';

	return (
		<li className={`queue-item is-${group}`}>
			{item.artworkUrl ? (
				<img
					src={searchThumbnailUrl(API_BASE, item.artworkUrl)}
					alt=""
					className="search-result-artwork"
					loading="lazy"
				/>
			) : (
				<span className="search-result-artwork">
					<Music2 aria-hidden="true" />
				</span>
			)}
			<span className="search-result-info">
				<span className="search-result-title">
					<a
						href={item.soundcloudUrl}
						target="_blank"
						rel="noopener noreferrer"
					>
						{item.title}
					</a>
				</span>
				<span className="search-result-artist">{item.artist}</span>
				<span
					className={`queue-status is-${item.progress.stage}`}
					title={queueStatus(item)}
				>
					{queueStatus(item)}
				</span>
				{group === 'attention' ? (
					<span className="queue-choices">
						{item.progress.stage === 'error' ? (
							<button
								type="button"
								className="btn-text"
								onClick={() => void queue.retry(item.id)}
							>
								Retry
							</button>
						) : (
							<button
								type="button"
								className="btn-text"
								title="Usually lower quality than a gated file"
								onClick={() => void queue.takeStream(item)}
							>
								Get the stream
							</button>
						)}
						<button
							type="button"
							className="btn-text"
							title={
								onOpenByHand
									? 'Pick another gate link or browser'
									: 'Finish the current download first'
							}
							disabled={!onOpenByHand}
							onClick={() => onOpenByHand?.(item)}
						>
							By hand
						</button>
					</span>
				) : null}
			</span>
			<span className="queue-actions">
				{needsBrowser ? (
					<button
						type="button"
						className="btn-icon"
						aria-label="Show the browser"
						title="Show the browser"
						onClick={onShowBrowser}
					>
						<Monitor size={18} />
					</button>
				) : null}
				{item.downloadable ? (
					<a
						className="btn-icon"
						href={`${API_BASE}/api/job/${item.id}/file`}
						target="_blank"
						rel="noopener noreferrer"
						aria-label={`Download ${item.title}`}
						title="Download"
					>
						<Download size={18} />
					</a>
				) : null}
				<button
					type="button"
					className="btn-icon"
					aria-label={`${removeLabel}: ${item.title}`}
					title={removeLabel}
					disabled={item.progress.stage === 'cancelling'}
					onClick={() =>
						void (ended && item.batch
							? queue.remove(item.id)
							: queue.cancel(item.id))
					}
				>
					<X size={18} />
				</button>
			</span>
		</li>
	);
}
