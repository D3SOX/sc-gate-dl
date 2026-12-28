import { Check, Link } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import type { SearchResult } from '../../../src/types';

/** Copies text, also on plain http, where browsers leave out navigator.clipboard. */
async function copyText(text: string): Promise<boolean> {
	if (window.isSecureContext && navigator.clipboard) {
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch {
			// Blocked by a permission policy: try the copy command below.
		}
	}
	const focused = document.activeElement;
	const area = document.createElement('textarea');
	area.value = text;
	area.readOnly = true;
	area.style.cssText = 'position:fixed;inset:0;opacity:0;pointer-events:none';
	document.body.append(area);
	area.select();
	const copied = document.execCommand('copy');
	area.remove();
	if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
	return copied;
}

export function CopyLinkButton({
	track,
	className,
}: {
	track: SearchResult;
	className: string;
}) {
	/** Shown on the button too, as a popover can cover the toast. */
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const timeout = setTimeout(() => setCopied(false), 2000);
		return () => clearTimeout(timeout);
	}, [copied]);

	const copy = async () => {
		if (await copyText(track.url)) {
			setCopied(true);
			toast.success('SoundCloud link copied', { id: 'copy-link' });
		} else {
			toast.error('Could not copy the link', {
				id: 'copy-link',
				description: track.url,
			});
		}
	};

	return (
		<button
			type="button"
			className={`btn-icon ${className}`}
			aria-label={`Copy SoundCloud link of ${track.title}`}
			title="Copy SoundCloud link"
			onClick={() => void copy()}
		>
			{copied ? <Check size={20} /> : <Link size={20} />}
		</button>
	);
}
