type MobileTouch = Pick<Touch, 'identifier' | 'clientX' | 'clientY'>;

/** How far a finger may slip, in px, before it counts as a drag. */
const MOVE_TOLERANCE = 10;
const LONG_PRESS_MS = 550;

type MobileRemoteControlOptions = {
	getZoom: () => number;
	schedule: (callback: () => void, delay: number) => () => void;
	movePointerBy: (deltaX: number, deltaY: number) => void;
	click: (button: 0 | 2) => void;
	panBy: (deltaX: number, deltaY: number) => void;
	setPanning: (active: boolean) => void;
	zoomBy: (deltaY: number, anchorX: number, anchorY: number) => void;
	setZooming: (active: boolean) => void;
};

type TouchSession = {
	identifier: number;
	startX: number;
	startY: number;
	lastX: number;
	lastY: number;
	moved: boolean;
	longPressed: boolean;
	zooming: boolean;
	multiple: boolean;
	cancelHold: (() => void) | null;
};

const centerOfFirstTwoTouches = ([first, second]: readonly MobileTouch[]) => ({
	x: (first.clientX + second.clientX) / 2,
	y: (first.clientY + second.clientY) / 2,
});

export function createMobileRemoteControls({
	getZoom,
	schedule,
	movePointerBy,
	click,
	panBy,
	setPanning,
	zoomBy,
	setZooming,
}: MobileRemoteControlOptions) {
	let session: TouchSession | null = null;
	let panCenter: { x: number; y: number } | null = null;

	const cancelHold = () => {
		session?.cancelHold?.();
		if (session) session.cancelHold = null;
	};

	const finishPan = () => {
		panCenter = null;
		setPanning(false);
	};

	const finishZoom = () => {
		if (!session?.zooming) return;
		session.zooming = false;
		setZooming(false);
	};

	const startSingleTouch = (touch: MobileTouch, moved = false) => {
		session = {
			identifier: touch.identifier,
			startX: touch.clientX,
			startY: touch.clientY,
			lastX: touch.clientX,
			lastY: touch.clientY,
			moved,
			longPressed: false,
			zooming: false,
			multiple: false,
			cancelHold: null,
		};
		if (moved) return;
		session.cancelHold = schedule(() => {
			if (!session || session.moved || session.multiple) return;
			session.longPressed = true;
		}, LONG_PRESS_MS);
	};

	return {
		start(touches: readonly MobileTouch[]) {
			if (touches.length >= 2) {
				if (session) session.multiple = true;
				cancelHold();
				finishZoom();
				panCenter = centerOfFirstTwoTouches(touches);
				setPanning(getZoom() > 1);
				return;
			}
			if (touches[0]) startSingleTouch(touches[0]);
		},

		move(touches: readonly MobileTouch[]) {
			if (touches.length >= 2) {
				if (session) session.multiple = true;
				cancelHold();
				const nextCenter = centerOfFirstTwoTouches(touches);
				if (getZoom() > 1 && panCenter) {
					panBy(nextCenter.x - panCenter.x, nextCenter.y - panCenter.y);
				}
				panCenter = nextCenter;
				return;
			}

			if (!session || session.multiple) return;
			const touch = touches.find(
				(candidate) => candidate.identifier === session?.identifier,
			);
			if (!touch) return;
			if (!session.moved) {
				const distance = Math.hypot(
					touch.clientX - session.startX,
					touch.clientY - session.startY,
				);
				if (distance <= MOVE_TOLERANCE) return;
				session.moved = true;
				if (session.longPressed) {
					session.zooming = true;
					setZooming(true);
				} else {
					cancelHold();
				}
			}
			const deltaX = touch.clientX - session.lastX;
			const deltaY = touch.clientY - session.lastY;
			session.lastX = touch.clientX;
			session.lastY = touch.clientY;
			if (session.zooming) zoomBy(-deltaY, session.startX, session.startY);
			else movePointerBy(deltaX, deltaY);
		},

		/** With the fingers that are still down. */
		end(touches: readonly MobileTouch[]) {
			if (touches.length >= 2) {
				panCenter = centerOfFirstTwoTouches(touches);
				return;
			}
			if (touches[0]) {
				finishPan();
				startSingleTouch(touches[0], true);
				return;
			}

			cancelHold();
			finishPan();
			finishZoom();
			if (session && !session.moved && !session.multiple) {
				click(session.longPressed ? 2 : 0);
			}
			session = null;
		},

		cancel() {
			cancelHold();
			finishPan();
			finishZoom();
			session = null;
		},
	};
}
