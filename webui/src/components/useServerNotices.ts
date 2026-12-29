import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { API_BASE } from './apiBase';
import { parseOutdatedServer } from './deepLink';

const SERVER_OUTDATED_TOAST_ID = 'server-outdated';
const VERSION_RECHECK_MS = 60 * 60 * 1000;

/**
 * Says once why the server crashed, and when a newer release is out.
 * Returns the version the server runs, or null while it is unknown.
 */
export function useServerNotices(): string | null {
	const [serverVersion, setServerVersion] = useState<string | null>(null);

	// Told once, by the first page that asks after the service restarted it.
	useEffect(() => {
		void fetch(`${API_BASE}/api/last-crash`)
			.then((response) => (response.ok ? response.json() : null))
			.then(
				(data: { crash?: { message: string; at: string } | null } | null) => {
					const crash = data?.crash;
					if (!crash) return;
					const at = new Date(crash.at);
					toast.warning('The server crashed and was restarted', {
						description: `${Number.isNaN(at.getTime()) ? '' : `${at.toLocaleString()}: `}${crash.message}. The queue continues, but a download on an open page has to be started again.`,
						duration: Number.POSITIVE_INFINITY,
					});
					return fetch(`${API_BASE}/api/last-crash`, { method: 'DELETE' });
				},
			)
			.catch(() => {});
	}, []);

	useEffect(() => {
		let cancelled = false;
		// The release the notice was shown for, so a dismissed notice only
		// comes back for a newer one.
		let notifiedVersion: string | null = null;
		const checkVersion = async () => {
			try {
				const response = await fetch(`${API_BASE}/api/version`);
				if (!response.ok || cancelled) return;
				const answer = await response.json();
				if (cancelled) return;
				setServerVersion(answer.version ?? null);
				const outdated = parseOutdatedServer(answer);
				if (!outdated) {
					toast.dismiss(SERVER_OUTDATED_TOAST_ID);
					notifiedVersion = null;
					return;
				}
				if (outdated.latestVersion === notifiedVersion) return;
				notifiedVersion = outdated.latestVersion;
				toast.info(`sc-gate-dl ${outdated.latestVersion} is out`, {
					id: SERVER_OUTDATED_TOAST_ID,
					description: `The server runs ${outdated.version}. Update it and restart it.`,
					action: outdated.releaseUrl
						? {
								label: 'What’s new',
								onClick: () =>
									window.open(outdated.releaseUrl ?? '', '_blank', 'noopener'),
							}
						: undefined,
					duration: Number.POSITIVE_INFINITY,
				});
			} catch {
				// An older server has no version endpoint.
			}
		};
		let lastCheck = Date.now();
		// The server caches its result, so this only limits requests.
		const checkOnReturn = () => {
			if (document.visibilityState !== 'visible') return;
			if (Date.now() - lastCheck < VERSION_RECHECK_MS) return;
			lastCheck = Date.now();
			void checkVersion();
		};
		void checkVersion();
		document.addEventListener('visibilitychange', checkOnReturn);
		return () => {
			cancelled = true;
			document.removeEventListener('visibilitychange', checkOnReturn);
		};
	}, []);

	return serverVersion;
}
