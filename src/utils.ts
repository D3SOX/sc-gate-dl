import crypto from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { Cookie, CookieData } from 'puppeteer-core';
import type { SoundcloudTrack } from 'soundcloud.ts';
import packageJson from '../package.json' with { type: 'json' };
import { CliError, EXIT, isNetworkError } from './cliErrors';
import { filenameFromContentDisposition } from './contentDisposition';
import {
	AUDIO_OR_ARCHIVE_EXT_RE,
	isKnownDirectDownloadHost,
	normalizeDirectDownloadParsedUrl,
	urlLooksLikeDirectDownload,
} from './directLinkRules';
import {
	GATE_NAMES,
	type GateProvider,
	isUnlockGate,
	type UnlockGate,
} from './gateProviders';
import { safeFetch } from './safeOutboundUrl';
import type { LocalCookieData, Metadata } from './types';

export const REPO_URL = packageJson.repository.url;

export function requireBin(name: 'ffmpeg' | 'ffprobe'): string {
	const bin = Bun.which(name);
	if (!bin) {
		throw new CliError(
			`${name} is not installed. Please make sure it is in your PATH.`,
			{
				code: 'CONFIG_INVALID',
				exitCode: EXIT.config,
				fix: 'Install FFmpeg, which includes ffmpeg and ffprobe.',
			},
		);
	}
	return bin;
}

/** Run a program with argv (no shell) and return its stdout; throws on failure. */
export async function runForText(bin: string, args: string[]): Promise<string> {
	const proc = Bun.spawn([bin, ...args], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (exitCode !== 0) {
		throw new Error(
			stderr.trim() || `${basename(bin)} exited with code ${exitCode}`,
		);
	}
	return stdout;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Whether an on/off setting is on: one that defaults to on is off only for 0,
 * false, no or off, any other is on only for true or 1.
 */
export function envFlag(value: string | undefined, defaultOn = false): boolean {
	const text = value?.trim().toLowerCase() ?? '';
	return defaultOn
		? !['0', 'false', 'no', 'off'].includes(text)
		: text === 'true' || text === '1';
}

/**
 * Replaces a file with mode 600 in one step, so a failed write keeps the old
 * one.
 */
export async function writePrivateFile(
	path: string,
	text: string,
): Promise<void> {
	const temporary = `${path}.${crypto.randomUUID()}.tmp`;
	try {
		// The mode applies on create, which always holds for the unique temp name.
		await writeFile(temporary, text, { mode: 0o600 });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true }).catch(() => {});
	}
}

