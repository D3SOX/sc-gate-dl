import { ArrowLeft, AudioLines, LockOpen, RefreshCw } from 'lucide-react';
import type { BrowserMode } from '../../../src/types';
import { BrowserModeField, OptionsDisclosure } from './parts';
import {
	BROWSER_MODE_LABELS,
	BROWSER_MODE_RETRY_HINTS,
	BROWSER_MODE_RETRY_LABELS,
	RETRY_ORDER,
	type ServerOptions,
} from './serverOptions';
import type { DownloadJob } from './useDownloadJob';

/** Unlock: no gate link was found, or the gate failed. */
export function RecoveryStep({
	download,
	options,
	updateBrowserMode,
	hasResults,
	onBack,
}: {
	download: DownloadJob;
	options: ServerOptions;
	updateBrowserMode: (mode: BrowserMode) => void;
	hasResults: boolean;
	onBack: () => void;
}) {
	const { job, hasFailed, isLoading, gateUrlInput, setGateUrlInput } = download;
	const { browserMode, availableBrowserModes, skipAutomaticGateFetch } =
		options;
	const retryModes = hasFailed
		? RETRY_ORDER.filter(
				(mode) =>
					availableBrowserModes.includes(mode) &&
					mode !== download.attemptedBrowserMode,
			)
		: [];

	return (
		<div className="step-block">
			<div>
				<h2 className="step-heading">
					{hasFailed ? 'Try another way' : 'Add the gate link'}
				</h2>
				<p className="step-text">
					{hasFailed
						? 'These are ordered from the most likely to work.'
						: skipAutomaticGateFetch
							? 'Automatic lookup is off. Paste the gate link, or get the SoundCloud stream instead.'
							: 'Could not find a gate link on this track. Paste one from Hypeddit, Droploud, GateRush, DownloadGater, StillHype, PumpYourSound, MyPressKit, Fangate, Backyard Mix, Artistfy or Bandcamp, or a direct file link.'}
				</p>
			</div>
			<ol className="recovery">
				{retryModes.map((mode, index) => (
					<li key={mode} className="recovery-option">
						<div className="recovery-text">
							<p className="recovery-title">
								{BROWSER_MODE_RETRY_LABELS[mode]}
							</p>
							<p className="recovery-hint">{BROWSER_MODE_RETRY_HINTS[mode]}</p>
						</div>
						<button
							type="button"
							className={index === 0 ? 'btn-primary' : 'btn-secondary'}
							disabled={isLoading}
							onClick={() => {
								updateBrowserMode(mode);
								void download.startDownload(job.jobId as string, mode);
							}}
						>
							<RefreshCw />
							Retry
						</button>
					</li>
				))}
				<li className="recovery-option is-wide">
					<form
						onSubmit={(event) => {
							event.preventDefault();
							void download.startWithGate(gateUrlInput);
						}}
						className="recovery-form"
					>
						<div className="field">
							<label htmlFor="gate-url" className="recovery-title">
								{hasFailed
									? 'Paste a different gate link'
									: 'Paste the gate link'}
							</label>
							<div className="input-row">
								<input
									id="gate-url"
									type="url"
									name="gate-url"
									value={gateUrlInput}
									onChange={(e) => setGateUrlInput(e.target.value)}
									placeholder="https://hypeddit.com/…"
									autoComplete="off"
									required
									disabled={isLoading}
								/>
								<button
									type="submit"
									className={
										retryModes.length > 0 ? 'btn-secondary' : 'btn-primary'
									}
									disabled={isLoading}
								>
									{isLoading ? (
										<>
											<span className="spinner" aria-hidden="true" />
											Starting
										</>
									) : (
										<>
											<LockOpen />
											Start
										</>
									)}
								</button>
							</div>
						</div>
						<OptionsDisclosure
							title="Browser options"
							storageKey="sc-gate-dl-browser-options-open"
							current={BROWSER_MODE_LABELS[browserMode]}
						>
							<BrowserModeField
								name="browser-mode-gate"
								browserMode={browserMode}
								availableBrowserModes={availableBrowserModes}
								disabled={isLoading}
								onChange={updateBrowserMode}
							/>
						</OptionsDisclosure>
					</form>
				</li>
				<li className="recovery-option">
					<div className="recovery-text">
						<p className="recovery-title">Get the SoundCloud stream instead</p>
						<p className="recovery-hint">
							Skips the gate and saves the audio SoundCloud plays, which is
							usually lower quality than the gated file.
						</p>
					</div>
					<button
						type="button"
						className="btn-secondary"
						disabled={isLoading}
						onClick={() => void download.startWithGate(job.soundcloudUrl)}
					>
						<AudioLines />
						Get the stream
					</button>
				</li>
			</ol>
			<button
				type="button"
				className="btn-text search-again"
				disabled={isLoading}
				onClick={onBack}
			>
				<ArrowLeft />
				{hasResults ? 'Back to the results' : 'Pick another track'}
			</button>
		</div>
	);
}
