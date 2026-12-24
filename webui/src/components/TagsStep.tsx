import {
	ArrowUp,
	Eraser,
	FileCheck,
	ImageUp,
	RotateCcw,
	Save,
	Undo2,
} from 'lucide-react';
import { type FormEvent, useRef } from 'react';
import { previewProcessedFilename } from '../../../src/outputFormat';
import {
	cleanMetadataFields,
	metadataEquals,
	metadataNeedsCleanup,
} from '../../../src/tagCleanup';
import type { Metadata } from '../../../src/types';
import { API_BASE } from './apiBase';
import { FilenamePreview, KeepHeight } from './parts';
import type { DownloadJob } from './useDownloadJob';

/** Save: check the tags, the cover and the file name. */
export function TagsStep({ download }: { download: DownloadJob }) {
	const {
		job,
		metadata,
		setMetadata,
		tagCleanup,
		setTagCleanup,
		customArtwork,
		setCustomArtwork,
		customArtworkUrl,
		copyExistingArtwork,
		nameAsArtistTitle,
		updateNameAsArtistTitle,
		isLoading,
		processMetadata,
	} = download;
	const artworkInputRef = useRef<HTMLInputElement>(null);
	const defaultMetadataValues: Metadata = job.defaultMetadata ?? {};
	const canCleanupMetadata = metadataNeedsCleanup(metadata);
	const canUndoCleanup =
		tagCleanup !== null && metadataEquals(metadata, tagCleanup.after);
	// While a cleanup can be undone, its longer tags hold their lines.
	const tagsBeforeCleanup = tagCleanup?.before;
	const filenamePreviewFor = (tags: Metadata) =>
		job.downloadFilename
			? previewProcessedFilename(job.downloadFilename, {
					nameAsArtistTitle,
					artist: tags.artist,
					title: tags.title,
					outputFormat: job.outputFormat,
					sourceIsLossless: job.sourceIsLossless,
				})
			: '';
	const outputFilenamePreview = filenamePreviewFor(metadata);
	const existingTagRows = (
		[
			{ key: 'title', label: 'Title' },
			{ key: 'artist', label: 'Artist' },
			{ key: 'album', label: 'Album' },
			{ key: 'genre', label: 'Genre' },
		] as const
	)
		.map(({ key, label }) => ({
			key,
			label,
			existingValue: job.existingMetadata?.[key]?.trim() || '',
		}))
		.filter(({ existingValue }) => existingValue);
	const hasExistingMetadata =
		existingTagRows.length > 0 || job.hasExistingArtwork;
	const handleMetadataSubmit = (event: FormEvent) => {
		event.preventDefault();
		void processMetadata();
	};

	return (
		<form onSubmit={handleMetadataSubmit} className="step-block">
			{job.outputFormat === 'flac' && job.sourceIsLossless === false ? (
				<p className="note">
					The downloaded source is lossy. Saving it as FLAC cannot bring back
					the lost quality.
				</p>
			) : null}
			<div className="artwork-row">
				<div className="artwork-thumb">
					{customArtworkUrl ? (
						<img
							key={customArtworkUrl}
							src={customArtworkUrl}
							alt="Custom artwork"
						/>
					) : job.jobId ? (
						<img
							src={`${API_BASE}/api/job/${job.jobId}/artwork`}
							alt="Track artwork"
						/>
					) : (
						<span>No artwork</span>
					)}
				</div>
				<div className="artwork-actions">
					<label className="btn-secondary btn-small artwork-upload">
						<input
							ref={artworkInputRef}
							type="file"
							accept="image/*"
							disabled={isLoading}
							onChange={(e) => setCustomArtwork(e.target.files?.[0] || null)}
						/>
						<ImageUp />
						<span>Change artwork</span>
					</label>
					{customArtwork ? (
						<button
							type="button"
							className="btn-text"
							disabled={isLoading}
							onClick={() => {
								setCustomArtwork(null);
								if (artworkInputRef.current) {
									artworkInputRef.current.value = '';
								}
							}}
						>
							<RotateCcw />
							Reset artwork
						</button>
					) : job.hasExistingArtwork && job.jobId ? (
						<button
							type="button"
							className="btn-text existing-cover-button"
							disabled={isLoading}
							onClick={() => void copyExistingArtwork()}
						>
							<img
								src={`${API_BASE}/api/job/${job.jobId}/existing-artwork`}
								alt=""
								className="existing-cover"
							/>
							Use the file's cover
						</button>
					) : null}
				</div>
			</div>

			<div className="tag-fields">
				{(
					[
						{
							key: 'title',
							label: 'Title',
							placeholder: 'Track title',
						},
						{
							key: 'artist',
							label: 'Artist',
							placeholder: 'Artist name',
						},
						{
							key: 'album',
							label: 'Album',
							placeholder: 'Album name',
						},
						{ key: 'genre', label: 'Genre', placeholder: 'Genre' },
					] as const
				).map(({ key, label, placeholder }) => {
					const currentValue = metadata[key] || '';
					const defaultValue = defaultMetadataValues[key] || '';
					const isDirty = currentValue !== defaultValue;
					const existingValue =
						existingTagRows.find((row) => row.key === key)?.existingValue ?? '';
					return (
						<div className={`field field-${key}`} key={key}>
							<label htmlFor={`meta-${key}`}>{label}</label>
							<div className={`field-with-reset${isDirty ? ' has-reset' : ''}`}>
								<input
									id={`meta-${key}`}
									type="text"
									value={currentValue}
									disabled={isLoading}
									onChange={(e) =>
										setMetadata((prev) => ({
											...prev,
											[key]: e.target.value,
										}))
									}
									placeholder={placeholder}
								/>
								{isDirty ? (
									<button
										type="button"
										className="btn-reset-field"
										disabled={isLoading}
										title={`Reset ${label.toLowerCase()} to SoundCloud's`}
										aria-label={`Reset ${label.toLowerCase()} to SoundCloud's`}
										onClick={() =>
											setMetadata((prev) => ({
												...prev,
												[key]: defaultValue,
											}))
										}
									>
										<RotateCcw size={16} />
									</button>
								) : null}
							</div>
							{existingValue && existingValue !== currentValue ? (
								<p className="field-existing">
									<span className="field-existing-value">
										In the file: {existingValue}
									</span>
									<button
										type="button"
										className="btn-text"
										disabled={isLoading}
										aria-label={`Use the file's ${label.toLowerCase()}`}
										onClick={() =>
											setMetadata((prev) => ({
												...prev,
												[key]: existingValue,
											}))
										}
									>
										<ArrowUp />
										Use
									</button>
								</p>
							) : null}
						</div>
					);
				})}
			</div>

			<div className="filename-block">
				<p className="filename-preview">
					<KeepHeight
						reserve={
							tagsBeforeCleanup && (
								<FilenamePreview
									filename={filenamePreviewFor(tagsBeforeCleanup)}
								/>
							)
						}
					>
						<FilenamePreview filename={outputFilenamePreview} />
					</KeepHeight>
				</p>
				<label className="checkbox-row" htmlFor="name-as-artist-title">
					<input
						id="name-as-artist-title"
						type="checkbox"
						checked={nameAsArtistTitle}
						disabled={isLoading}
						onChange={(e) => updateNameAsArtistTitle(e.target.checked)}
					/>
					<span>Name the file "Artist - Title"</span>
				</label>
			</div>

			<div className="form-actions">
				<button type="submit" className="btn-primary" disabled={isLoading}>
					{isLoading ? (
						<>
							<span className="spinner" aria-hidden="true" />
							Writing tags
						</>
					) : (
						<>
							<Save />
							Write tags
						</>
					)}
				</button>
				{hasExistingMetadata ? (
					<button
						type="button"
						className="btn-secondary"
						disabled={isLoading}
						title="Save the file with the tags it came with"
						onClick={() => void processMetadata(true)}
					>
						<FileCheck />
						Keep the file's tags
					</button>
				) : null}
				{canUndoCleanup ? (
					<button
						type="button"
						className="btn-text btn-cleanup"
						disabled={isLoading}
						title="Put back the tags as they were before the cleanup"
						onClick={() => {
							setMetadata(tagCleanup.before);
							setTagCleanup(null);
						}}
					>
						<Undo2 />
						<span className="btn-cleanup-label">Undo cleanup</span>
					</button>
				) : canCleanupMetadata ? (
					<button
						type="button"
						className="btn-text btn-cleanup"
						disabled={isLoading}
						title="Remove promo text like [FREE DL] and artist names repeated in the title"
						onClick={() => {
							const cleaned = cleanMetadataFields(metadata);
							setTagCleanup({ before: metadata, after: cleaned });
							setMetadata(cleaned);
						}}
					>
						<Eraser />
						<span className="btn-cleanup-label">Clean up tags</span>
					</button>
				) : null}
			</div>
		</form>
	);
}
