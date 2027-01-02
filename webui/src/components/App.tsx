import { BrushCleaning, RotateCcw, X } from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Toaster } from 'sonner';
import type {
	BrowserMode,
	LoginProvider,
	Metadata,
	QueueItem,
	SearchResult,
} from '../../../src/types';
import './App.css';
import { CompleteStep } from './CompleteStep';
import { ConfirmDialog } from './ConfirmDialog';
import { DownloadQueue } from './DownloadQueue';
import { shouldUseEmbeddedLayout } from './deepLink';
import { FeedSection } from './FeedSection';
import { FindStep } from './FindStep';
import { GateAttentionMessage } from './GateAttentionMessage';
import { HistoryDialog } from './HistoryDialog';
import { PHASES, phaseIndexFor, recordOutFor } from './jobState';
import { Masthead } from './Masthead';
import { Player } from './Player';
import { Banner, KeepHeight, Meter } from './parts';
import { RecordSleeve } from './RecordSleeve';
import { RecoveryStep } from './RecoveryStep';
import { RemoteBrowserPanel } from './RemoteBrowserPanel';
import { SearchPlaceholder, SearchResults } from './SearchResults';
import { SettingsDialog } from './SettingsDialog';
import { SignInPrompt } from './SignInPrompt';
import { useServerOptions } from './serverOptions';
import { TagsStep } from './TagsStep';
import {
	artworkProxyUrl,
	isPlaylistUrlInput,
	isTrackUrlInput,
} from './trackSearch';
import { UnlockStep } from './UnlockStep';
import { notifyParent, useDownloadJob } from './useDownloadJob';
import { useDownloadQueue } from './useDownloadQueue';
import { useFeed } from './useFeed';
import { useFeedPositions } from './useFeedPositions';
import { usePlayer } from './usePlayer';
import { useServerNotices } from './useServerNotices';
import {
	CLEANUP_SOUNDCLOUD_DESCRIPTION,
	useSoundcloudAccount,
} from './useSoundcloudAccount';
import { useTrackSearch } from './useTrackSearch';

