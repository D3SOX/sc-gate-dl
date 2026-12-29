type Env = Record<string, string | undefined>;

/** The gate browser's proxy, for when SoundCloud blocks this network. */
export function browserProxy(env: Env = process.env): string | undefined {
	return env.CLOAKBROWSER_PROXY?.trim() || env.PROXY_URL?.trim() || undefined;
}

/** The proxy for requests to SoundCloud's API. */
export function apiProxy(env: Env = process.env): string | undefined {
	return env.SC_API_PROXY?.trim() || browserProxy(env);
}

/** `apiProxy`, when Bun's fetch can use it: it takes HTTP(S) proxies but not SOCKS. */
export function fetchProxy(env: Env = process.env): string | undefined {
	const proxy = apiProxy(env);
	return proxy && /^https?:\/\//i.test(proxy) ? proxy : undefined;
}
