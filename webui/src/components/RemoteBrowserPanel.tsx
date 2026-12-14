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
import {
	createMobileRemoteControls,
	type MobileTouch,
} from './mobileRemoteControls';
import {
	browserPasswordStorageKey,
	browserRememberStorageKey,
	browserViewWebSocketUrl,
	markInternalRemotePointerRelease,
	normalizedRemotePointer,
	REMOTE_POINTER_RELEASE_EVENT,
	remotePointerClientPosition,
	shouldBlockRemoteMouseEvent,
} from './remoteBrowser';
import {
	clampPanelGeometry,
	DEFAULT_PANEL_CHROME_HEIGHT,
	DEFAULT_REMOTE_ASPECT_RATIO,
	defaultPanelGeometry,
	maximizedPanelGeometry,
	movePanelGeometry,
	parseStoredPanelGeometry,
	type ResizeEdges,
	resizePanelGeometry,
	restorePanelGeometryForDrag,
} from './remoteBrowserGeometry';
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
const initialGeometry = { x: 420, y: 68, width: 760, height: 560 };
const MIN_ZOOM = 1;
const MAX_ZOOM = 2;
const ZOOM_STEP = 0.25;
const FINE_ZOOM_STEP = 0.05;
const ZOOM_DRAG_PER_PIXEL = FINE_ZOOM_STEP / 20;
const TOUCH_LONG_PRESS_MS = 550;
const TOUCH_MOVE_TOLERANCE = 10;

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

