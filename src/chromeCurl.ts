import { readdir } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

// `curl_chrome150` on Linux and macOS. The Windows release ships one
// curl-impersonate.exe with `curl_chrome150.bat` wrappers beside it; older
// Windows builds had `curl_chrome131.exe`.
const CHROME_CURL = /^curl_chrome(\d+)(\.exe|\.bat)?$/i;

/**
 * Returns the command for the newest Chrome target of curl-impersonate on
 * PATH (e.g. `curl_chrome150`), so the TLS fingerprint stays current as the
 * package updates. Skips variants such as `curl_chrome133a` and `_android`.
 *
 * A Windows `.bat` wrapper is not run, since cmd.exe would reinterpret the
 * cookies and headers passed to it. The program it wraps runs instead, with
 * the wrapper's arguments.
 */
export async function findNewestChromeCurl(
	path = process.env.PATH ?? '',
): Promise<string[] | undefined> {
	let best: { version: number; command: string[] } | undefined;
	for (const dir of path.split(delimiter).filter(Boolean)) {
		const entries = await readdir(dir).catch(() => [] as string[]);
		const program = entries.find(
			(entry) => entry.toLowerCase() === 'curl-impersonate.exe',
		);
		for (const entry of entries) {
			const match = CHROME_CURL.exec(entry);
			const version = Number(match?.[1]);
			if (!match || !(version > (best?.version ?? 0))) continue;
			if (match[2]?.toLowerCase() !== '.bat') {
				best = { version, command: [join(dir, entry)] };
			} else if (program) {
				best = {
					version,
					command: [
						join(dir, program),
						'--compressed',
						'--impersonate',
						`chrome${version}`,
					],
				};
			}
		}
	}
	return best?.command;
}

let cached: Promise<string[] | undefined> | undefined;

export function chromeCurl(): Promise<string[] | undefined> {
	cached ??= findNewestChromeCurl();
	return cached;
}
