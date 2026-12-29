import type RFB from '@novnc/novnc';
import {
	CircleQuestionMark,
	ClipboardPaste,
	Ellipsis,
	KeyRound,
	Maximize2,
	Minimize2,
	Minus,
	Monitor,
	Plug,
	Plus,
	Send,
	Unplug,
	X,
} from 'lucide-react';
import {
	type CSSProperties,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from 'react';
import { errorMessage } from './apiBase';
import { createMobileRemoteControls } from './mobileRemoteControls';
import {
	browserPasswordStorageKey,
	browserRememberStorageKey,
	browserViewWebSocketUrl,
	normalizedRemotePointer,
	REMOTE_POINTER_RELEASE_EVENT,
	remotePointerClientPosition,
} from './remoteBrowser';
import {
	clampPanelGeometry,
	DEFAULT_REMOTE_ASPECT_RATIO,
	defaultPanelGeometry,
	movePanelGeometry,
	parseStoredPanelGeometry,
	type ResizeEdges,
	resizePanelGeometry,
	restorePanelGeometryForDrag,
} from './remoteBrowserGeometry';
import { readStorage, removeStorage, writeStorage } from './storage';
import './RemoteBrowserPanel.css';

type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'error';

const STATUS_LABELS: Record<ConnectionStatus, string> = {
	idle: 'Not connected',
	connecting: 'Connecting…',
	connected: 'Connected',
	error: 'Connection failed',
};

type RemoteBrowserPanelProps = {
	open: boolean;
	viewUrl: string;
	onOpen: () => void;
	onClose: () => void;
};

const GEOMETRY_STORAGE_KEY = 'sc-gate-dl-vnc-panel-geometry-v2';
const MIN_ZOOM = 1;
const MAX_ZOOM = 2;
const ZOOM_STEP = 0.25;
const FINE_ZOOM_STEP = 0.05;
const ZOOM_DRAG_PER_PIXEL = FINE_ZOOM_STEP / 20;
const RESIZE_HANDLES: { className: string; edges: ResizeEdges }[] = [
	{ className: 'north-east', edges: { north: true } },
	{ className: 'north-west', edges: { north: true, west: true } },
	{ className: 'south-east', edges: {} },
	{ className: 'south-west', edges: { west: true } },
];

type ZoomAnchor = {
	x: number;
	y: number;
	scrollLeft: number;
	scrollTop: number;
	previousZoom: number;
};

const viewport = () => ({
	width: window.innerWidth,
	height: window.innerHeight,
});

/** Follows the pointer everywhere until its button is released. */
function trackDrag(onMove: (event: PointerEvent) => void, onEnd: () => void) {
	const handleEnd = () => {
		window.removeEventListener('pointermove', onMove);
		window.removeEventListener('pointerup', handleEnd);
		window.removeEventListener('pointercancel', handleEnd);
		onEnd();
	};
	window.addEventListener('pointermove', onMove);
	window.addEventListener('pointerup', handleEnd);
	window.addEventListener('pointercancel', handleEnd);
}

export function RemoteBrowserPanel({
	open,
	viewUrl,
	onOpen,
	onClose,
}: RemoteBrowserPanelProps) {
	const screenRef = useRef<HTMLDivElement>(null);
	const screenContainerRef = useRef<HTMLDivElement>(null);
	const panelRef = useRef<HTMLElement>(null);
	const rfbRef = useRef<RFB | null>(null);
	const connectionGenerationRef = useRef(0);
	const aspectRatioRef = useRef(DEFAULT_REMOTE_ASPECT_RATIO);
	const remotePointerPositionRef = useRef<{ x: number; y: number } | null>(
		null,
	);
	const zoomRef = useRef(1);
	const zoomAnchorRef = useRef<ZoomAnchor | null>(null);
	/** The panel's place while it is not maximized. */
	const [geometry, setGeometry] = useState(
		() =>
			parseStoredPanelGeometry(readStorage(GEOMETRY_STORAGE_KEY), viewport()) ??
			defaultPanelGeometry(viewport()),
	);
	const geometryRef = useRef(geometry);
	/** Until the user places the panel, it takes the remote screen's size. */
	const placedByUserRef = useRef(readStorage(GEOMETRY_STORAGE_KEY) !== null);
	const [maximized, setMaximized] = useState(false);
	const [zoom, setZoom] = useState(1);
	const [shiftHeld, setShiftHeld] = useState(false);
	const [altHeld, setAltHeld] = useState(false);
	/** Why the paste form is open, which is there when the clipboard gave no text. */
	const [clipboard, setClipboard] = useState<'empty' | 'unreadable' | null>(
		null,
	);
	const [clipboardText, setClipboardText] = useState('');
	const [password, setPassword] = useState('');
	const [remember, setRemember] = useState(true);
	const [status, setStatus] = useState<ConnectionStatus>('idle');
	const [error, setError] = useState<string | null>(null);
	const [hasStoredPassword, setHasStoredPassword] = useState(false);
	const menuRef = useRef<HTMLDivElement>(null);
	const connectionActive = status === 'connected' || status === 'connecting';

	// Popovers live in the top layer, so the closed panel's inert and hidden
	// state doesn't hide them.
	useEffect(() => {
		if (open) return;
		for (const popover of panelRef.current?.querySelectorAll<HTMLElement>(
			':popover-open',
		) ?? []) {
			popover.hidePopover();
		}
	}, [open]);

	// noVNC fits the screen to its getBoundingClientRect(), which includes the
	// closed panel's shrink transform. A rescale while closed (for example when
	// the tab becomes visible again) leaves a tiny screen that the transform-only
	// open animation never corrects, so refit once the panel has fully opened.
	useEffect(() => {
		const panel = panelRef.current;
		if (!open || !panel) return;
		let cancelled = false;
		Promise.all((panel.getAnimations?.() ?? []).map((a) => a.finished))
			.then(() => {
				const rfb = rfbRef.current;
				// Reassigning scaleViewport is noVNC's public way to rescale.
				if (!cancelled && rfb) rfb.scaleViewport = true;
			})
			.catch(() => {
				// Closing again cancels the transition; the next open refits.
			});
		return () => {
			cancelled = true;
		};
	}, [open]);

	const updateGeometry = useCallback((nextGeometry: typeof geometry) => {
		geometryRef.current = nextGeometry;
		setGeometry(nextGeometry);
	}, []);

	useEffect(() => {
		const handleResize = () =>
			updateGeometry(
				clampPanelGeometry(
					geometryRef.current,
					viewport(),
					aspectRatioRef.current,
				),
			);
		window.addEventListener('resize', handleResize);
		return () => window.removeEventListener('resize', handleResize);
	}, [updateGeometry]);

	const beginPointerInteraction = (
		event: ReactPointerEvent,
		edges?: ResizeEdges,
	) => {
		if (event.button !== 0) return;
		if (
			!edges &&
			event.target instanceof Element &&
			event.target.closest('button, [popover]')
		) {
			return;
		}
		event.preventDefault();
		let start = geometryRef.current;
		let startX = event.clientX;
		let startY = event.clientY;
		let pendingRestore = maximized;
		let moved = false;
		const previousUserSelect = document.body.style.userSelect;
		document.body.style.userSelect = 'none';

		trackDrag(
			({ clientX, clientY }) => {
				if (pendingRestore) {
					if (Math.hypot(clientX - startX, clientY - startY) <= 3) return;
					start = restorePanelGeometryForDrag(
						geometryRef.current,
						{ x: clientX, y: clientY },
						viewport(),
						aspectRatioRef.current,
					);
					startX = clientX;
					startY = clientY;
					pendingRestore = false;
					setMaximized(false);
				}
				moved = true;
				const deltaX = clientX - startX;
				const deltaY = clientY - startY;
				updateGeometry(
					edges
						? resizePanelGeometry(
								start,
								deltaX,
								deltaY,
								edges,
								viewport(),
								aspectRatioRef.current,
							)
						: movePanelGeometry(
								start,
								deltaX,
								deltaY,
								viewport(),
								aspectRatioRef.current,
							),
				);
			},
			() => {
				document.body.style.userSelect = previousUserSelect;
				if (!moved) return;
				placedByUserRef.current = true;
				writeStorage(GEOMETRY_STORAGE_KEY, JSON.stringify(geometryRef.current));
			},
		);
	};

	const disconnect = useCallback(() => {
		connectionGenerationRef.current += 1;
		rfbRef.current?.disconnect();
		rfbRef.current = null;
	}, []);

	const connect = useCallback(
		async (credential: string, rememberCredential: boolean) => {
			const target = screenRef.current;
			if (!target || !credential) return;

			disconnect();
			const generation = connectionGenerationRef.current;
			setStatus('connecting');
			setError(null);

			try {
				const { default: RFBClient } = await import('@novnc/novnc');
				if (generation !== connectionGenerationRef.current) return;

				let authenticationFailed = false;
				const rfb = new RFBClient(target, browserViewWebSocketUrl(viewUrl), {
					credentials: { password: credential },
				});
				rfb.scaleViewport = true;
				rfb.background = '#0a0a0f';
				rfb.addEventListener('connect', () => {
					if (generation !== connectionGenerationRef.current) return;
					setStatus('connected');
					const canvas = target.querySelector('canvas');
					if (canvas?.width && canvas.height) {
						aspectRatioRef.current = canvas.width / canvas.height;
						updateGeometry(
							placedByUserRef.current
								? clampPanelGeometry(
										geometryRef.current,
										viewport(),
										aspectRatioRef.current,
									)
								: defaultPanelGeometry(viewport(), canvas.width, canvas.height),
						);
					}
					const passwordKey = browserPasswordStorageKey(viewUrl);
					if (!rememberCredential) removeStorage(passwordKey);
					setHasStoredPassword(
						rememberCredential && writeStorage(passwordKey, credential),
					);
				});
				rfb.addEventListener('securityfailure', () => {
					if (generation !== connectionGenerationRef.current) return;
					authenticationFailed = true;
					setHasStoredPassword(false);
					removeStorage(browserPasswordStorageKey(viewUrl));
					setStatus('error');
					setError('Authentication failed. Check the viewer password.');
				});
				rfb.addEventListener('disconnect', (disconnectEvent) => {
					if (generation !== connectionGenerationRef.current) return;
					if (rfbRef.current === rfb) rfbRef.current = null;
					const clean = (disconnectEvent as CustomEvent<{ clean?: boolean }>)
						.detail?.clean;
					if (authenticationFailed) return;
					if (clean) {
						setStatus('idle');
						return;
					}
					setStatus('error');
					setError('The remote browser connection closed.');
				});
				rfbRef.current = rfb;
			} catch (connectionError) {
				if (generation !== connectionGenerationRef.current) return;
				setStatus('error');
				setError(errorMessage(connectionError));
			}
		},
		[disconnect, updateGeometry, viewUrl],
	);

	useEffect(() => () => disconnect(), [disconnect]);

	useEffect(() => {
		const releaseRemotePointer = () => {
			const canvas = screenRef.current?.querySelector('canvas');
			const pointer = remotePointerPositionRef.current;
			if (!canvas || !pointer) return;
			const client = remotePointerClientPosition(
				pointer,
				canvas.getBoundingClientRect(),
			);
			canvas.dispatchEvent(
				new MouseEvent('mouseup', {
					bubbles: true,
					cancelable: true,
					view: window,
					clientX: client.x,
					clientY: client.y,
				}),
			);
		};
		window.addEventListener(REMOTE_POINTER_RELEASE_EVENT, releaseRemotePointer);
		window.addEventListener('blur', releaseRemotePointer);
		return () => {
			window.removeEventListener(
				REMOTE_POINTER_RELEASE_EVENT,
				releaseRemotePointer,
			);
			window.removeEventListener('blur', releaseRemotePointer);
		};
	}, []);

	useEffect(() => {
		if (!open || rfbRef.current) return;

		const rememberPreference =
			readStorage(browserRememberStorageKey(viewUrl)) !== 'false';
		const remembered =
			(rememberPreference && readStorage(browserPasswordStorageKey(viewUrl))) ||
			'';
		setPassword(remembered);
		setRemember(rememberPreference);
		setHasStoredPassword(Boolean(remembered));
		if (remembered) void connect(remembered, true);
	}, [connect, open, viewUrl]);

	useEffect(() => {
		if (!open) return;
		const closeOnEscape = (event: KeyboardEvent) => {
			if (
				event.key === 'Escape' &&
				!event.defaultPrevented &&
				!document.querySelector(':popover-open, dialog:modal')
			) {
				onClose();
			}
		};
		const updateModifiers = (event: KeyboardEvent) => {
			setShiftHeld(event.shiftKey);
			setAltHeld(event.altKey);
		};
		const clearModifiers = () => {
			setShiftHeld(false);
			setAltHeld(false);
		};
		window.addEventListener('keydown', closeOnEscape);
		// Captured, because noVNC keeps the keys pressed on its screen to itself.
		window.addEventListener('keydown', updateModifiers, true);
		window.addEventListener('keyup', updateModifiers, true);
		window.addEventListener('blur', clearModifiers);
		return () => {
			window.removeEventListener('keydown', closeOnEscape);
			window.removeEventListener('keydown', updateModifiers, true);
			window.removeEventListener('keyup', updateModifiers, true);
			window.removeEventListener('blur', clearModifiers);
		};
	}, [onClose, open]);

	useLayoutEffect(() => {
		const screen = screenContainerRef.current;
		const anchor = zoomAnchorRef.current;
		if (!screen || !anchor) return;
		const ratio = zoom / anchor.previousZoom;
		screen.scrollLeft = (anchor.scrollLeft + anchor.x) * ratio - anchor.x;
		screen.scrollTop = (anchor.scrollTop + anchor.y) * ratio - anchor.y;
		zoomAnchorRef.current = null;
	}, [zoom]);

	const updateRememberPreference = (value: boolean) => {
		setRemember(value);
		writeStorage(browserRememberStorageKey(viewUrl), String(value));
		if (!value) {
			setHasStoredPassword(false);
			removeStorage(browserPasswordStorageKey(viewUrl));
		}
	};

	const disconnectFromViewer = () => {
		disconnect();
		setStatus('idle');
		setError(null);
	};

	const forgetPassword = () => {
		setPassword('');
		updateRememberPreference(false);
		disconnectFromViewer();
	};

	const sendClipboardText = (text: string) => {
		const rfb = rfbRef.current;
		if (!rfb || !text) return;
		rfb.clipboardPasteFrom(text);
		setClipboardText('');
		setClipboard(null);
		setTimeout(() => {
			if (rfbRef.current !== rfb) return;
			rfb.focus();
			rfb.sendKey(0xffe3, 'ControlLeft', true);
			rfb.sendKey(0x76, 'KeyV');
			rfb.sendKey(0xffe3, 'ControlLeft', false);
		}, 100);
	};

	const pasteIntoRemoteBrowser = async () => {
		if (!rfbRef.current) return;
		try {
			const text = await navigator.clipboard.readText();
			if (text) {
				sendClipboardText(text);
				return;
			}
			setClipboard('empty');
		} catch {
			setClipboard('unreadable');
		}
	};

	const updateZoom = useCallback(
		(nextZoom: number, anchorPoint?: { x: number; y: number }) => {
			const screen = screenContainerRef.current;
			const clampedZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, nextZoom));
			if (clampedZoom === zoomRef.current) return;
			if (screen) {
				zoomAnchorRef.current = {
					x: anchorPoint?.x ?? screen.clientWidth / 2,
					y: anchorPoint?.y ?? screen.clientHeight / 2,
					scrollLeft: screen.scrollLeft,
					scrollTop: screen.scrollTop,
					previousZoom: zoomRef.current,
				};
			}
			zoomRef.current = clampedZoom;
			setZoom(clampedZoom);
		},
		[],
	);

	/** Marks a drag of the view, for its cursor and so the pointer stays put. */
	const setInteraction = useCallback(
		(kind: 'pan' | 'zoom', active: boolean) => {
			const screen = screenContainerRef.current;
			if (!screen) return;
			if (active) screen.dataset.interaction = kind;
			else if (screen.dataset.interaction === kind) {
				delete screen.dataset.interaction;
			}
		},
		[],
	);

	useEffect(() => {
		const screen = screenContainerRef.current;
		if (!screen) return;

		const handleWheel = (event: WheelEvent) => {
			if (!event.altKey || event.deltaY === 0) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			const bounds = screen.getBoundingClientRect();
			updateZoom(
				zoomRef.current + (event.deltaY < 0 ? FINE_ZOOM_STEP : -FINE_ZOOM_STEP),
				{
					x: event.clientX - bounds.left - screen.clientLeft,
					y: event.clientY - bounds.top - screen.clientTop,
				},
			);
		};
		screen.addEventListener('wheel', handleWheel, {
			capture: true,
			passive: false,
		});
		return () => screen.removeEventListener('wheel', handleWheel, true);
	}, [updateZoom]);

	useEffect(() => {
		const screen = screenContainerRef.current;
		if (!screen) return;

		const dispatchRemoteMouse = (
			type: 'mousedown' | 'mousemove' | 'mouseup',
			clientX: number,
			clientY: number,
			button = 0,
			buttons = 0,
		) => {
			const canvas = screenRef.current?.querySelector('canvas');
			if (!canvas) return;
			remotePointerPositionRef.current = normalizedRemotePointer(
				{ x: clientX, y: clientY },
				canvas.getBoundingClientRect(),
			);
			canvas.dispatchEvent(
				new MouseEvent(type, {
					bubbles: true,
					cancelable: true,
					view: window,
					button,
					buttons,
					clientX,
					clientY,
				}),
			);
		};

		const currentRemotePointer = (canvas: HTMLCanvasElement) => {
			return remotePointerClientPosition(
				remotePointerPositionRef.current,
				canvas.getBoundingClientRect(),
			);
		};

		const clickRemote = (button: 0 | 2) => {
			const canvas = screenRef.current?.querySelector('canvas');
			if (!canvas) return;
			const { x, y } = currentRemotePointer(canvas);
			const buttons = button === 2 ? 2 : 1;
			dispatchRemoteMouse('mousedown', x, y, button, buttons);
			dispatchRemoteMouse('mouseup', x, y, button);
		};

		const controls = createMobileRemoteControls({
			getZoom: () => zoomRef.current,
			schedule: (callback, delay) => {
				const timer = window.setTimeout(callback, delay);
				return () => window.clearTimeout(timer);
			},
			movePointerBy: (deltaX, deltaY) => {
				const canvas = screenRef.current?.querySelector('canvas');
				if (!canvas) return;
				const current = currentRemotePointer(canvas);
				const bounds = canvas.getBoundingClientRect();
				dispatchRemoteMouse(
					'mousemove',
					Math.min(
						Math.max(current.x + deltaX, bounds.left),
						bounds.left + bounds.width - 1,
					),
					Math.min(
						Math.max(current.y + deltaY, bounds.top),
						bounds.top + bounds.height - 1,
					),
				);
			},
			click: clickRemote,
			panBy: (deltaX, deltaY) => {
				screen.scrollLeft -= deltaX;
				screen.scrollTop -= deltaY;
			},
			setPanning: (active) => setInteraction('pan', active),
			zoomBy: (deltaY, anchorX, anchorY) => {
				const bounds = screen.getBoundingClientRect();
				updateZoom(zoomRef.current + deltaY * ZOOM_DRAG_PER_PIXEL, {
					x: anchorX - bounds.left - screen.clientLeft,
					y: anchorY - bounds.top - screen.clientTop,
				});
			},
			setZooming: (active) => setInteraction('zoom', active),
		});

		const handleTouch = (event: TouchEvent) => {
			event.preventDefault();
			event.stopImmediatePropagation();
			const touches = Array.from(event.touches);
			if (event.type === 'touchstart') controls.start(touches);
			else if (event.type === 'touchmove') controls.move(touches);
			else if (event.type === 'touchend') controls.end(touches);
			else controls.cancel();
		};
		const types = [
			'touchstart',
			'touchmove',
			'touchend',
			'touchcancel',
		] as const;
		for (const type of types) {
			screen.addEventListener(type, handleTouch, {
				capture: true,
				passive: false,
			});
		}
		return () => {
			controls.cancel();
			for (const type of types) {
				screen.removeEventListener(type, handleTouch, true);
			}
		};
	}, [setInteraction, updateZoom]);

	const beginViewportPan = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		const screen = screenContainerRef.current;
		if (!screen) return;
		event.preventDefault();
		event.stopPropagation();
		const startX = event.clientX;
		const startY = event.clientY;
		const startScrollLeft = screen.scrollLeft;
		const startScrollTop = screen.scrollTop;
		setInteraction('pan', true);
		trackDrag(
			({ clientX, clientY }) => {
				screen.scrollLeft = startScrollLeft - (clientX - startX);
				screen.scrollTop = startScrollTop - (clientY - startY);
			},
			() => setInteraction('pan', false),
		);
	};

	const beginViewportZoom = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.button !== 0 || !event.isPrimary) return;
		const screen = screenContainerRef.current;
		if (!screen) return;
		const startX = event.clientX;
		const startY = event.clientY;
		const startZoom = zoomRef.current;
		const bounds = screen.getBoundingClientRect();
		const anchor = {
			x: startX - bounds.left - screen.clientLeft,
			y: startY - bounds.top - screen.clientTop,
		};
		event.preventDefault();
		event.stopPropagation();
		setInteraction('zoom', true);
		trackDrag(
			({ clientY }) => {
				const nextZoom = startZoom + (startY - clientY) * ZOOM_DRAG_PER_PIXEL;
				updateZoom(Math.round(nextZoom * 100) / 100, anchor);
			},
			() => setInteraction('zoom', false),
		);
	};

	const trackRemotePointer = (event: ReactPointerEvent) => {
		if (event.shiftKey || event.altKey || event.pointerType === 'touch') return;
		const canvas = screenRef.current?.querySelector('canvas');
		if (!canvas) return;
		remotePointerPositionRef.current = normalizedRemotePointer(
			{ x: event.clientX, y: event.clientY },
			canvas.getBoundingClientRect(),
		);
	};

	const placement = maximized ? { x: 0, y: 0, ...viewport() } : geometry;
	const panelStyle = {
		left: placement.x,
		top: placement.y,
		width: placement.width,
		height: placement.height,
		// The launcher's centre, which the panel grows out of.
		'--remote-browser-origin-x': `${window.innerWidth - 38 - placement.x}px`,
		'--remote-browser-origin-y': `${38 - placement.y}px`,
	} as CSSProperties;

	return (
		<>
			<button
				type="button"
				className={`remote-browser-launcher${open ? ' is-open' : ''}${maximized ? ' is-maximized' : ''}`}
				onClick={open ? onClose : onOpen}
				aria-expanded={open}
				aria-controls="remote-browser-panel"
				title={open ? 'Close remote browser' : 'Open remote browser'}
			>
				<Monitor aria-hidden="true" />
				<span className={`remote-browser-launcher-dot is-${status}`} />
			</button>

			<section
				id="remote-browser-panel"
				ref={panelRef}
				className={`remote-browser-panel${open ? ' is-open' : ''}${maximized ? ' is-maximized' : ''}`}
				style={panelStyle}
				role="dialog"
				aria-hidden={!open}
				inert={!open}
				aria-labelledby="remote-browser-title"
			>
				<header
					className="remote-browser-toolbar"
					role="toolbar"
					aria-label="Remote browser window controls"
					onPointerDown={(event) => beginPointerInteraction(event)}
					onDoubleClick={(event) => {
						if (
							event.target instanceof Element &&
							event.target.closest('button, [popover]')
						) {
							return;
						}
						setMaximized(!maximized);
					}}
				>
					<div className="remote-browser-toolbar-heading">
						<h2 id="remote-browser-title">Remote browser</h2>
						<button
							type="button"
							className="remote-browser-icon-button remote-browser-help-trigger"
							popoverTarget="remote-browser-controls-help"
							aria-label="How to control the remote browser"
							title="Controls help"
						>
							<CircleQuestionMark />
						</button>
						<div
							id="remote-browser-controls-help"
							className="remote-browser-popover remote-browser-help-panel"
							popover="auto"
						>
							<p className="remote-browser-help-heading">Mouse</p>
							<dl>
								<dt>Click or drag</dt>
								<dd>Use the remote browser</dd>
								<dt>
									<kbd>Shift</kbd> + drag
								</dt>
								<dd>Pan the view</dd>
								<dt>
									<kbd>Alt</kbd> + scroll or drag
								</dt>
								<dd>Zoom</dd>
							</dl>
							<p className="remote-browser-help-heading">Touch</p>
							<dl>
								<dt>Drag</dt>
								<dd>Move the pointer</dd>
								<dt>Tap</dt>
								<dd>Click at the pointer</dd>
								<dt>Hold and release</dt>
								<dd>Right-click</dd>
								<dt>Hold, then drag</dt>
								<dd>Zoom</dd>
								<dt>Two fingers</dt>
								<dd>Pan while zoomed</dd>
							</dl>
						</div>
						<span
							className={`remote-browser-status is-${status}`}
							role="status"
							title={STATUS_LABELS[status]}
						>
							<span className="remote-browser-status-dot" aria-hidden="true" />
							<span className="remote-browser-status-label">
								{STATUS_LABELS[status]}
							</span>
						</span>
					</div>
					<div className="remote-browser-toolbar-actions">
						<fieldset className="remote-browser-zoom" aria-label="Browser zoom">
							<button
								type="button"
								className="remote-browser-icon-button"
								onClick={() => updateZoom(zoomRef.current - ZOOM_STEP)}
								disabled={zoom <= MIN_ZOOM}
								aria-label="Zoom out"
								title="Zoom out"
							>
								<Minus />
							</button>
							<button
								type="button"
								className="remote-browser-zoom-reset"
								onClick={() => updateZoom(1)}
								aria-label={`Zoom ${Math.round(zoom * 100)}%, reset`}
								title="Reset zoom"
							>
								{Math.round(zoom * 100)}%
							</button>
							<button
								type="button"
								className="remote-browser-icon-button"
								onClick={() => updateZoom(zoomRef.current + ZOOM_STEP)}
								disabled={zoom >= MAX_ZOOM}
								aria-label="Zoom in"
								title="Zoom in"
							>
								<Plus />
							</button>
						</fieldset>
						{connectionActive ? (
							<button
								type="button"
								className="remote-browser-icon-button remote-browser-paste"
								onClick={() => void pasteIntoRemoteBrowser()}
								disabled={status !== 'connected'}
								aria-label="Paste clipboard into remote browser"
								title="Paste clipboard into remote browser"
							>
								<ClipboardPaste />
								<span className="remote-browser-button-label">Paste</span>
							</button>
						) : null}
						{connectionActive || hasStoredPassword ? (
							<>
								<button
									type="button"
									className="remote-browser-icon-button remote-browser-more"
									popoverTarget="remote-browser-menu"
									aria-label="More connection actions"
									title="More"
								>
									<Ellipsis />
								</button>
								<div
									id="remote-browser-menu"
									ref={menuRef}
									className="remote-browser-popover remote-browser-menu"
									popover="auto"
								>
									{connectionActive ? (
										<button
											type="button"
											className="menu-item"
											onClick={() => {
												menuRef.current?.hidePopover();
												disconnectFromViewer();
											}}
										>
											<Unplug />
											Disconnect
										</button>
									) : null}
									{hasStoredPassword ? (
										<button
											type="button"
											className="menu-item"
											onClick={() => {
												menuRef.current?.hidePopover();
												forgetPassword();
											}}
										>
											<KeyRound />
											Forget saved password
											<span className="menu-hint">
												Also disconnects this device.
											</span>
										</button>
									) : null}
								</div>
							</>
						) : null}
						<span className="remote-browser-toolbar-divider" />
						<button
							type="button"
							className="remote-browser-icon-button"
							onClick={() => setMaximized(!maximized)}
							aria-label={
								maximized ? 'Restore browser window' : 'Maximize browser window'
							}
							title={maximized ? 'Restore' : 'Maximize'}
						>
							{maximized ? <Minimize2 /> : <Maximize2 />}
						</button>
						<button
							type="button"
							className="remote-browser-icon-button"
							onClick={onClose}
							aria-label="Close browser"
							title="Close"
						>
							<X />
						</button>
					</div>
				</header>

				{clipboard && status === 'connected' ? (
					<form
						className="remote-browser-clipboard"
						onSubmit={(event) => {
							event.preventDefault();
							sendClipboardText(clipboardText);
						}}
						onKeyDown={(event) => {
							if (event.key === 'Escape') {
								// Close only this form, not the whole panel.
								event.stopPropagation();
								setClipboard(null);
							} else if (
								event.key === 'Enter' &&
								(event.ctrlKey || event.metaKey)
							) {
								event.preventDefault();
								sendClipboardText(clipboardText);
							}
						}}
					>
						<div className="field">
							<label htmlFor="remote-browser-clipboard-text">
								Paste into the remote browser
							</label>
							<p className="field-hint">
								{clipboard === 'empty'
									? 'The clipboard is empty.'
									: "The Web UI can't read your clipboard here."}{' '}
								Paste the text below and send it.
							</p>
							<textarea
								id="remote-browser-clipboard-text"
								value={clipboardText}
								onChange={(event) => setClipboardText(event.target.value)}
								// biome-ignore lint/a11y/noAutofocus: the form opens on request to take a paste.
								autoFocus
							/>
						</div>
						<div className="remote-browser-clipboard-actions">
							<button
								type="button"
								className="btn-secondary btn-small"
								onClick={() => setClipboard(null)}
							>
								<X />
								Cancel
							</button>
							<button
								type="submit"
								className="btn-primary btn-small"
								disabled={!clipboardText}
							>
								<Send />
								Send
							</button>
						</div>
					</form>
				) : null}

				<div
					className={`remote-browser-screen${shiftHeld ? ' is-shift-held' : ''}${altHeld ? ' is-alt-held' : ''}`}
					ref={screenContainerRef}
					onPointerDownCapture={(event) => {
						if (event.shiftKey) beginViewportPan(event);
						else if (event.altKey) beginViewportZoom(event);
						else trackRemotePointer(event);
					}}
					onPointerMoveCapture={(event) => {
						if (!event.currentTarget.dataset.interaction) {
							trackRemotePointer(event);
						}
					}}
				>
					<div
						className="remote-browser-viewport"
						ref={screenRef}
						style={{ width: `${zoom * 100}%`, height: `${zoom * 100}%` }}
					/>
				</div>

				{status !== 'connected' ? (
					<div className="remote-browser-login">
						<form
							className="remote-browser-login-card"
							onSubmit={(event) => {
								event.preventDefault();
								void connect(password, remember);
							}}
						>
							<span className="remote-browser-login-icon" aria-hidden="true">
								<Monitor />
							</span>
							<h3>Watch the server's browser</h3>
							<p className="field-hint remote-browser-login-hint">
								Connect with the VNC password you set on the server.
							</p>
							<div className="field">
								<label htmlFor="remote-browser-password">Viewer password</label>
								<div className="remote-browser-login-row">
									<input
										id="remote-browser-password"
										type="password"
										autoComplete="current-password"
										value={password}
										onChange={(event) => setPassword(event.target.value)}
										disabled={status === 'connecting'}
									/>
									<button
										type="submit"
										className="btn-primary"
										disabled={!password || status === 'connecting'}
									>
										{status === 'connecting' ? (
											<span className="spinner" aria-hidden="true" />
										) : (
											<Plug />
										)}
										{status === 'connecting' ? 'Connecting…' : 'Connect'}
									</button>
								</div>
							</div>
							<label className="checkbox-row">
								<input
									type="checkbox"
									checked={remember}
									onChange={(event) =>
										updateRememberPreference(event.target.checked)
									}
								/>
								<span>Remember on this device</span>
							</label>
							{error ? (
								<p className="remote-browser-error" role="alert">
									{error}
								</p>
							) : null}
						</form>
					</div>
				) : null}

				{!maximized &&
					RESIZE_HANDLES.map((handle) => (
						<div
							key={handle.className}
							className={`remote-browser-resize-handle is-${handle.className}`}
							onPointerDown={(event) =>
								beginPointerInteraction(event, handle.edges)
							}
						/>
					))}
			</section>
		</>
	);
}