export function RemoteBrowserPanel({
	open,
	viewUrl,
	onOpen,
	onClose,
}: RemoteBrowserPanelProps) {
	const screenRef = useRef<HTMLDivElement>(null);
	const screenContainerRef = useRef<HTMLDivElement>(null);
	const toolbarRef = useRef<HTMLElement>(null);
	const panelRef = useRef<HTMLElement>(null);
	const rfbRef = useRef<RFB | null>(null);
	const activeViewUrlRef = useRef(viewUrl);
	const connectionGenerationRef = useRef(0);
	const aspectRatioRef = useRef(DEFAULT_REMOTE_ASPECT_RATIO);
	const remoteSizeRef = useRef({ width: 1280, height: 720 });
	const chromeHeightRef = useRef(DEFAULT_PANEL_CHROME_HEIGHT);
	const [chromeHeight, setChromeHeight] = useState(DEFAULT_PANEL_CHROME_HEIGHT);
	const hasStoredGeometryRef = useRef(false);
	const geometryRef = useRef(initialGeometry);
	const restoredGeometryRef = useRef(initialGeometry);
	const maximizedRef = useRef(false);
	const remotePointerPositionRef = useRef<{ x: number; y: number } | null>(
		null,
	);
	const viewportInteractionRef = useRef<'pan' | 'zoom' | null>(null);
	const suppressRemoteClickRef = useRef(false);
	const zoomRef = useRef(1);
	const zoomAnchorRef = useRef<ZoomAnchor | null>(null);
	const [geometry, setGeometry] = useState(initialGeometry);
	const [maximized, setMaximized] = useState(false);
	const [zoom, setZoom] = useState(1);
	const [shiftHeld, setShiftHeld] = useState(false);
	const [altHeld, setAltHeld] = useState(false);
	const [clipboardOpen, setClipboardOpen] = useState(false);
	const [clipboardText, setClipboardText] = useState('');
	const [clipboardError, setClipboardError] = useState<string | null>(null);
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

	const rememberGeometry = useCallback(() => {
		try {
			localStorage.setItem(
				GEOMETRY_STORAGE_KEY,
				JSON.stringify(geometryRef.current),
			);
		} catch {
			// Storage may be unavailable in a restricted browser context.
		}
	}, []);

	const updateMaximized = useCallback((value: boolean) => {
		maximizedRef.current = value;
		setMaximized(value);
	}, []);

	const toggleMaximized = useCallback(() => {
		if (maximizedRef.current) {
			updateMaximized(false);
			updateGeometry(
				clampPanelGeometry(
					restoredGeometryRef.current,
					viewport(),
					aspectRatioRef.current,
					chromeHeightRef.current,
				),
			);
			return;
		}
		restoredGeometryRef.current = geometryRef.current;
		updateMaximized(true);
		updateGeometry(maximizedPanelGeometry(viewport()));
	}, [updateGeometry, updateMaximized]);

	useEffect(() => {
		const currentViewport = viewport();
		let restored = defaultPanelGeometry(currentViewport);
		try {
			const stored = localStorage.getItem(GEOMETRY_STORAGE_KEY);
			hasStoredGeometryRef.current = Boolean(stored);
			restored = parseStoredPanelGeometry(stored, currentViewport) ?? restored;
		} catch {
			// Storage may be unavailable in a restricted browser context.
		}
		updateGeometry(restored);
		restoredGeometryRef.current = restored;

		const handleResize = () => {
			if (maximizedRef.current) {
				updateGeometry(maximizedPanelGeometry(viewport()));
				return;
			}
			updateGeometry(
				clampPanelGeometry(
					geometryRef.current,
					viewport(),
					aspectRatioRef.current,
					chromeHeightRef.current,
				),
			);
			rememberGeometry();
		};
		window.addEventListener('resize', handleResize);
		return () => window.removeEventListener('resize', handleResize);
	}, [rememberGeometry, updateGeometry]);

	useEffect(() => {
		const toolbar = toolbarRef.current;
		if (!toolbar) return;
		const observer = new ResizeObserver(([entry]) => {
			const chromeHeight =
				entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height;
			if (!chromeHeight || chromeHeight === chromeHeightRef.current) return;
			chromeHeightRef.current = chromeHeight;
			setChromeHeight(chromeHeight);
			if (maximizedRef.current) return;
			const adjusted = clampPanelGeometry(
				geometryRef.current,
				viewport(),
				aspectRatioRef.current,
				chromeHeight,
			);
			restoredGeometryRef.current = adjusted;
			updateGeometry(adjusted);
			rememberGeometry();
		});
		observer.observe(toolbar);
		return () => observer.disconnect();
	}, [rememberGeometry, updateGeometry]);

	const beginPointerInteraction = useCallback(
		(event: ReactPointerEvent, edges?: ResizeEdges) => {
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
			let pendingMaximizedRestore = !edges && maximizedRef.current;
			const previousUserSelect = document.body.style.userSelect;
			document.body.style.userSelect = 'none';

			const handleMove = (moveEvent: PointerEvent) => {
				if (
					pendingMaximizedRestore &&
					Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) > 3
				) {
					start = restorePanelGeometryForDrag(
						restoredGeometryRef.current,
						{ x: moveEvent.clientX, y: moveEvent.clientY },
						viewport(),
						aspectRatioRef.current,
						chromeHeightRef.current,
					);
					startX = moveEvent.clientX;
					startY = moveEvent.clientY;
					pendingMaximizedRestore = false;
					updateMaximized(false);
					updateGeometry(start);
				}
				if (pendingMaximizedRestore) return;
				const deltaX = moveEvent.clientX - startX;
				const deltaY = moveEvent.clientY - startY;
				updateGeometry(
					edges
						? resizePanelGeometry(
								start,
								deltaX,
								deltaY,
								edges,
								viewport(),
								aspectRatioRef.current,
								chromeHeightRef.current,
							)
						: movePanelGeometry(
								start,
								deltaX,
								deltaY,
								viewport(),
								aspectRatioRef.current,
								chromeHeightRef.current,
							),
				);
			};
			const handleEnd = () => {
				document.body.style.userSelect = previousUserSelect;
				window.removeEventListener('pointermove', handleMove);
				window.removeEventListener('pointerup', handleEnd);
				window.removeEventListener('pointercancel', handleEnd);
				if (!maximizedRef.current) {
					restoredGeometryRef.current = geometryRef.current;
					rememberGeometry();
				}
			};

			window.addEventListener('pointermove', handleMove);
			window.addEventListener('pointerup', handleEnd);
			window.addEventListener('pointercancel', handleEnd);
		},
		[rememberGeometry, updateGeometry, updateMaximized],
	);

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
					shared: true,
				});
				rfb.scaleViewport = true;
				rfb.resizeSession = false;
				rfb.focusOnClick = true;
				rfb.background = '#0a0a0f';
				rfb.addEventListener('connect', () => {
					if (generation !== connectionGenerationRef.current) return;
					setStatus('connected');
					const canvas = target.querySelector('canvas');
					if (canvas?.width && canvas.height) {
						remoteSizeRef.current = {
							width: canvas.width,
							height: canvas.height,
						};
						aspectRatioRef.current = canvas.width / canvas.height;
						if (!maximizedRef.current && !hasStoredGeometryRef.current) {
							updateGeometry(
								defaultPanelGeometry(
									viewport(),
									canvas.width,
									canvas.height,
									chromeHeightRef.current,
								),
							);
						} else if (!maximizedRef.current) {
							updateGeometry(
								clampPanelGeometry(
									geometryRef.current,
									viewport(),
									aspectRatioRef.current,
									chromeHeightRef.current,
								),
							);
						}
					}
					try {
						if (rememberCredential) {
							localStorage.setItem(
								browserPasswordStorageKey(viewUrl),
								credential,
							);
						} else {
							localStorage.removeItem(browserPasswordStorageKey(viewUrl));
						}
						setHasStoredPassword(rememberCredential);
					} catch {
						// Storage may be unavailable in a restricted browser context.
					}
				});
				rfb.addEventListener('securityfailure', () => {
					if (generation !== connectionGenerationRef.current) return;
					authenticationFailed = true;
					setHasStoredPassword(false);
					try {
						localStorage.removeItem(browserPasswordStorageKey(viewUrl));
					} catch {
						// Storage may be unavailable in a restricted browser context.
					}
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
				setStatus('error');
				setError(
					connectionError instanceof Error
						? connectionError.message
						: 'Could not connect to the remote browser.',
				);
			}
		},
		[disconnect, updateGeometry, viewUrl],
	);

	useEffect(() => {
		if (activeViewUrlRef.current === viewUrl) return;
		activeViewUrlRef.current = viewUrl;
		disconnect();
		setStatus('idle');
		setError(null);
	}, [disconnect, viewUrl]);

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
				markInternalRemotePointerRelease(
					new MouseEvent('mouseup', {
						bubbles: true,
						cancelable: true,
						view: window,
						button: 0,
						buttons: 0,
						clientX: client.x,
						clientY: client.y,
					}),
				),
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

		let remembered = '';
		let rememberPreference = true;
		try {
			rememberPreference =
				localStorage.getItem(browserRememberStorageKey(viewUrl)) !== 'false';
			if (rememberPreference) {
				remembered =
					localStorage.getItem(browserPasswordStorageKey(viewUrl)) ?? '';
			}
		} catch {
			// Storage may be unavailable in a restricted browser context.
		}
		setPassword(remembered);
		setRemember(rememberPreference);
		setHasStoredPassword(Boolean(remembered));
		if (remembered) void connect(remembered, true);
	}, [connect, open, viewUrl]);

	useEffect(() => {
		if (!open) return;
		const handleKeyDown = (event: KeyboardEvent) => {
			if (
				event.key === 'Escape' &&
				!panelRef.current?.querySelector(':popover-open')
			) {
				onClose();
			}
			setShiftHeld(event.shiftKey);
			setAltHeld(event.altKey);
		};
		const handleKeyUp = (event: KeyboardEvent) => {
			setShiftHeld(event.shiftKey);
			setAltHeld(event.altKey);
		};
		const clearModifiers = () => {
			setShiftHeld(false);
			setAltHeld(false);
		};
		window.addEventListener('keydown', handleKeyDown);
		window.addEventListener('keyup', handleKeyUp);
		window.addEventListener('blur', clearModifiers);
		return () => {
			window.removeEventListener('keydown', handleKeyDown);
			window.removeEventListener('keyup', handleKeyUp);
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

	const forgetPassword = () => {
		try {
			localStorage.removeItem(browserPasswordStorageKey(viewUrl));
			localStorage.setItem(browserRememberStorageKey(viewUrl), 'false');
		} catch {
			// Storage may be unavailable in a restricted browser context.
		}
		setPassword('');
		setRemember(false);
		setHasStoredPassword(false);
		disconnect();
		setStatus('idle');
		setError(null);
	};

	const updateRememberPreference = (value: boolean) => {
		setRemember(value);
		if (!value) setHasStoredPassword(false);
		try {
			localStorage.setItem(browserRememberStorageKey(viewUrl), String(value));
			if (!value) {
				localStorage.removeItem(browserPasswordStorageKey(viewUrl));
			}
		} catch {
			// Keep the in-memory preference when storage is unavailable.
		}
	};

	const disconnectFromViewer = () => {
		disconnect();
		setStatus('idle');
		setError(null);
	};

	const sendClipboardText = (text: string) => {
		const rfb = rfbRef.current;
		if (!rfb || !text) return;
		rfb.clipboardPasteFrom(text);
		setClipboardText('');
		setClipboardError(null);
		setClipboardOpen(false);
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
			setClipboardError('The clipboard is empty.');
		} catch {
			setClipboardError(null);
		}
		setClipboardOpen(true);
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
		const blockRemoteMouse = (event: MouseEvent) => {
			if (
				!shouldBlockRemoteMouseEvent(
					event,
					Boolean(viewportInteractionRef.current),
					suppressRemoteClickRef.current,
				)
			) {
				return;
			}
			if (!viewportInteractionRef.current && event.type === 'mousedown') {
				suppressRemoteClickRef.current = false;
				return;
			}
			event.preventDefault();
			event.stopImmediatePropagation();
			if (event.type === 'click') suppressRemoteClickRef.current = false;
		};

		screen.addEventListener('wheel', handleWheel, {
			capture: true,
			passive: false,
		});
		for (const type of [
			'mousedown',
			'mousemove',
			'mouseup',
			'click',
		] as const) {
			screen.addEventListener(type, blockRemoteMouse, true);
		}
		return () => {
			screen.removeEventListener('wheel', handleWheel, true);
			for (const type of [
				'mousedown',
				'mousemove',
				'mouseup',
				'click',
			] as const) {
				screen.removeEventListener(type, blockRemoteMouse, true);
			}
		};
	}, [updateZoom]);

	useEffect(() => {
		const screen = screenContainerRef.current;
		if (!screen) return;

		const touchesFrom = (touches: TouchList): MobileTouch[] => {
			const result: MobileTouch[] = [];
			for (let index = 0; index < touches.length; index += 1) {
				const touch = touches.item(index);
				if (touch) {
					result.push({
						identifier: touch.identifier,
						clientX: touch.clientX,
						clientY: touch.clientY,
					});
				}
			}
			return result;
		};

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
			moveTolerance: TOUCH_MOVE_TOLERANCE,
			longPressMs: TOUCH_LONG_PRESS_MS,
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
			setPanning: (active) => {
				if (active) {
					viewportInteractionRef.current = 'pan';
					screen.classList.add('is-panning');
				} else {
					if (viewportInteractionRef.current === 'pan') {
						viewportInteractionRef.current = null;
					}
					screen.classList.remove('is-panning');
				}
			},
			zoomBy: (deltaY, anchorX, anchorY) => {
				const bounds = screen.getBoundingClientRect();
				updateZoom(zoomRef.current + deltaY * ZOOM_DRAG_PER_PIXEL, {
					x: anchorX - bounds.left - screen.clientLeft,
					y: anchorY - bounds.top - screen.clientTop,
				});
			},
			setZooming: (active) => {
				if (active) {
					viewportInteractionRef.current = 'zoom';
					screen.classList.add('is-zooming');
				} else {
					if (viewportInteractionRef.current === 'zoom') {
						viewportInteractionRef.current = null;
					}
					screen.classList.remove('is-zooming');
				}
			},
		});

		const handleTouchStart = (event: TouchEvent) => {
			event.preventDefault();
			event.stopImmediatePropagation();
			suppressRemoteClickRef.current = false;
			controls.start(touchesFrom(event.touches));
		};

		const handleTouchMove = (event: TouchEvent) => {
			event.preventDefault();
			event.stopImmediatePropagation();

			controls.move(touchesFrom(event.touches));
		};

		const handleTouchEnd = (event: TouchEvent) => {
			event.preventDefault();
			event.stopImmediatePropagation();
			controls.end(
				touchesFrom(event.touches),
				touchesFrom(event.changedTouches),
			);
		};

		const handleTouchCancel = (event: TouchEvent) => {
			event.preventDefault();
			event.stopImmediatePropagation();
			controls.cancel();
		};

		screen.addEventListener('touchstart', handleTouchStart, {
			capture: true,
			passive: false,
		});
		screen.addEventListener('touchmove', handleTouchMove, {
			capture: true,
			passive: false,
		});
		screen.addEventListener('touchend', handleTouchEnd, {
			capture: true,
			passive: false,
		});
		screen.addEventListener('touchcancel', handleTouchCancel, {
			capture: true,
			passive: false,
		});
		return () => {
			controls.cancel();
			screen.removeEventListener('touchstart', handleTouchStart, true);
			screen.removeEventListener('touchmove', handleTouchMove, true);
			screen.removeEventListener('touchend', handleTouchEnd, true);
			screen.removeEventListener('touchcancel', handleTouchCancel, true);
		};
	}, [updateZoom]);

	const beginViewportPan = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		const screen = screenContainerRef.current;
		if (!screen) return;
		event.preventDefault();
		event.stopPropagation();
		viewportInteractionRef.current = 'pan';
		suppressRemoteClickRef.current = true;
		const startX = event.clientX;
		const startY = event.clientY;
		const startScrollLeft = screen.scrollLeft;
		const startScrollTop = screen.scrollTop;
		screen.classList.add('is-panning');

		const handleMove = (moveEvent: PointerEvent) => {
			screen.scrollLeft = startScrollLeft - (moveEvent.clientX - startX);
			screen.scrollTop = startScrollTop - (moveEvent.clientY - startY);
		};
		const handleEnd = () => {
			viewportInteractionRef.current = null;
			screen.classList.remove('is-panning');
			window.removeEventListener('pointermove', handleMove);
			window.removeEventListener('pointerup', handleEnd);
			window.removeEventListener('pointercancel', handleEnd);
		};
		window.addEventListener('pointermove', handleMove);
		window.addEventListener('pointerup', handleEnd);
		window.addEventListener('pointercancel', handleEnd);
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
		viewportInteractionRef.current = 'zoom';
		suppressRemoteClickRef.current = true;
		screen.classList.add('is-zooming');

		const handleMove = (moveEvent: PointerEvent) => {
			moveEvent.preventDefault();
			moveEvent.stopPropagation();
			const nextZoom =
				Math.round(
					(startZoom + (startY - moveEvent.clientY) * ZOOM_DRAG_PER_PIXEL) *
						100,
				) / 100;
			updateZoom(nextZoom, anchor);
		};
		const handleEnd = () => {
			if (viewportInteractionRef.current === 'zoom') {
				viewportInteractionRef.current = null;
			}
			screen.classList.remove('is-zooming');
			window.removeEventListener('pointermove', handleMove);
			window.removeEventListener('pointerup', handleEnd);
			window.removeEventListener('pointercancel', handleEnd);
		};
		window.addEventListener('pointermove', handleMove);
		window.addEventListener('pointerup', handleEnd);
		window.addEventListener('pointercancel', handleEnd);
	};

	const beginViewportInteraction = (
		event: ReactPointerEvent<HTMLDivElement>,
	) => {
		if (event.shiftKey) {
			beginViewportPan(event);
			return;
		}
		if (event.altKey) {
			beginViewportZoom(event);
		}
	};

	const launcherCenter = {
		x:
			typeof window === 'undefined'
				? geometry.x + geometry.width
				: window.innerWidth - 38,
		y: 38,
	};
	const panelStyle = {
		left: geometry.x,
		top: geometry.y,
		width: geometry.width,
		height: geometry.height,
		'--remote-browser-origin-x': `${launcherCenter.x - geometry.x}px`,
		'--remote-browser-origin-y': `${launcherCenter.y - geometry.y}px`,
		'--remote-browser-toolbar-height': `${chromeHeight}px`,
		'--remote-browser-top': `${geometry.y}px`,
		'--remote-browser-right': `${geometry.x + geometry.width}px`,
	} as CSSProperties;

	const resizeHandles: Array<{ className: string; edges: ResizeEdges }> = [
		{ className: 'north-east', edges: { north: true, east: true } },
		{ className: 'north-west', edges: { north: true, west: true } },
		{ className: 'south-east', edges: { south: true, east: true } },
		{ className: 'south-west', edges: { south: true, west: true } },
	];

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
					ref={toolbarRef}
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
						toggleMaximized();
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
							onClick={toggleMaximized}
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

				{clipboardOpen ? (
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
								setClipboardOpen(false);
							} else if (
								event.key === 'Enter' &&
								(event.ctrlKey || event.metaKey)
							) {
								event.preventDefault();
								sendClipboardText(clipboardText);
							}
						}}
					>
						<label htmlFor="remote-browser-clipboard-text">
							Paste into the remote browser
						</label>
						<p className="remote-browser-clipboard-hint">
							The Web UI can't read your clipboard here. Paste the text below
							and send it.
						</p>
						<textarea
							id="remote-browser-clipboard-text"
							value={clipboardText}
							onChange={(event) => setClipboardText(event.target.value)}
							// biome-ignore lint/a11y/noAutofocus: the form opens on request to take a paste.
							autoFocus
						/>
						{clipboardError ? (
							<p className="remote-browser-error" role="alert">
								{clipboardError}
							</p>
						) : null}
						<div className="remote-browser-clipboard-actions">
							<button
								type="button"
								className="btn-secondary btn-small"
								onClick={() => setClipboardOpen(false)}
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
						beginViewportInteraction(event);
						if (
							!event.shiftKey &&
							!event.altKey &&
							event.pointerType !== 'touch'
						) {
							const canvas = screenRef.current?.querySelector('canvas');
							if (canvas) {
								remotePointerPositionRef.current = normalizedRemotePointer(
									{ x: event.clientX, y: event.clientY },
									canvas.getBoundingClientRect(),
								);
							}
						}
					}}
					onPointerMoveCapture={(event) => {
						if (
							viewportInteractionRef.current ||
							event.shiftKey ||
							event.altKey ||
							event.pointerType === 'touch'
						) {
							return;
						}
						const canvas = screenRef.current?.querySelector('canvas');
						if (canvas) {
							remotePointerPositionRef.current = normalizedRemotePointer(
								{ x: event.clientX, y: event.clientY },
								canvas.getBoundingClientRect(),
							);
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
							<p className="remote-browser-login-hint">
								Connect with the VNC password you set on the server.
							</p>
							<label
								className="remote-browser-login-label"
								htmlFor="remote-browser-password"
							>
								Viewer password
							</label>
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
					resizeHandles.map((handle) => (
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