export default function App() {
	const serverVersion = useServerNotices();
	const options = useServerOptions();
	const { browserMode, browserViewUrl } = options;
	const [browserViewOpen, setBrowserViewOpen] = useState(false);
	const [embedded] = useState(() =>
		shouldUseEmbeddedLayout(window.location.search),
	);
	const account = useSoundcloudAccount(browserViewUrl, setBrowserViewOpen);
	const download = useDownloadJob({ options, setBrowserViewOpen });
	const { step, job, metadata, isLoading, hasFailed, isHandlingGate } =
		download;
	const {
		search,
		searchLoading,
		showPlaylist,
		runSearch,
		loadMoreSearchResults,
		stopSearch,
		clearSearch,
	} = useTrackSearch(download.setError);
	/** The userscript's small panel only shows the queue once it added to it. */
	const [batchStarted, setBatchStarted] = useState(false);
	const queue = useDownloadQueue(!embedded || batchStarted, job.jobId);
	const feed = useFeed();
	const player = usePlayer();
	const { positions, recordPlayed, forgetPosition, forgetAllPositions } =
		useFeedPositions();
	const [soundcloudUrl, setSoundcloudUrl] = useState('');
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [historyOpen, setHistoryOpen] = useState(false);
	const cleanupSoundcloudDialogRef = useRef<HTMLDialogElement>(null);
	const soundcloudInputRef = useRef<HTMLInputElement>(null);
	const autoStartedFromQueryRef = useRef(false);

	const signIn = async (provider: LoginProvider) => {
		await account.signIn(provider);
		if (provider === 'feed') feed.reset();
	};

	const updateBrowserMode = (mode: BrowserMode) => {
		options.updateBrowserMode(mode);
		if (mode !== 'headed') setBrowserViewOpen(false);
	};

	/** Looks a link up and downloads it, or lists its tracks. True once a download started. */
	const openLink = async (url: string) => {
		const { started, playlistUrl } = await download.createJob(url);
		if (playlistUrl) await showPlaylist(playlistUrl, url);
		return started;
	};

	const handleSoundcloudSubmit = (e: FormEvent) => {
		e.preventDefault();
		const value = soundcloudUrl.trim();
		if (isPlaylistUrlInput(value)) {
			void showPlaylist(value, value);
		} else if (isTrackUrlInput(value)) {
			void openLink(value);
		} else if (value) {
			void runSearch(value);
		}
	};

	const clearResults = () => {
		clearSearch();
		setSoundcloudUrl('');
		soundcloudInputRef.current?.focus();
	};

	const pickResult = (result: SearchResult) => {
		// A search still loading would replace the results this one came from.
		stopSearch();
		setSoundcloudUrl(result.url);
		void openLink(result.url);
	};

	// A picked track, or the results again, starts at the top of the page.
	const finding = step === 'url';
	const wasFinding = useRef(finding);
	useEffect(() => {
		if (wasFinding.current === finding) return;
		wasFinding.current = finding;
		window.scrollTo(0, 0);
	}, [finding]);

	const openLinkRef = useRef(openLink);
	openLinkRef.current = openLink;
	// Userscript / deep-link: ?url=&outputFormat= pre-fills and starts a job
	useEffect(() => {
		if (!options.browserModeHydrated || autoStartedFromQueryRef.current) return;
		const params = new URLSearchParams(window.location.search);
		const queryUrl = params.get('url') || params.get('soundcloudUrl');
		if (!queryUrl) return;
		autoStartedFromQueryRef.current = true;
		setSoundcloudUrl(queryUrl);
		void openLinkRef.current(queryUrl);
	}, [options.browserModeHydrated]);

	// Back to the search, keeping the embedded panel open
	const resetToSearch = () => {
		// A search still loading must not replace the results restored here.
		stopSearch();
		// Return to the last search so another result can be picked.
		setSoundcloudUrl(search?.query ?? '');
		options.setSkipAutomaticGateFetch(false);
		download.resetJob();
	};

	// Start over; the userscript then moves on to its next track
	const handleReset = () => {
		notifyParent('new-download');
		resetToSearch();
	};

	/** Leaves the finished track behind and downloads another one. */
	const downloadNext = (url: string) => {
		handleReset();
		setSoundcloudUrl(url);
		void openLink(url);
	};

	/** Takes a track out of the queue, once this page has its own job for it. */
	const openByHand = async (item: QueueItem) => {
		resetToSearch();
		setSoundcloudUrl(item.soundcloudUrl);
		if (await openLink(item.soundcloudUrl)) await queue.remove(item.id);
	};

	const phaseIndex = phaseIndexFor(step);
	/** A download is under way or waits for the user, so nothing else can start. */
	const jobIsActive = isLoading || (step !== 'url' && step !== 'complete');
	const showRecovery =
		(step === 'gate' && !isHandlingGate && !download.details) ||
		((step === 'download' || step === 'metadata') && hasFailed);
	const isProcessing =
		download.details === 'loading' ||
		(step === 'metadata' && job.progress?.stage === 'processing_audio');
	const processingMessage = download.details
		? 'Reading the file'
		: job.progress?.message;
	const canWatchBrowser =
		download.isWorking &&
		Boolean(browserViewUrl) &&
		download.attemptedBrowserMode === 'headed' &&
		!browserViewOpen;
	const showBrowser = () => setBrowserViewOpen(true);
	const showTrack = Boolean(job.track) && step !== 'url';
	/** The record shows what plays until a download needs it. */
	const played = step === 'url' ? player.track : null;
	const trackArtist = job.track
		? job.track.user.fullName || job.track.user.username
		: '';
	const trackArtworkUrl = job.track
		? artworkProxyUrl(
				(job.track.artworkUrl || job.track.user.avatarUrl).replace(
					'large',
					't500x500',
				),
			)
		: null;
	const isEditingTags = step === 'metadata' || step === 'complete';
	const labelTitle = isEditingTags
		? metadata.title || ''
		: metadata.title || job.track?.title || '';
	const labelArtist = isEditingTags
		? metadata.artist || ''
		: metadata.artist || trackArtist;
	const headerTitleFor = (tags: Metadata) =>
		tags.title || job.track?.title || '';
	const headerArtistFor = (tags: Metadata) => tags.artist || trackArtist;
	const headerTitle = headerTitleFor(metadata);
	const headerArtist = headerArtistFor(metadata);
	const tagsBeforeCleanup = download.tagCleanup?.before;
	const queueList = (
		<DownloadQueue
			queue={queue}
			onOpenByHand={jobIsActive ? null : (item) => void openByHand(item)}
			onShowBrowser={browserViewUrl && !browserViewOpen ? showBrowser : null}
			onCleanup={() => cleanupSoundcloudDialogRef.current?.showModal()}
		/>
	);

	return (
		<div
			className={`app${embedded ? ' is-embedded' : ''}${step === 'url' ? ' is-start' : ''}`}
		>
			<Toaster richColors closeButton theme="dark" />
			<ConfirmDialog
				ref={cleanupSoundcloudDialogRef}
				title="Clean up your SoundCloud account?"
				confirmLabel={
					<>
						<BrushCleaning />
						Clean up
					</>
				}
				onConfirm={() => void account.cleanupSoundcloud()}
			>
				<p>{CLEANUP_SOUNDCLOUD_DESCRIPTION}</p>
			</ConfirmDialog>
			<SettingsDialog
				open={settingsOpen}
				onClose={() => setSettingsOpen(false)}
				onSignIn={(provider) => {
					setSettingsOpen(false);
					void signIn(provider);
				}}
				onSignedOut={() => {
					feed.reset();
					// Playing on would save a position in the feed that is gone.
					if (player.track && 'postedAt' in player.track) player.close();
					forgetAllPositions();
				}}
				signingIn={account.signingIn}
			/>
			<HistoryDialog
				open={historyOpen}
				onClose={() => setHistoryOpen(false)}
				onDownloadAgain={
					jobIsActive
						? null
						: (url) => {
								setHistoryOpen(false);
								downloadNext(url);
							}
				}
			/>
			{browserViewUrl ? (
				<RemoteBrowserPanel
					open={browserViewOpen}
					viewUrl={browserViewUrl}
					onOpen={showBrowser}
					onClose={() => setBrowserViewOpen(false)}
				/>
			) : null}

			<div className="app-object">
				<RecordSleeve
					out={played ? 1 : recordOutFor(step, job.progress)}
					spinning={
						played
							? !player.paused
							: step === 'download' && job.progress?.stage === 'downloading'
					}
					artworkUrl={
						played?.artworkUrl
							? artworkProxyUrl(played.artworkUrl)
							: showTrack
								? (download.customArtworkUrl ?? trackArtworkUrl)
								: null
					}
					title={played?.title ?? labelTitle}
					artist={played?.artist ?? labelArtist}
					catalogNumber={
						job.jobId ? `SCG-${job.jobId.slice(0, 4).toUpperCase()}` : null
					}
				/>
			</div>

			<div className="app-notes">
				{!embedded && (
					<Masthead
						onHistory={() => setHistoryOpen(true)}
						onSettings={() => setSettingsOpen(true)}
						onCleanup={() => cleanupSoundcloudDialogRef.current?.showModal()}
					/>
				)}

				{showTrack && job.track && (
					<div className="title-block">
						<h1 className="title">
							<KeepHeight
								reserve={tagsBeforeCleanup && headerTitleFor(tagsBeforeCleanup)}
							>
								{headerTitle}
							</KeepHeight>
						</h1>
						<p className="title-artist">
							<KeepHeight
								reserve={
									tagsBeforeCleanup && headerArtistFor(tagsBeforeCleanup)
								}
							>
								{headerArtist}
							</KeepHeight>
						</p>
					</div>
				)}

				<ol className="tracklist" aria-label="Progress">
					{PHASES.map(({ label }, index) => (
						<li
							key={label}
							className={`tracklist-item${index < phaseIndex ? ' is-done' : ''}${index === phaseIndex ? ' is-current' : ''}`}
							aria-current={index === phaseIndex ? 'step' : undefined}
						>
							<span className="tracklist-number">{index + 1}</span>
							{label}
						</li>
					))}
				</ol>

				<GateAttentionMessage
					attention={
						job.progress?.requiresAttention && job.progress.attentionId
							? { id: job.progress.attentionId, message: job.progress.message }
							: undefined
					}
					onShowBrowser={
						browserViewUrl && browserMode === 'headed' ? showBrowser : undefined
					}
				/>
				{job.error && (
					<Banner
						kind="error"
						message={job.error}
						onDismiss={() => download.setError(null)}
					/>
				)}
				{job.warning && (
					<Banner
						kind="warning"
						message={job.warning}
						onDismiss={download.dismissWarning}
					/>
				)}

				<div className="notes">
					{step === 'url' && (
						<>
							<SignInPrompt
								loginState={account.loginState}
								signingIn={account.signingIn}
								onSignIn={() => void signIn('soundcloud')}
							/>
							<FindStep
								inputRef={soundcloudInputRef}
								value={soundcloudUrl}
								onChange={setSoundcloudUrl}
								onSubmit={handleSoundcloudSubmit}
								canClear={search !== null}
								onClear={clearResults}
								options={{ ...options, updateBrowserMode }}
								isLoading={isLoading}
								searchLoading={searchLoading}
							/>
							{queueList}
							{search ? (
								<SearchResults
									key={search.playlist ? search.id : 'search'}
									search={search}
									searchLoading={searchLoading}
									isLoading={isLoading}
									options={options}
									player={embedded ? null : player}
									onPick={pickResult}
									onLoadMore={loadMoreSearchResults}
									onClear={clearResults}
									onBatchStarted={(stillShown) => {
										setBatchStarted(true);
										void queue.refresh();
										// The user may have moved on to another search.
										if (stillShown && searchLoading === null) clearResults();
									}}
								/>
							) : searchLoading === 'new' ? (
								<SearchPlaceholder />
							) : embedded ? null : (
								<FeedSection
									feed={feed}
									positions={positions}
									forgetPosition={forgetPosition}
									player={player}
									isLoading={isLoading}
									signingIn={account.signingIn}
									onSignIn={() => void signIn('feed')}
									onPick={pickResult}
								/>
							)}
						</>
					)}
					{showRecovery && (
						<RecoveryStep
							download={download}
							options={options}
							updateBrowserMode={updateBrowserMode}
							hasResults={search !== null}
							onBack={() => {
								// Only clears the job on the page; `new-download` would
								// advance the userscript's queue or close its panel.
								notifyParent('cancelled');
								resetToSearch();
							}}
						/>
					)}
					{(isHandlingGate || step === 'download') &&
						!hasFailed &&
						!download.details && (
							<UnlockStep
								download={download}
								onWatchBrowser={canWatchBrowser ? showBrowser : null}
							/>
						)}
					{isProcessing && (
						<div className="step-block">
							<h2 className="step-heading" aria-live="polite">
								{processingMessage}
							</h2>
							<Meter label="Processing audio" text={processingMessage} />
						</div>
					)}
					{download.details === 'failed' && (
						<div className="step-block">
							<div>
								<h2 className="step-heading">The download is ready</h2>
								<p className="step-text">Its details did not load.</p>
							</div>
							<div className="actions">
								<button
									type="button"
									className="btn-primary"
									onClick={() => void download.loadDetails(job.jobId as string)}
								>
									<RotateCcw />
									Load them again
								</button>
								<button
									type="button"
									className="btn-secondary"
									onClick={() => void download.cancelDownload()}
								>
									<X />
									Cancel download
								</button>
							</div>
						</div>
					)}
					{step === 'metadata' &&
						!hasFailed &&
						!isProcessing &&
						!download.details && <TagsStep download={download} />}
					{step === 'complete' && (
						<CompleteStep
							download={download}
							libraryAvailable={options.libraryAvailable}
							onReset={handleReset}
						/>
					)}
					{step !== 'url' && queueList}
				</div>

				{!embedded && (
					<footer className="credits">
						<p>
							Built for personal use.{' '}
							<a
								href="https://github.com/D3SOX/sc-gate-dl"
								target="_blank"
								rel="noopener noreferrer"
							>
								Source on GitHub
							</a>
						</p>
						{serverVersion && <p>Server version {serverVersion}</p>}
					</footer>
				)}
			</div>
			{player.track && (
				<Player
					player={player}
					track={player.track}
					onPlaying={recordPlayed}
					onDownload={jobIsActive ? null : downloadNext}
				/>
			)}
		</div>
	);
}
