import { repository, version as runningVersion } from '../package.json';

const CHECK_INTERVAL_MS = 60 * 60 * 1000;
/** After a failed check, such as one before the network was up. */
const RETRY_INTERVAL_MS = 60 * 1000;

export type ServerVersion = {
	version: string;
	/** The newest release, or null when it is unknown. */
	latestVersion: string | null;
	/** Whether `latestVersion` is newer than `version`. */
	outdated: boolean;
	/** The newest release's page, which lists its changes. */
	releaseUrl: string | null;
};

/** Compares the running version with the newest GitHub release. */
export async function checkServerVersion(
	version: string = runningVersion,
	request: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<ServerVersion> {
	const repo = new URL(repository.url).pathname.slice(1);
	try {
		const response = await request(
			`https://api.github.com/repos/${repo}/releases/latest`,
			{
				headers: { 'User-Agent': 'sc-gate-dl' },
				signal: AbortSignal.timeout(15_000),
			},
		);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const release = (await response.json()) as {
			tag_name: string;
			html_url: string;
		};
		const latestVersion = release.tag_name.replace(/^v/, '');
		return {
			version,
			latestVersion,
			outdated: Bun.semver.order(latestVersion, version) > 0,
			releaseUrl: release.html_url,
		};
	} catch {
		return { version, latestVersion: null, outdated: false, releaseUrl: null };
	}
}

/** Looks for a newer release at most once an hour. */
export function createVersionChecker() {
	let version: Promise<ServerVersion>;
	let nextCheck = 0;
	return (): Promise<ServerVersion> => {
		if (Date.now() >= nextCheck) {
			nextCheck = Date.now() + CHECK_INTERVAL_MS;
			version = checkServerVersion().then((found) => {
				if (!found.latestVersion) nextCheck = Date.now() + RETRY_INTERVAL_MS;
				return found;
			});
		}
		return version;
	};
}
