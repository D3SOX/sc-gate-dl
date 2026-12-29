import { useState } from 'react';
import { toast } from 'sonner';
import type { CleanupResult, LoginProvider, Logins } from '../../../src/types';
import { API_BASE, errorMessage, readAnswer } from './apiBase';
import { cleanupSummary, LOGIN_NAMES } from './serverTools';

export const CLEANUP_SOUNDCLOUD_DESCRIPTION =
	'This unfollows, unlikes, and deletes comments and reposts on the account the gates use.';

/** Undoes what gates did on SoundCloud. Says whether nothing is left of it. */
export async function runCleanup(
	path: string,
	texts: { loading: string; done: string; nothing: string; failed: string },
): Promise<boolean> {
	const id = toast.loading(texts.loading);
	try {
		const result = await readAnswer<CleanupResult>(
			await fetch(`${API_BASE}${path}`, { method: 'POST' }),
			'Check the server log.',
		);
		const summary = cleanupSummary(result);
		const skipped = result.unfollowsSkipped
			? 'Nobody was unfollowed: the server could not tell whom this gate followed.'
			: null;
		if (result.failed) {
			toast.warning(
				`SoundCloud refused ${result.failed} item${result.failed === 1 ? '' : 's'}`,
				{
					id,
					description: [summary, result.firstError, skipped]
						.filter(Boolean)
						.join('. '),
					duration: 12_000,
				},
			);
			return false;
		}
		toast.success(texts.done, {
			id,
			description: [summary ?? texts.nothing, skipped]
				.filter(Boolean)
				.join('. '),
		});
		return true;
	} catch (err) {
		toast.error(texts.failed, { id, description: errorMessage(err) });
		return false;
	}
}

/** Signs the server in, and undoes what gates did on its SoundCloud account. */
export function useSoundcloudAccount(
	browserViewUrl: string | null,
	setBrowserViewOpen: (open: boolean) => void,
) {
	const [signingIn, setSigningIn] = useState<LoginProvider | null>(null);

	const cleanupSoundcloud = () =>
		runCleanup('/api/soundcloud/cleanup', {
			loading: 'Cleaning up SoundCloud',
			done: 'SoundCloud cleaned up',
			nothing: 'Nothing needed cleaning up.',
			failed: 'Cleanup failed',
		});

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
			await readAnswer(
				await fetch(`${API_BASE}/api/logins/${provider}`, { method: 'POST' }),
				'The server could not start the sign-in.',
			);
			let logins: Logins | null = null;
			let failedPolls = 0;
			while (!logins || logins.signingIn) {
				await new Promise((resolve) => setTimeout(resolve, 2000));
				// The sign-in goes on on the server while this page is offline.
				const poll = await fetch(`${API_BASE}/api/logins`).catch(() => null);
				if (poll?.ok) {
					logins = (await poll.json()) as Logins;
					failedPolls = 0;
				} else if (++failedPolls >= 5) {
					throw new Error('The server stopped answering. Check its log.');
				}
			}
			const last = logins.last;
			if (last?.provider === provider && last.ok) {
				toast.success(`Signed in to ${name}`, {
					id: toastId,
					// Else the toast keeps the instructions it started with.
					description: undefined,
				});
			} else {
				toast.error(`${name} sign-in did not finish`, {
					id: toastId,
					description: last?.message,
				});
			}
		} catch (err) {
			toast.error(`${name} sign-in did not finish`, {
				id: toastId,
				description: errorMessage(err),
			});
		} finally {
			setSigningIn(null);
			setBrowserViewOpen(false);
		}
	};

	return { cleanupSoundcloud, signingIn, signIn };
}
