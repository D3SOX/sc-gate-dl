import { Music2, X } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import type { BrowserMode, JobDestination } from '../../../src/types';
import { BROWSER_MODE_HINTS, BROWSER_MODE_LABELS } from './serverOptions';
import { readStorage, writeStorage } from './storage';
import { searchThumbnailUrl } from './trackSearch';

/**
 * Lays `children` over a hidden copy of `reserve`, so the element keeps the
 * taller height of both and shorter text doesn't pull up what follows.
 */
export function KeepHeight({
	children,
	reserve,
}: {
	children: ReactNode;
	reserve?: ReactNode;
}) {
	return (
		<span className="keep-height">
			<span>{children}</span>
			{reserve ? (
				<span className="keep-height-reserve" aria-hidden="true">
					{reserve}
				</span>
			) : null}
		</span>
	);
}

/** A track's cover, or a note without one. */
export function Cover({
	artworkUrl,
	className = '',
}: {
	artworkUrl: string | null;
	className?: string;
}) {
	return artworkUrl ? (
		<img
			src={searchThumbnailUrl(artworkUrl)}
			alt=""
			className={`search-result-artwork ${className}`}
			loading="lazy"
		/>
	) : (
		<span className={`search-result-artwork ${className}`}>
			<Music2 aria-hidden="true" />
		</span>
	);
}

/** A progress bar, which sweeps while there is no [percent]. */
export function Meter({
	label,
	percent,
	text,
}: {
	label: string;
	percent?: number;
	/** Read out instead of the percentage. */
	text?: string;
}) {
	return (
		<div
			className="meter"
			role="progressbar"
			aria-label={label}
			aria-valuenow={percent && Math.round(percent)}
			aria-valuetext={text}
		>
			{percent === undefined ? (
				<div className="meter-fill is-indeterminate" />
			) : (
				<div className="meter-fill" style={{ width: `${percent}%` }} />
			)}
		</div>
	);
}

export function FilenamePreview({ filename }: { filename: string }) {
	return (
		<>
			<span className="filename-preview-label">Saves as</span>{' '}
			<span className="filename-preview-name">{filename}</span>
		</>
	);
}

export function Banner({
	kind,
	message,
	onDismiss,
}: {
	kind: 'error' | 'warning';
	message: string;
	onDismiss: () => void;
}) {
	return (
		<div
			className={`banner banner-${kind}`}
			role={kind === 'error' ? 'alert' : 'status'}
		>
			<span className="banner-icon" aria-hidden="true">
				!
			</span>
			<p className="banner-message">{message}</p>
			<button
				type="button"
				className="btn-icon banner-dismiss"
				aria-label="Dismiss"
				title="Dismiss"
				onClick={onDismiss}
			>
				<X size={16} />
			</button>
		</div>
	);
}

/** Settings tucked behind a disclosure whose summary shows the current choice. */
export function OptionsDisclosure({
	title,
	current,
	storageKey,
	defaultOpen = false,
	onClose,
	children,
}: {
	title: string;
	current: string;
	/** Remembers whether the disclosure was left open. */
	storageKey: string;
	/** Until it was opened or closed once. */
	defaultOpen?: boolean;
	onClose?: () => void;
	children: ReactNode;
}) {
	// Only the initial state comes from React, so toggling stays with the browser.
	const [initiallyOpen] = useState(
		() => (readStorage(storageKey) ?? String(defaultOpen)) === 'true',
	);
	return (
		<details
			className="options"
			open={initiallyOpen}
			onToggle={(event) => {
				const { open } = event.currentTarget;
				writeStorage(storageKey, String(open));
				if (!open) onClose?.();
			}}
		>
			<summary>
				<span className="options-title">{title}</span>
				<span className="options-current">{current}</span>
			</summary>
			<div className="options-body">{children}</div>
		</details>
	);
}

type BrowserModeFieldProps = {
	name: string;
	browserMode: BrowserMode;
	availableBrowserModes: BrowserMode[];
	disabled: boolean;
	onChange: (mode: BrowserMode) => void;
};

export function BrowserModeField({
	name,
	browserMode,
	availableBrowserModes,
	disabled,
	onChange,
}: BrowserModeFieldProps) {
	return (
		<fieldset className="field">
			<legend>Browser</legend>
			<div>
				{availableBrowserModes.map((mode) => (
					<label key={mode} className="mode">
						<input
							type="radio"
							name={name}
							value={mode}
							checked={browserMode === mode}
							onChange={() => onChange(mode)}
							disabled={disabled}
						/>
						<span>
							{BROWSER_MODE_LABELS[mode]}
							<span className="mode-hint">{BROWSER_MODE_HINTS[mode]}</span>
						</span>
					</label>
				))}
			</div>
		</fieldset>
	);
}

/** Where finished files go; only shown when the server has a music folder. */
export function SaveToField({
	name,
	value,
	disabled,
	onChange,
}: {
	name: string;
	value: JobDestination;
	disabled?: boolean;
	onChange: (value: JobDestination) => void;
}) {
	return (
		<fieldset className="field">
			<legend>Save to</legend>
			<div className="choices">
				{(
					[
						['client', 'This device'],
						['library', 'Server music folder'],
					] as const
				).map(([destination, label]) => (
					<label key={destination} className="choice">
						<input
							type="radio"
							name={name}
							value={destination}
							checked={value === destination}
							onChange={() => onChange(destination)}
							disabled={disabled}
						/>
						<span>{label}</span>
					</label>
				))}
			</div>
		</fieldset>
	);
}
