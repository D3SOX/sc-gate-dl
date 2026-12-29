import { launch, launchPersistentContext } from 'cloakbrowser/puppeteer';
import type { Browser } from 'puppeteer-core';
import { browserProxy } from './proxy';
import type { BrowserMode, GateConfig } from './types';
import { envFlag } from './utils';

export type AppBrowserLaunchOptions = {
	headless?: boolean;
	/** Run headed Chromium inside an invisible Xvfb display. */
	xvfb?: boolean;
	userDataDir?: string;
	/** Extra Chromium/CloakBrowser flags merged onto the defaults. */
	args?: string[];
	humanize?: boolean;
};

type XvfbProcess = {
	stdout: ReadableStream<Uint8Array>;
	stderr: ReadableStream<Uint8Array>;
	exited: Promise<number>;
	kill: () => void;
};

const DEFAULT_BROWSER_ARGS = [
	'--disable-setuid-sandbox',
	'--mute-audio',
	'--hide-crash-restore-bubble',
	'--no-default-browser-check',
	'--disable-restore-session-state',
	'--window-size=1920,1080',
];

export function browserModeToLaunchOptions(
	browserMode: BrowserMode,
): Pick<AppBrowserLaunchOptions, 'headless' | 'xvfb'> {
	return {
		headless: browserMode === 'headless',
		xvfb: browserMode === 'xvfb',
	};
}

export function isXvfbSupported(
	platform = process.platform,
	which: (bin: string) => string | null = Bun.which,
): boolean {
	return platform === 'linux' && which('Xvfb') !== null;
}

/** Whether a visible window can open: Chromium needs a display on Linux. */
export function hasDisplay(
	platform = process.platform,
	env: Record<string, string | undefined> = process.env,
): boolean {
	return platform !== 'linux' || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/** Chromium's SingletonSocket lives in TMPDIR; Unix socket paths stop at 107 bytes. */
const CHROMIUM_SOCKET_SUFFIX = '/org.chromium.Chromium.XXXXXX/SingletonSocket';

/** Environment overrides that keep Chromium's profile socket under the Unix path limit. */
export function getBrowserTempEnv(
	env: Record<string, string | undefined> = process.env,
	platform: NodeJS.Platform = process.platform,
): Record<string, string> {
	const temp = env.TMPDIR?.trim();
	// Windows has no Unix socket path limit here, and no /tmp.
	return temp &&
		Buffer.byteLength(temp + CHROMIUM_SOCKET_SUFFIX) > 107 &&
		platform !== 'win32'
		? { TMPDIR: '/tmp' }
		: {};
}

export function buildXvfbBrowserEnv(
	display: string,
	env: Record<string, string | undefined> = process.env,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries({
			...env,
			DISPLAY: display,
			WAYLAND_DISPLAY: undefined,
			XDG_SESSION_TYPE: 'x11',
		}).filter(
			(entry): entry is [string, string] => typeof entry[1] === 'string',
		),
	);
}

export async function readXvfbDisplay(
	stdout: ReadableStream<Uint8Array>,
): Promise<string> {
	const reader = stdout.getReader();
	const decoder = new TextDecoder();
	let output = '';

	while (!output.includes('\n')) {
		const { done, value } = await reader.read();
		if (done) break;
		output += decoder.decode(value, { stream: true });
	}

	reader.releaseLock();
	const displayNumber = output.trim();
	if (!/^\d+$/.test(displayNumber)) {
		throw new Error(
			`Xvfb returned an invalid display number: ${output.trim()}`,
		);
	}
	return `:${displayNumber}`;
}

/**
 * Xvfb 26.1 gives its monitor 1280x1024 whatever the screen size, and the
 * pointer cannot leave it. `-crtcs` after `-screen` makes it fill the screen;
 * older versions do so anyway and refuse to start with the option.
 */
function xvfbMonitorArgs(): string[] {
	const help = Bun.spawnSync(['Xvfb', '-help'], {
		stdout: 'pipe',
		stderr: 'pipe',
	});
	return `${help.stdout}${help.stderr}`.includes('-crtcs')
		? ['-crtcs', '1']
		: [];
}