export async function timeout(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Pull a DataDome / captcha-delivery challenge URL out of an API error body. */
export function extractCaptchaDeliveryUrl(body: string): string | undefined {
	try {
		const json = JSON.parse(body) as { url?: unknown };
		if (
			typeof json.url === 'string' &&
			/captcha-delivery\.com/i.test(json.url)
		) {
			return json.url;
		}
	} catch {
		// not JSON
	}
	const match = body.match(
		/https?:\/\/geo\.captcha-delivery\.com\/captcha\/[^"\\\s]+/i,
	);
	return match?.[0]?.replace(/\\u0026/g, '&');
}

export async function loadCookies(filename: string): Promise<CookieData[]> {
	const file = Bun.file(filename);
	if (!(await file.exists())) return [];
	const text = (await file.text()).trim();
	if (!text) return [];
	const cookiesData = JSON.parse(text) as LocalCookieData[];
	return cookiesData.map((cookie) => {
		const puppeteerCookie: CookieData = {
			name: cookie.name,
			value: cookie.value,
			domain: cookie.domain,
			path: cookie.path || '/',
		};

		if (cookie.expirationDate) {
			puppeteerCookie.expires = cookie.expirationDate;
		}
		if (cookie.httpOnly !== undefined) {
			puppeteerCookie.httpOnly = cookie.httpOnly;
		}
		if (cookie.secure !== undefined) {
			puppeteerCookie.secure = cookie.secure;
		}
		if (cookie.sameSite && cookie.sameSite !== 'unspecified') {
			puppeteerCookie.sameSite = cookie.sameSite as 'Strict' | 'Lax' | 'None';
		}

		return puppeteerCookie;
	});
}

/** Persist browser cookies in the JSON format accepted by loadCookies(). */
export async function writeBrowserCookies(
	cookies: Cookie[],
	filename = 'soundcloud-cookies.json',
): Promise<void> {
	const serialized: LocalCookieData[] = cookies.map((cookie) => ({
		name: cookie.name,
		value: cookie.value,
		domain: cookie.domain,
		path: cookie.path,
		expirationDate: cookie.expires > 0 ? cookie.expires : undefined,
		httpOnly: cookie.httpOnly,
		secure: cookie.secure,
		sameSite: cookie.sameSite,
	}));
	await writePrivateFile(filename, `${JSON.stringify(serialized, null, 2)}\n`);
}

/**
 * Convert EditThisCookie-style JSON cookies to Netscape/Mozilla cookie file
 * text (required by yt-dlp `--cookies`).
 * Returns null when no usable cookie records remain.
 */
export function cookiesToNetscape(cookies: unknown): string | null {
	if (!Array.isArray(cookies) || cookies.length === 0) {
		return null;
	}

	const lines = ['# Netscape HTTP Cookie File'];
	for (const entry of cookies) {
		if (!isValidLocalCookie(entry)) {
			continue;
		}
		const domain = entry.domain;
		const includeSubdomains = domain.startsWith('.') ? 'TRUE' : 'FALSE';
		const path = entry.path || '/';
		const secure = entry.secure ? 'TRUE' : 'FALSE';
		const expires = Math.floor(entry.expirationDate ?? 0);
		lines.push(
			[
				domain,
				includeSubdomains,
				path,
				secure,
				String(expires),
				entry.name,
				entry.value,
			].join('\t'),
		);
	}

	// Header only — nothing valid to serialize.
	if (lines.length === 1) {
		return null;
	}
	return `${lines.join('\n')}\n`;
}

function isValidLocalCookie(entry: unknown): entry is LocalCookieData {
	if (entry === null || typeof entry !== 'object') {
		return false;
	}
	const cookie = entry as Record<string, unknown>;
	return (
		typeof cookie.domain === 'string' &&
		cookie.domain.length > 0 &&
		typeof cookie.name === 'string' &&
		cookie.name.length > 0 &&
		typeof cookie.value === 'string'
	);
}

/**
 * Write `soundcloud-cookies.json` as a Netscape cookie file for yt-dlp. A
 * given `oauthToken` replaces the saved `oauth_token` cookie, which expires a
 * day after the login, and is enough on its own when there is no cookie file.
 */
export async function writeSoundcloudNetscapeCookies(
	jsonPath = 'soundcloud-cookies.json',
	outPath?: string,
	oauthToken?: string,
): Promise<string | null> {
	const file = Bun.file(jsonPath);
	let parsed: unknown = [];
	if (await file.exists()) {
		try {
			parsed = JSON.parse(await file.text());
		} catch {
			console.warn(
				`${jsonPath} is not valid JSON, so its cookies are ignored.`,
			);
			parsed = null;
		}
	}
	if (oauthToken) {
		parsed = [
			...(Array.isArray(parsed) ? parsed : []).filter(
				(cookie) => cookie?.name !== 'oauth_token',
			),
			{
				name: 'oauth_token',
				value: oauthToken,
				domain: '.soundcloud.com',
				path: '/',
				secure: true,
			},
		];
	}
	const netscape = cookiesToNetscape(parsed);
	if (!netscape) {
		return null;
	}
	const dest =
		outPath ??
		join(
			tmpdir(),
			`sc-gate-dl-cookies-${process.pid}-${crypto.randomUUID()}.txt`,
		);
	await Bun.write(dest, netscape, { mode: 0o600 });
	return dest;
}

const SOUNDCLOUD_HOSTS = new Set([
	'soundcloud.com',
	'www.soundcloud.com',
	'm.soundcloud.com',
	'on.soundcloud.com',
]);

function parseSoundcloudUrl(value: string): URL | null {
	try {
		const url = new URL(value.trim());
		return url.protocol === 'https:' && SOUNDCLOUD_HOSTS.has(url.hostname)
			? url
			: null;
	} catch {
		return null;
	}
}

export function isSoundcloudUrl(value: string): boolean {
	return parseSoundcloudUrl(value) !== null;
}

/**
 * Expands `on.soundcloud.com` share links and rewrites `www.` / `m.` hosts and
 * `/n/` paths, so callers get the canonical `https://soundcloud.com/…` URL
 * without the share tracking parameters.
 */
export async function resolveSoundcloudUrl(
	value: string,
	fetchImpl: typeof fetch = fetch,
): Promise<string> {
	let url = parseSoundcloudUrl(value);
	for (let hop = 0; hop < 5 && url?.hostname === 'on.soundcloud.com'; hop++) {
		const response = await fetchImpl(url, {
			redirect: 'manual',
			signal: AbortSignal.timeout(15_000),
		});
		await response.body?.cancel().catch(() => {});
		const location = response.headers.get('location');
		url = location ? parseSoundcloudUrl(new URL(location, url).href) : null;
	}
	if (!url || url.hostname === 'on.soundcloud.com') {
		throw new Error(`Could not resolve the SoundCloud link ${value.trim()}`);
	}
	url.hostname = 'soundcloud.com';
	// SoundCloud's new listen page links to /n/artist/track.
	url.pathname = url.pathname.replace(/^\/n(?=\/[^/]+\/[^/]+)/, '');
	for (const key of [...url.searchParams.keys()]) {
		if (key === 'si' || key.startsWith('utm_')) url.searchParams.delete(key);
	}
	return url.href;
}

export function validateSoundcloudUrl(value: string): true | string {
	if (!isSoundcloudUrl(value)) {
		return 'A valid SoundCloud URL is required';
	}
	return true;
}

export type GateUrlMatch = {
	url: string;
	provider: GateProvider;
	type: 'purchase_url' | 'description' | 'buy_module';
};

const HYPEDDIT_URL_RE = /https?:\/\/(?:www\.)?hypeddit\.com\/[^\s"'<>]+/i;
/** An asset that a gate's own page loads, such as Hypeddit's scripts. */
const PAGE_ASSET_RE =
	/^[^?#]*\.(?:css|js|png|jpe?g|gif|svg|webp|ico|woff2?)\b/i;
const DROPLOUD_URL_RE =
	/https?:\/\/(?:www\.)?droploud\.com\/(?:gate|track)\/[0-9a-f-]+/i;
/** fangate.eu/tracks/{slug} on the bare, app. or www. host. */
const FANGATE_URL_RE =
	/https?:\/\/(?:(?:app|www)\.)?fangate\.eu\/tracks\/[A-Za-z0-9_-]+/i;
/** gate.backyardmix.club/g/{slug} */
const BACKYARDMIX_URL_RE =
	/https?:\/\/gate\.backyardmix\.club\/g\/[A-Za-z0-9_-]+/i;
/** artistfy.io/gate/{slug} */
const ARTISTFY_URL_RE =
	/https?:\/\/(?:www\.)?artistfy\.io\/gate\/[A-Za-z0-9._-]+/i;
const GATERUSH_URL_RE = /https?:\/\/(?:www\.)?gaterush\.me\/[A-Za-z0-9_-]+/i;
const DOWNLOADGATER_URL_RE =
	/https?:\/\/(?:www\.)?downloadgater\.com\/g\/[A-Za-z0-9_-]+/i;
const STILLHYPE_URL_RE =
	/https?:\/\/(?:www\.)?stillhype\.io\/g\/[A-Za-z0-9_-]+/i;
/** pumpyoursound.com/f/{channel}/{slug}/{id} (channel may be `pys` or the artist). */
const PUMPYOURSOUND_URL_RE =
	/https?:\/\/(?:www\.)?pumpyoursound\.com\/f\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/\d+/i;
/** mypresskit.info/gate/{handle} */
const MYPRESSKIT_URL_RE =
	/https?:\/\/(?:www\.)?mypresskit\.info\/gate\/[A-Za-z0-9_-]+/i;
/** artist.bandcamp.com/track|album/... (and bare bandcamp.com). */
const BANDCAMP_URL_RE =
	/https?:\/\/(?:[\w-]+\.)?bandcamp\.com\/(?:track|album)\/[^\s?#]+/i;
const BANDCAMP_ALBUM_URL_RE =
	/https?:\/\/(?:[\w-]+\.)?bandcamp\.com\/album\/[^\s?#]+/i;
const SOUNDCLOUD_URL_RE = /https:\/\/soundcloud\.com\/[^\s?#]+/i;
const ANY_HTTP_URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;

/** For requests that should look like an ordinary browser; the version of the bundled Chromium. */
export const CHROME_USER_AGENT =
	'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';

/**
 * Strip prose/Markdown/JSON delimiters glued to the end of a URL matched in
 * text. Never use it on a complete URL, which may hold these characters.
 */
export function trimExtractedUrl(url: string): string {
	const cut = url.search(/["'<>\\]/);
	const base = cut >= 0 ? url.slice(0, cut) : url;
	return base.replace(/[)\]}>.,;:!?'"…]+$/g, '');
}

export function isBandcampUrl(value: string): boolean {
	return BANDCAMP_URL_RE.test(value);
}

export function isBandcampAlbumUrl(value: string): boolean {
	return BANDCAMP_ALBUM_URL_RE.test(value);
}

/**
 * Extract the canonical provider URL from a string (possibly with surrounding
 * text). Prefer traditional gates, then Bandcamp, then direct file links, then
 * SoundCloud.
 */
export function resolveGateProviderUrl(
	value: string,
): { url: string; provider: GateProvider } | null {
	const known = matchKnownDownloadGateUrl(value);
	if (known) return known;

	const soundcloudMatch = value.match(SOUNDCLOUD_URL_RE)?.[0];
	if (soundcloudMatch) {
		return {
			url: trimExtractedUrl(soundcloudMatch),
			provider: 'soundcloud',
		};
	}
	return null;
}

/** Known download gates / Bandcamp / direct files (excludes SoundCloud). */
function matchKnownDownloadGateUrl(
	value: string,
): { url: string; provider: GateProvider } | null {
	return (
		matchTraditionalGateUrl(value) ??
		matchBandcampUrl(value) ??
		matchDirectDownloadUrl(value)
	);
}

/** Every unlock gate's links; when a text has several, the first gate here wins. */
const GATE_URL_PATTERNS: Record<UnlockGate, RegExp> = {
	hypeddit: HYPEDDIT_URL_RE,
	droploud: DROPLOUD_URL_RE,
	fangate: FANGATE_URL_RE,
	backyardmix: BACKYARDMIX_URL_RE,
	artistfy: ARTISTFY_URL_RE,
	gaterush: GATERUSH_URL_RE,
	downloadgater: DOWNLOADGATER_URL_RE,
	stillhype: STILLHYPE_URL_RE,
	pumpyoursound: PUMPYOURSOUND_URL_RE,
	mypresskit: MYPRESSKIT_URL_RE,
};

const toHttps = (url: string) => url.replace(/^http:\/\//i, 'https://');

/** Traditional unlock gates (browser / HTTP). Prefer these over Bandcamp. */
function matchTraditionalGateUrl(
	value: string,
): { url: string; provider: GateProvider } | null {
	for (const [provider, pattern] of Object.entries(GATE_URL_PATTERNS)) {
		const match = value
			.match(new RegExp(pattern, 'gi'))
			?.find((url) => !PAGE_ASSET_RE.test(url));
		if (match) {
			return {
				url: toHttps(trimExtractedUrl(match)).replace(
					/^https:\/\/www\.(hypeddit|droploud)\.com/i,
					'https://$1.com',
				),
				provider: provider as UnlockGate,
			};
		}
	}
	return null;
}

function matchBandcampUrl(
	value: string,
): { url: string; provider: GateProvider } | null {
	const bandcampMatch = value.match(BANDCAMP_URL_RE)?.[0];
	if (bandcampMatch) {
		return {
			url: toHttps(trimExtractedUrl(bandcampMatch)),
			provider: 'bandcamp',
		};
	}
	return null;
}

function isBandcampPageUrl(value: string): boolean {
	try {
		const { hostname } = new URL(value);
		return hostname === 'bandcamp.com' || hostname.endsWith('.bandcamp.com');
	} catch {
		return false;
	}
}

/** Find an artist's bare Bandcamp homepage embedded in a smart-link page. */
export function findBandcampHomepageInHtml(html: string): string | null {
	const normalized = html.replace(/\\\//g, '/');
	for (const match of normalized.match(ANY_HTTP_URL_RE) ?? []) {
		try {
			const url = new URL(trimExtractedUrl(match));
			if (
				url.hostname.endsWith('.bandcamp.com') &&
				!url.port &&
				url.pathname === '/'
			) {
				return `https://${url.hostname}/`;
			}
		} catch {
			// Ignore malformed URLs embedded in page scripts.
		}
	}
	return null;
}

function matchDirectDownloadUrl(
	value: string,
): { url: string; provider: GateProvider } | null {
	const text = value.trim();
	const links = Array.from(text.matchAll(ANY_HTTP_URL_RE), ([link]) =>
		trimExtractedUrl(link),
	);
	// Quotes and brackets end a link in prose, but belong to a lone URL.
	if (/^https?:\/\/[^\s<>"]+$/i.test(text)) links.unshift(text);
	// Descriptions often list social links before the download link.
	for (const link of links) {
		try {
			const url = new URL(link);
			// Dropbox and Drive serve HTTPS; arbitrary file hosts keep their scheme.
			if (isKnownDirectDownloadHost(url.hostname)) url.protocol = 'https:';
			if (!urlLooksLikeDirectDownload(url)) continue;
			return {
				url: normalizeDirectDownloadParsedUrl(url),
				provider: 'direct',
			};
		} catch {}
	}
	return null;
}

/**
 * Scan HTML (or any text blob) for a known gate / Bandcamp URL, including
 * meta-refresh targets. Used for smart-link pages that embed destinations.
 */
export function findKnownGateInHtml(
	html: string,
	baseUrl: string,
): { url: string; provider: GateProvider } | null {
	// Decode &amp; first so a share link keeps query params like resourcekey.
	const normalized = html.replace(/\\\//g, '/').replace(/&amp;/g, '&');
	const found = matchKnownDownloadGateUrl(normalized);
	// A file on another host may be a preview clip the page plays, so it only
	// counts below, when the page links to it.
	const direct =
		found?.provider === 'direct' &&
		!isKnownDirectDownloadHost(new URL(found.url).hostname)
			? null
			: found;
	if (direct && direct.provider !== 'bandcamp') return direct;

	const matchLink = (target: string) => {
		// The page controls the target, which may be malformed.
		if (!URL.canParse(target, baseUrl)) return null;
		return matchKnownDownloadGateUrl(new URL(target, baseUrl).href);
	};

	const refresh = normalized
		.match(/<meta\b[^<>]*/gi)
		?.find((tag) => /http-equiv=["']?refresh\b/i.test(tag))
		?.match(/content=["'][^"']*?url=["']?([^"'\s]+)/i)?.[1];
	const refreshMatch = refresh && matchLink(refresh);
	if (refreshMatch) return refreshMatch;

	const links = [
		...normalized.matchAll(
			/href\s*=\s*(["'])(.+?)\1|\shref\s*=\s*([^\s"'>]+)/gi,
		),
	]
		.map((match) => matchLink(match[2] ?? match[3] ?? ''))
		.filter((match) => match !== null);
	if (direct) links.push(direct);

	return (
		links.find((match) => isUnlockGate(match.provider)) ??
		// Artist homepages often feature an unrelated track before their albums.
		links.find((match) => isBandcampAlbumUrl(match.url)) ??
		links.find((match) => match.provider !== 'bandcamp') ??
		// Off Bandcamp (a smart-link page), a Bandcamp track is the release itself.
		(isBandcampPageUrl(baseUrl) ? null : direct)
	);
}

/**
 * Resolve an unrecognized URL to a download gate by following HTTP redirects
 * and scanning the final HTML for embedded destinations. Null means the page
 * was read and holds no gate; a link that cannot be opened throws.
 * Each hop is validated against private/local destinations before fetching.
 */
export async function resolveUnknownGateUrl(
	url: string,
): Promise<{ url: string; provider: GateProvider } | null> {
	let current = url.trim();
	if (!/^https?:\/\//i.test(current) || !URL.canParse(current)) return null;

	const maxHops = 10;
	try {
		for (let hop = 0; hop < maxHops; hop++) {
			const known = matchKnownDownloadGateUrl(current);
			if (known) return known;
			// SoundCloud pages are not smart-link hops we want to chase.
			if (isSoundcloudUrl(current)) return null;

			const { response } = await safeFetch(current, {
				signal: AbortSignal.timeout(15_000),
				headers: {
					'user-agent': CHROME_USER_AGENT,
					accept:
						'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
				},
			});

			if (response.status >= 300 && response.status < 400) {
				const location = response.headers.get('location');
				await response.body?.cancel().catch(() => {});
				if (!location) return null;
				current = new URL(location, current).href;
				continue;
			}

			const type = response.headers.get('content-type') ?? '';
			if (type && !/text|html|json|xml/i.test(type)) {
				await response.body?.cancel().catch(() => {});
				return isAudioFileResponse(response)
					? { url: current, provider: 'direct' }
					: null;
			}

			const html = await response.text();
			const fromHtml = findKnownGateInHtml(html, current);
			if (fromHtml) return fromHtml;

			const bandcampHomepage = findBandcampHomepageInHtml(html);
			if (!bandcampHomepage || bandcampHomepage === current) return null;
			current = bandcampHomepage;
		}
	} catch (cause) {
		throw new Error(
			`Could not open ${new URL(current).host}: ${errorMessage(cause)}`,
			{ cause },
		);
	}

	return null;
}

/** A successful answer with a whole audio file or archive, not an endless stream. */
function isAudioFileResponse({ ok, headers }: Response): boolean {
	const filename = filenameFromContentDisposition(
		headers.get('content-disposition'),
	);
	return (
		ok &&
		(AUDIO_OR_ARCHIVE_EXT_RE.test(filename ?? '') ||
			(/^audio\//i.test(headers.get('content-type') ?? '') &&
				headers.has('content-length')))
	);
}

function collectUnresolvedHttpCandidates(
	track: SoundcloudTrack,
): { url: string; type: 'purchase_url' | 'description' }[] {
	const candidates: { url: string; type: 'purchase_url' | 'description' }[] =
		[];
	const seen = new Set<string>();

	const push = (url: string, type: 'purchase_url' | 'description') => {
		if (!/^https?:\/\//i.test(url) || isSoundcloudUrl(url) || seen.has(url)) {
			return;
		}
		seen.add(url);
		candidates.push({ url, type });
	};

	if (track.purchase_url) {
		push(track.purchase_url.trim(), 'purchase_url');
	}
	if (track.description) {
		for (const match of track.description.match(ANY_HTTP_URL_RE) ?? []) {
			push(trimExtractedUrl(match), 'description');
		}
	}
	return candidates;
}

/**
 * Prefer traditional unlock gates from purchase_url or description over
 * Bandcamp / SoundCloud store links, then direct file links (Dropbox, Drive, …).
 */
export function extractGateUrl(track: SoundcloudTrack): GateUrlMatch | null {
	for (const match of [
		matchTraditionalGateUrl,
		matchBandcampUrl,
		matchDirectDownloadUrl,
	]) {
		for (const type of ['purchase_url', 'description'] as const) {
			const gate = match(track[type] ?? '');
			if (gate) return { ...gate, type };
		}
	}
	return null;
}

/**
 * Like extractGateUrl, but also follows redirects / scans smart-link HTML when
 * purchase_url or description contain unrecognized http(s) links, and reads
 * the "Free download" box when the track has no purchase_url. Throws when it
 * finds nothing but could not open a link, since that link may be the gate.
 */
export async function extractAndResolveGateUrl(
	track: SoundcloudTrack,
	fetchBuyModule: (url: string) => Promise<string> = fetchBuyModuleHtml,
): Promise<GateUrlMatch | null> {
	const sync = extractGateUrl(track);
	if (sync) return sync;

	let unopened: unknown;
	for (const candidate of collectUnresolvedHttpCandidates(track)) {
		try {
			const resolved = await resolveUnknownGateUrl(candidate.url);
			if (resolved) return { ...resolved, type: candidate.type };
		} catch (error) {
			console.warn(errorMessage(error));
			// A domain that no longer exists does not come back with a retry.
			if (isNetworkError(error) && !/ENOTFOUND/.test(String(error))) {
				unopened ??= error;
			}
		}
	}

	// Without a purchase_url, SoundCloud can still show a "Free download" box
	// from its separate buy module, so that is the last place left to look.
	if (!track.purchase_url && track.permalink_url) {
		try {
			const html = await fetchBuyModule(buyModuleUrl(track.permalink_url));
			const fromModule = findGateInBuyModuleHtml(html);
			if (fromModule) return { ...fromModule, type: 'buy_module' };
		} catch (error) {
			console.log(
				`SoundCloud buy module could not be read (${errorMessage(error)}).`,
			);
		}
	}
	if (unopened) throw unopened;
	return null;
}

function buyModuleUrl(permalinkUrl: string): string {
	const url = new URL('https://soundcloud.com/n/embeds/buy-module/module');
	url.searchParams.set('permalink_url', permalinkUrl);
	url.searchParams.set('crossfade', 'true');
	url.searchParams.set('embedded', 'module');
	url.searchParams.set('theme', 'dark');
	return url.toString();
}

async function fetchBuyModuleHtml(url: string): Promise<string> {
	const response = await fetch(url, {
		headers: { 'user-agent': CHROME_USER_AGENT },
		redirect: 'error',
		signal: AbortSignal.timeout(15_000),
	});
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		throw new Error(`HTTP ${response.status}`);
	}
	return response.text();
}

/**
 * The buy module wraps its Download link as `gate.sc?url=<encoded target>`.
 * Only a known download gate, Bandcamp or direct file link counts; the social
 * links on the same page are ignored.
 */
export function findGateInBuyModuleHtml(
	html: string,
): { url: string; provider: GateProvider } | null {
	for (const match of html.matchAll(
		/https:\/\/gate\.sc\/?\?[^"'\s<]*?\burl=([^"'&\s<]+)/g,
	)) {
		const gate = matchKnownDownloadGateUrl(
			safeDecodeURIComponent(match[1] ?? ''),
		);
		if (gate) return gate;
	}
	return null;
}

/**
 * Resolve a user-supplied or stored gate URL: known providers pass through;
 * otherwise try redirect / HTML destination resolution.
 */
export async function resolveGateUrlOrFollow(
	value: string,
): Promise<{ url: string; provider: GateProvider } | null> {
	const known = resolveGateProviderUrl(value);
	if ((!known || known.provider === 'soundcloud') && isSoundcloudUrl(value)) {
		return { url: await resolveSoundcloudUrl(value), provider: 'soundcloud' };
	}
	return known ?? resolveUnknownGateUrl(value);
}

export function getDefaultMetadata(track: SoundcloudTrack): Metadata {
	return {
		title: track.title,
		artist:
			track.publisher_metadata?.artist ||
			track.user.full_name ||
			track.user.username,
		album: track.publisher_metadata?.album_title || undefined,
		genre: track.genre || undefined,
	};
}

export function isNavigationError(error: unknown): boolean {
	const message = errorMessage(error);
	return /Execution context was destroyed|Cannot find context|detached frame|frame (?:was |got )?detached|Target closed|Session closed|Navigating frame/i.test(
		message,
	);
}

export function safeDecodeURIComponent(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

export const getFfmpegBin = async () => requireBin('ffmpeg');
export const getFfprobeBin = async () => requireBin('ffprobe');

export function validateGateUrl(value: string): true | string {
	// Unknown http(s) URLs may still resolve via redirects / embedded destinations.
	if (resolveGateProviderUrl(value) || /^https?:\/\/\S+/i.test(value.trim())) {
		return true;
	}
	return `A valid ${GATE_NAMES}, Bandcamp, direct download, SoundCloud, or resolvable http(s) URL is required`;
}

export {
	artistTitleFilename,
	isLosslessFormat,
	isMp3Format,
} from './outputFormat';
