import { Download, ListMusic, Search } from 'lucide-react';
import type { FormEvent, RefObject } from 'react';
import { BrowserModeField, OptionsDisclosure, SaveToField } from './parts';
import {
	BROWSER_MODE_LABELS,
	OUTPUT_FORMAT_OPTIONS,
	type ServerOptions,
} from './serverOptions';
import { isPlaylistUrlInput, isTrackUrlInput } from './trackSearch';

/** The link or search field, and the choices for the download. */
export function FindStep({
	inputRef,
	value,
	onChange,
	onSubmit,
	canClear,
	onClear,
	options,
	isLoading,
	searchLoading,
}: {
	inputRef: RefObject<HTMLInputElement | null>;
	value: string;
	onChange: (value: string) => void;
	onSubmit: (event: FormEvent) => void;
	/** Results are shown, so Escape clears them. */
	canClear: boolean;
	onClear: () => void;
	options: ServerOptions;
	isLoading: boolean;
	searchLoading: 'new' | 'more' | null;
}) {
	const {
		browserMode,
		updateBrowserMode,
		availableBrowserModes,
		outputFormat,
		updateOutputFormat,
		saveTo,
		updateSaveTo,
		libraryAvailable,
		skipAutomaticGateFetch,
		setSkipAutomaticGateFetch,
	} = options;
	const inputIsTrackUrl = isTrackUrlInput(value);
	const inputIsPlaylistUrl = isPlaylistUrlInput(value);
	const outputFormatHint =
		OUTPUT_FORMAT_OPTIONS.find(({ value }) => value === outputFormat)?.hint ??
		'';
	const browserOptionsSummary = [
		BROWSER_MODE_LABELS[browserMode],
		saveTo === 'library' ? 'to the library' : null,
		skipAutomaticGateFetch ? 'gate link by hand' : null,
	]
		.filter(Boolean)
		.join(', ');

	return (
		<form onSubmit={onSubmit} className="step-block">
			<div className="field">
				<label htmlFor="soundcloud-url">SoundCloud link or search</label>
				<div className="input-row">
					<input
						ref={inputRef}
						id="soundcloud-url"
						type="text"
						name="soundcloud-track-url"
						value={value}
						onChange={(e) => onChange(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === 'Escape' && canClear) {
								e.preventDefault();
								onClear();
							}
						}}
						placeholder="Paste a track or playlist link, or search"
						autoComplete="off"
						required
						disabled={isLoading}
					/>
					<button
						type="submit"
						className="btn-primary"
						disabled={isLoading || searchLoading !== null}
					>
						{isLoading ? (
							<>
								<span className="spinner" aria-hidden="true" />
								Looking up
							</>
						) : searchLoading === 'new' ? (
							<>
								<span className="spinner" aria-hidden="true" />
								{inputIsTrackUrl ? 'Loading' : 'Searching'}
							</>
						) : inputIsPlaylistUrl ? (
							<>
								<ListMusic />
								Show tracks
							</>
						) : inputIsTrackUrl ? (
							<>
								<Download />
								Get download
							</>
						) : (
							<>
								<Search />
								Search
							</>
						)}
					</button>
				</div>
			</div>
			<OptionsDisclosure
				title="Options"
				storageKey="sc-gate-dl-options-open"
				current={`${OUTPUT_FORMAT_OPTIONS.find(({ value }) => value === outputFormat)?.label ?? outputFormat} · ${browserOptionsSummary}`}
			>
				<fieldset className="field">
					<legend>Format</legend>
					<div className="choices">
						{OUTPUT_FORMAT_OPTIONS.map(({ value, label }) => (
							<label key={value} className="choice">
								<input
									type="radio"
									name="output-format"
									value={value}
									checked={outputFormat === value}
									onChange={() => updateOutputFormat(value)}
									disabled={isLoading}
								/>
								<span>{label}</span>
							</label>
						))}
					</div>
					<p className="field-hint">{outputFormatHint}</p>
				</fieldset>
				{libraryAvailable ? (
					<SaveToField
						name="save-to"
						value={saveTo}
						disabled={isLoading}
						onChange={updateSaveTo}
					/>
				) : null}
				<BrowserModeField
					name="browser-mode"
					browserMode={browserMode}
					availableBrowserModes={availableBrowserModes}
					disabled={isLoading}
					onChange={updateBrowserMode}
				/>
				<label className="checkbox-row" htmlFor="skip-gate-fetch">
					<input
						id="skip-gate-fetch"
						type="checkbox"
						checked={skipAutomaticGateFetch}
						onChange={(e) => setSkipAutomaticGateFetch(e.target.checked)}
						disabled={isLoading}
					/>
					<span>
						Enter the gate link myself
						<span className="checkbox-hint">
							Skips the automatic search on the SoundCloud page.
						</span>
					</span>
				</label>
			</OptionsDisclosure>
		</form>
	);
}
