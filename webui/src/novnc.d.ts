declare module '@novnc/novnc' {
	export default class RFB extends EventTarget {
		constructor(
			target: HTMLElement,
			url: string,
			options?: { credentials?: { password?: string } },
		);
		background: string;
		scaleViewport: boolean;
		clipboardPasteFrom(text: string): void;
		disconnect(): void;
		focus(): void;
		sendKey(keysym: number, code: string, down?: boolean): void;
	}
}
