import { useCallback, useState } from 'react';
import { toast } from 'sonner';
import { API_BASE } from './apiBase';
import {
	type CleanupResult,
	cleanupSummary,
	LOGIN_NAMES,
	type LoginProvider,
	type Logins,
} from './serverTools';

export const CLEANUP_SOUNDCLOUD_DESCRIPTION =
	'This unfollows, unlikes, and deletes comments and reposts on the account the gates use.';

/** Signs the server in, and undoes what gates did on its SoundCloud account. */
export function useSoundcloudAccount(
	browserViewUrl: string | null,
	setBrowserViewOpen: (open: boolean) => void,
) {
	const [signingIn, setSigningIn] = useState<LoginProvider | null>(null);

	const cleanupSoundcloud = useCallback(async () => {
		const toastId = toast.loading('Cleaning up SoundCloud');

		try {
			const response = await fetch(`${API_BASE}/api/soundcloud/cleanup`, {
				method: 'POST',
			});
			const data = await response.json();

			if (!response.ok) {
				throw new Error(
					data.error || 'The server could not clean up the account.',
				);
			}

			const result = data as CleanupResult;
			const summary = cleanupSummary(result);
			if (result.failed) {
				toast.warning(
					`SoundCloud refused ${result.failed} item${result.failed === 1 ? '' : 's'}`,
					{
						id: toastId,
						description: [summary, result.firstError]
							.filter(Boolean)
							.join('. '),
						duration: 12_000,
					},
				);
				return;
			}

			toast.success('SoundCloud cleaned up', {
				id: toastId,
				description: summary ?? 'Nothing needed cleaning up.',
			});
		} catch (err) {
			toast.error('Cleanup failed', {
				id: toastId,
				description:
					err instanceof Error ? err.message : 'Check the server log.',
			});
		}
	}, []);

	// Suggested after a gated download; the menu asks with a modal instead.
	const showCleanupSoundcloudToast = useCallback(() => {
		toast('Clean up your SoundCloud account?', {
			description: CLEANUP_SOUNDCLOUD_DESCRIPTION,
			closeButton: false,
			duration: Infinity,
			action: {
				label: 'Clean up',
				onClick: () => void cleanupSoundcloud(),
			},
			cancel: {
				label: 'Cancel',
				onClick: () => {},
			},
		});
	}, [cleanupSoundcloud]);

	/** Starts a sign-in on the server and waits until it ends. */
	const signIn = async (provider: LoginProvider) => {
		const name = LOGIN_NAMES[provider];
		if (browserViewUrl) setBrowserViewOpen(true);
		const toastId = toast.loading(`Signing in to ${name}`, {
			description: browserViewUrl
				? 'Sign in in the remote browser view.'
				: 'Sign in in the browser window on the server.',
		});
		setSigningIn(provider);
		try {
			const response = await fetch(`${API_BASE}/api/logins/${provider}`, {
				method: 'POST',
			});
			if (!response.ok) {
				const data = await response.json().catch(() => ({}));
				throw new Error(
					(data as { error?: string }).error ||
						'The server could not start the sign-in.',
				);
			}
			let logins: Logins | null = null;
			let failedPolls = 0;
			while (!logins || logins.signingIn) {
				await new Promise((resolve) => setTimeout(resolve, 2000));
				const poll = await fetch(`${API_BASE}/api/logins`);
				if (poll.ok) {
					logins = (await poll.json()) as Logins;
					failedPolls = 0;
				} else if (++failedPolls >= 5) {
					throw new Error('The server stopped answering. Check its log.');
				}
			}
			const last = logins.last;
			if (last?.provider === provider && last.ok) {
				toast.success(`Signed in to ${name}`, { id: toastId });
			} else {
				toast.error(`${name} sign-in did not finish`, {
					id: toastId,
					description: last?.message,
				});
			}
		} catch (err) {
			toast.error(`${name} sign-in did not finish`, {
				id: toastId,
				description:
					err instanceof Error ? err.message : 'Check the server log.',
			});
		} finally {
			setSigningIn(null);
			setBrowserViewOpen(false);
		}
	};

	const initializeLogins = async () => {
		if (browserViewUrl) {
			setBrowserViewOpen(true);
		}
		const toastId = toast.loading('Initializing logins');
		let stillRunning = false;

		try {
			const response = await fetch(`${API_BASE}/api/logins/initialize`, {
				method: 'POST',
			});
			const data = await response.json();

			if (response.status === 409) {
				// Still running from an earlier click: show where to finish it.
				stillRunning = true;
				toast.info('Initialize logins is already running', {
					id: toastId,
					description: data.error,
				});
				return;
			}
			if (!response.ok) {
				throw new Error(
					data.error || 'The server could not initialize the logins.',
				);
			}

			toast.success('Logins initialized', {
				id: toastId,
			});
		} catch (err) {
			toast.error('Login initialization failed', {
				id: toastId,
				description:
					err instanceof Error ? err.message : 'Check the server log.',
			});
		} finally {
			if (!stillRunning) setBrowserViewOpen(false);
		}
	};

	return {
		cleanupSoundcloud,
		showCleanupSoundcloudToast,
		signingIn,
		signIn,
		initializeLogins,
	};
}
