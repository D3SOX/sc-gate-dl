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

/** A modal panel for the server menu's tools; Escape, the X and a click outside close it. */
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

	// A press that starts inside, say selecting text, must not close it on release.
	const pressedOutside = useRef(false);
	const isOutside = (event: React.PointerEvent | React.MouseEvent) => {
		const box = event.currentTarget.getBoundingClientRect();
		return (
			event.target === event.currentTarget &&
			(event.clientX < box.left ||
				event.clientX > box.right ||
				event.clientY < box.top ||
				event.clientY > box.bottom)
		);
	};

	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: Escape is the keyboard way out, and the dialog handles it.
		<dialog
			ref={ref}
			className="tool-dialog"
			aria-label={title}
			onClose={onClose}
			onPointerDown={(event) => {
				pressedOutside.current = isOutside(event);
			}}
			onClick={(event) => {
				if (pressedOutside.current && isOutside(event)) onClose();
				pressedOutside.current = false;
			}}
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
