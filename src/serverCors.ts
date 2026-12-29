import { isIP } from 'node:net';

const SOUNDCLOUD_ORIGINS = new Set([
	'https://soundcloud.com',
	'https://www.soundcloud.com',
	'https://m.soundcloud.com',
]);

const DEFAULT_ALLOWED_ORIGINS = new Set([
	...SOUNDCLOUD_ORIGINS,
	'http://localhost:4321',
	'http://127.0.0.1:4321',
	'http://localhost:3000',
	'http://127.0.0.1:3000',
]);

function configuredOrigins(value?: string): Set<string> {
	return new Set(
		(value ?? '')
			.split(',')
			.map((origin) => origin.trim().replace(/\/$/, ''))
			.filter(Boolean),
	);
}

export function isAllowedCorsOrigin(
	requestUrl: string,
	origin: string,
	extraOrigins = process.env.SC_GATE_DL_ALLOWED_ORIGINS,
): boolean {
	if (
		DEFAULT_ALLOWED_ORIGINS.has(origin) ||
		configuredOrigins(extraOrigins).has(origin)
	) {
		return true;
	}

	try {
		const request = new URL(requestUrl);
		const candidate = new URL(origin);
		return (
			(candidate.protocol === 'http:' || candidate.protocol === 'https:') &&
			candidate.hostname === request.hostname &&
			candidate.port === '4321'
		);
	} catch {
		return false;
	}
}

/** Names that only resolve inside a home network, a tailnet or Docker. */
const LOCAL_SUFFIXES = [
	'.localhost',
	'.local',
	'.lan',
	'.home',
	'.home.arpa',
	'.localdomain',
	'.internal',
	'.fritz.box',
	'.ts.net',
];

const hostnameOf = (url: string) =>
	URL.parse(url)
		?.hostname.replace(/^\[|\]$/g, '')
		.replace(/\.$/, '');

/**
 * A website can point its own name at this server's address (DNS rebinding).
 * The browser then takes the API for a part of that website, so its `Origin`
 * proves nothing. The API therefore only answers to addresses, local names
 * and the hosts in the server's own settings.
 */
export function isAllowedHost(
	requestUrl: string,
	env: Partial<Record<string, string>> = process.env,
): boolean {
	const hostname = hostnameOf(requestUrl);
	if (!hostname) return false;
	return (
		isIP(hostname) !== 0 ||
		// `localhost` and machine names, which no website can register.
		!hostname.includes('.') ||
		LOCAL_SUFFIXES.some((suffix) => hostname.endsWith(suffix)) ||
		[
			...configuredOrigins(env.SC_GATE_DL_ALLOWED_ORIGINS),
			env.PUBLIC_API_BASE_URL ?? '',
		].some((url) => hostnameOf(url) === hostname)
	);
}

export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CORS only hides responses; browsers still deliver simple cross-site POSTs.
 * Reject state-changing requests from browser origins outside the allowlist.
 * Requests without an Origin header come from non-browser clients.
 */
export function isForbiddenCrossOriginRequest(req: Request): boolean {
	const origin = req.headers.get('Origin');
	return (
		!SAFE_METHODS.has(req.method) &&
		origin !== null &&
		origin !== new URL(req.url).origin &&
		!isAllowedCorsOrigin(req.url, origin)
	);
}

/**
 * All the userscript calls from SoundCloud's pages (capabilities until 1.16).
 * Other scripts there must not reach the user's history, account or settings.
 */
const SOUNDCLOUD_PAGE_PATHS = /^\/api\/(capabilities|job\/[^/]+\/cancel)$/;

export function isForbiddenSoundcloudPageRequest(req: Request): boolean {
	const origin = req.headers.get('Origin');
	return (
		origin !== null &&
		SOUNDCLOUD_ORIGINS.has(origin) &&
		!SOUNDCLOUD_PAGE_PATHS.test(new URL(req.url).pathname)
	);
}
