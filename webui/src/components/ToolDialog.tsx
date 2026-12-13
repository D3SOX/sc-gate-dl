import { X } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
import './ToolDialog.css';

type ToolDialogProps = {
	open: boolean;
	title: string;
	onClose: () => void;
	children: ReactNode;
	/** Stays at the bottom while the body scrolls. */
	footer?: ReactNode;
};

/** A modal panel for the server menu's tools; Escape and the X close it. */
export function ToolDialog({
	open,
	title,
	onClose,
	children,
	footer,
}: ToolDialogProps) {
	const ref = useRef<HTMLDialogElement>(null);

	useEffect(() => {
		const dialog = ref.current;
		if (!dialog) return;
		if (open && !dialog.open) dialog.showModal();
		if (!open && dialog.open) dialog.close();
	}, [open]);

	return (
		<dialog
			ref={ref}
			className="tool-dialog"
			aria-label={title}
			onClose={onClose}
		>
			<header className="tool-dialog-header">
				<h2 className="tool-dialog-title">{title}</h2>
				<button
					type="button"
					className="btn-icon"
					aria-label="Close"
					title="Close"
					onClick={onClose}
				>
					<X size={20} />
				</button>
			</header>
			<div className="tool-dialog-body">{children}</div>
			{footer ? <footer className="tool-dialog-footer">{footer}</footer> : null}
		</dialog>
	);
}