/** Starts an X display nobody sees. The caller kills its process. */
export async function startXvfb(): Promise<{
	display: string;
	process: XvfbProcess;
}> {
	let process: XvfbProcess;
	try {
		process = Bun.spawn(
			[
				'Xvfb',
				'-displayfd',
				'1',
				'-screen',
				'0',
				'1920x1080x24',
				...xvfbMonitorArgs(),
				'-nolisten',
				'tcp',
			],
			{ stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
		);
	} catch (error) {
		throw new Error(
			`Could not start Xvfb. Install it or disable the Xvfb option. ${error instanceof Error ? error.message : ''}`.trim(),
		);
	}

	let startTimeout: ReturnType<typeof setTimeout> | undefined;
	try {
		const display = await Promise.race([
			readXvfbDisplay(process.stdout),
			new Promise<never>((_, reject) => {
				startTimeout = setTimeout(
					() => reject(new Error('Xvfb did not start within 5 seconds')),
					5_000,
				);
			}),
			process.exited.then(async (exitCode) => {
				const stderr = await new Response(process.stderr).text();
				throw new Error(
					`Xvfb exited with code ${exitCode}${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
				);
			}),
		]);
		return { display, process };
	} catch (error) {
		process.kill();
		throw error;
	} finally {
		if (startTimeout) clearTimeout(startTimeout);
	}
}

/**
 * Launch CloakBrowser (stealth Chromium) for all automation.
 * Optional `CLOAKBROWSER_PROXY` / `PROXY_URL` for residential egress when an IP is hard-blocked.
 * Proxy GeoIP matching is enabled by default and can be disabled with `CLOAKBROWSER_GEOIP=false`.
 */
export async function launchAppBrowser(
	options: AppBrowserLaunchOptions = {},
): Promise<Browser> {
	process.env.CLOAKBROWSER_SUPPRESS_FONT_WARNING ??= '1';

	const proxy = browserProxy();

	const geoip = Boolean(proxy) && envFlag(process.env.CLOAKBROWSER_GEOIP, true);
	const useXvfb = options.xvfb ?? false;
	if (useXvfb && !isXvfbSupported()) {
		throw new Error(
			process.platform === 'linux'
				? 'Xvfb is not installed. Install it or pick another browser mode.'
				: 'Xvfb browser mode is only available on Linux',
		);
	}
	const xvfb = useXvfb ? await startXvfb() : null;

	const args = [
		...DEFAULT_BROWSER_ARGS,
		...(envFlag(process.env.SC_GATE_DL_DISABLE_GPU) ? ['--disable-gpu'] : []),
		...(options.args ?? []),
		// Plasma Wayland otherwise lets Chromium bypass DISPLAY and open visibly.
		...(useXvfb ? ['--ozone-platform=x11'] : []),
	];

	const launchOpts = {
		// Xvfb keeps the browser invisible while preserving headed-mode signals.
		headless: useXvfb ? false : (options.headless ?? true),
		humanize: options.humanize ?? true,
		proxy,
		geoip,
		args,
		launchOptions: {
			env: {
				...(xvfb ? buildXvfbBrowserEnv(xvfb.display) : process.env),
				...getBrowserTempEnv(),
			},
		},
	};

	try {
		const browser = options.userDataDir
			? await launchPersistentContext({
					...launchOpts,
					userDataDir: options.userDataDir,
				})
			: await launch(launchOpts);

		const appBrowser = browser as Browser;
		if (xvfb) appBrowser.once('disconnected', () => xvfb.process.kill());
		return appBrowser;
	} catch (error) {
		xvfb?.process.kill();
		throw error;
	}
}

/**
 * Lets a cancel close the browser even while it is still launching.
 */
export class CancellableBrowserLaunch {
	private browser: Promise<Browser> | null = null;
	private closed = false;

	constructor(
		private readonly launchBrowser: (
			options?: AppBrowserLaunchOptions,
		) => Promise<Browser> = launchAppBrowser,
	) {}

	async launch(options: AppBrowserLaunchOptions = {}): Promise<Browser> {
		if (this.closed) {
			throw new Error('Download cancelled');
		}
		this.browser = this.launchBrowser(options);
		const browser = await this.browser;
		if (this.closed) throw new Error('Download cancelled');
		return browser;
	}

	async launchConfigured(config: GateConfig): Promise<Browser> {
		return this.launch({
			...browserModeToLaunchOptions(config.browserMode),
			userDataDir: config.userDataDir ?? './browser-data',
		});
	}

	async close(): Promise<void> {
		this.closed = true;
		const browser = await this.browser?.catch(() => null);
		await browser?.close().catch(() => {});
	}
}
