/**
 * The unlock gates and their names. To add one, put it here, and its link
 * pattern in `utils.ts` and its downloader in `sourceDownload.ts`, which do
 * not compile without it. The userscript has a list of its own.
 */
export const GATE_LABELS = {
	hypeddit: 'Hypeddit',
	droploud: 'Droploud',
	gaterush: 'GateRush',
	downloadgater: 'DownloadGater',
	stillhype: 'StillHype',
	pumpyoursound: 'PumpYourSound',
	mypresskit: 'MyPressKit',
	fangate: 'Fangate',
	backyardmix: 'Backyard Mix',
	artistfy: 'Artistfy',
};

export type UnlockGate = keyof typeof GATE_LABELS;

export type GateProvider =
	| UnlockGate
	/** Direct HTTP(S) file URL (Dropbox, Drive, raw audio link, …). */
	| 'direct'
	| 'bandcamp'
	/** Direct track download via yt-dlp (manual fallback, not auto-extracted). */
	| 'soundcloud';

export const PROVIDER_LABELS: Record<GateProvider, string> = {
	...GATE_LABELS,
	direct: 'direct download',
	bandcamp: 'Bandcamp',
	soundcloud: 'SoundCloud',
};

/** "Hypeddit, Droploud, …", for messages. */
export const GATE_NAMES = Object.values(GATE_LABELS).join(', ');

/** True for sources behind steps; the others download without an account. */
export function isUnlockGate(provider: GateProvider): provider is UnlockGate {
	return Object.hasOwn(GATE_LABELS, provider);
}
