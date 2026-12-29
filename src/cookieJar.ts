/** Keeps a response's cookies in `jar`, skipping malformed ones. */
export function storeCookies(
	jar: Map<string, string>,
	response: Response,
): void {
	for (const header of response.headers.getSetCookie()) {
		const pair = header.split(';', 1)[0] ?? '';
		const separator = pair.indexOf('=');
		if (separator <= 0) continue;
		jar.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
	}
}

export function cookieHeader(jar: Map<string, string>): string {
	return Array.from(jar, ([name, value]) => `${name}=${value}`).join('; ');
}
