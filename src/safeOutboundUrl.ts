import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';

const BLOCKED_IPV4_SUBNETS: [string, number][] = [
	['0.0.0.0', 8],
	['10.0.0.0', 8],
	['100.64.0.0', 10], // CGNAT
	['127.0.0.0', 8],
	['169.254.0.0', 16],
	['172.16.0.0', 12],
	['192.0.0.0', 24],
	['192.168.0.0', 16],
	['198.18.0.0', 15], // benchmarking
	['224.0.0.0', 4], // multicast
	['240.0.0.0', 4], // reserved and broadcast
];

const blockedAddresses = new BlockList();
blockedAddresses.addAddress('::', 'ipv6');
blockedAddresses.addAddress('::1', 'ipv6');
blockedAddresses.addSubnet('fc00::', 7, 'ipv6'); // ULA
blockedAddresses.addSubnet('fe80::', 10, 'ipv6'); // link-local
blockedAddresses.addSubnet('ff00::', 8, 'ipv6'); // multicast
blockedAddresses.addSubnet('64:ff9b:1::', 48, 'ipv6'); // local-use NAT64
for (const [network, prefix] of BLOCKED_IPV4_SUBNETS) {
	blockedAddresses.addSubnet(network, prefix, 'ipv4');
	// URL parsing rewrites embedded IPv4 to hex (`::ffff:7f00:1`), so block the
	// IPv4-mapped, IPv4-compatible and NAT64 forms of each range as well.
	const [a = 0, b = 0, c = 0, d = 0] = network.split('.').map(Number);
	const hex = `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
	for (const embedPrefix of ['::ffff:', '::', '64:ff9b::']) {
		blockedAddresses.addSubnet(`${embedPrefix}${hex}`, 96 + prefix, 'ipv6');
	}
}

function isPrivateOrLocalIp(ip: string): boolean {
	const family = isIP(ip);
	if (family === 0) return true;
	return blockedAddresses.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

const BLOCKED_HOSTNAME_RE = /(?:^|\.)(?:localhost|local|internal)\.?$/i;

export type SafeConnectTarget = {
	url: URL;
	/** Validated public address used for the TCP connection. */
	address: string;
};

/**
 * Resolve a URL to a public connect address. Rejects private/local hosts and
 * DNS answers that only resolve to private/local IPs.
 */
export async function resolveSafeConnectTarget(
	urlString: string,
): Promise<SafeConnectTarget> {
	let url: URL;
	try {
		url = new URL(urlString);
	} catch {
		throw new Error(`Invalid URL: ${urlString}`);
	}

	if (!/^https?:$/i.test(url.protocol)) {
		throw new Error(`Refusing non-http(s) URL: ${urlString}`);
	}

	// URL.hostname keeps the brackets of an IPv6 address; isIP and the TCP
	// connection need it without them.
	const host = url.hostname.replace(/^\[|\]$/g, '');
	if (BLOCKED_HOSTNAME_RE.test(host)) {
		throw new Error(`Refusing to fetch non-public host: ${host}`);
	}

	if (isIP(host) !== 0) {
		if (isPrivateOrLocalIp(host)) {
			throw new Error(`Refusing to fetch private/local address: ${host}`);
		}
		return { url, address: host };
	}

	const results = await lookup(host, { all: true });
	const publicAddrs = results.filter((r) => !isPrivateOrLocalIp(r.address));
	const chosen = publicAddrs[0];
	if (!chosen) {
		const sample = results[0]?.address ?? 'none';
		throw new Error(
			`Refusing to fetch host ${host} (resolves to private/local address ${sample})`,
		);
	}
	return { url, address: chosen.address };
}

export type SafeFetchInit = {
	headers?: Record<string, string>;
	signal?: AbortSignal;
};

export type SafeFetchResult = {
	response: Response;
	/** Request URL (redirects are not followed). */
	url: string;
};

/**
 * Fetch via a validated public IP while keeping Host + TLS SNI as the original
 * hostname, so DNS TOCTOU cannot redirect the TCP connection to a private IP.
 * Redirects are never followed — callers must validate each Location hop.
 */
export async function safeFetch(
	urlString: string,
	init: SafeFetchInit = {},
): Promise<SafeFetchResult> {
	return fetchFromTarget(await resolveSafeConnectTarget(urlString), init);
}

/** The request behind safeFetch. It trusts the address, so call safeFetch. */
export function fetchFromTarget(
	{ url, address }: SafeConnectTarget,
	init: SafeFetchInit = {},
): Promise<SafeFetchResult> {
	const isHttps = url.protocol === 'https:';
	const transport = isHttps ? https : http;

	return new Promise<SafeFetchResult>((resolve, reject) => {
		const req = transport.request(
			{
				hostname: address,
				port: url.port ? Number(url.port) : isHttps ? 443 : 80,
				path: `${url.pathname}${url.search}`,
				headers: { ...init.headers, host: url.host },
				servername: isHttps ? url.hostname : undefined,
				signal: init.signal,
			},
			(res) => {
				// Response rejects statuses such as 999. Thrown from this callback,
				// that would end the whole process.
				try {
					const headers = new Headers();
					for (const [key, value] of Object.entries(res.headers)) {
						for (const item of [value ?? []].flat()) headers.append(key, item);
					}
					resolve({
						url: url.toString(),
						response: new Response(
							Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>,
							{
								status: res.statusCode,
								statusText: res.statusMessage,
								headers,
							},
						),
					});
				} catch (error) {
					res.destroy();
					reject(error);
				}
			},
		);

		// A `101 Switching Protocols` never reaches the callback above.
		req.on('upgrade', (_res, socket) => {
			socket.destroy();
			reject(new Error(`${url.host} switched protocols instead of answering`));
		});
		req.on('error', reject);
		req.end();
	});
}

/** A URL for logs and errors, without the query that may hold a token. */
export function withoutQuery(url: string): string {
	const { origin, pathname } = new URL(url);
	return `${origin}${pathname}`;
}

/** Follows redirects; `request` fetches one hop with `safeFetch`. */
export async function safeFetchFollowing(
	url: string,
	request: (url: string) => Promise<SafeFetchResult>,
	maxRedirects = 10,
): Promise<SafeFetchResult> {
	let current = url;
	for (let hop = 0; hop <= maxRedirects; hop++) {
		const result = await request(current);
		const { status, headers, body } = result.response;
		if (status < 300 || status >= 400) return result;
		await body?.cancel().catch(() => {});
		const location = headers.get('location');
		if (!location) {
			throw new Error(
				`Redirect without a target from ${withoutQuery(current)}`,
			);
		}
		current = new URL(location, current).toString();
	}
	throw new Error(`Too many redirects from ${withoutQuery(url)}`);
}
