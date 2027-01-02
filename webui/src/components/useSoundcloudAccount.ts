import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type {
	CleanupResult,
	LoginProvider,
	Logins,
	SoundcloudLoginState,
} from '../../../src/types';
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

/**
 * Waits until no sign-in is open on the server. Throws when that does not
 * answer `maxFailedPolls` times in a row.
 */
async function waitForSignIn(
	maxFailedPolls = Number.POSITIVE_INFINITY,
): Promise<Logins> {
	let failedPolls = 0;
	for (;;) {
		await new Promise((resolve) => setTimeout(resolve, 2000));
		// The sign-in goes on on the server while this page is offline.
		const logins = await fetch(`${API_BASE}/api/logins`)
			.then((poll) => (poll.ok ? (poll.json() as Promise<Logins>) : null))
			.catch(() => null);
		if (logins) {
			if (!logins.signingIn) return logins;
			failedPolls = 0;
		} else if (++failedPolls >= maxFailedPolls) {
			throw new Error('The server stopped answering. Check its log.');
		}
	}
}

/** Signs the server in, and undoes what gates did on its SoundCloud account. */
export function useSoundcloudAccount(
	browserViewUrl: string | null,
	setBrowserViewOpen: (open: boolean) => void,
	onSignInEnded: (provider: LoginProvider) => void,
) {
	const [signingIn, setSigningIn] = useState<LoginProvider | null>(null);
	/** The account the gates use; null until the server checked it. */
	const [loginState, setLoginState] = useState<SoundcloudLoginState | null>(
		null,
	);

	/** A sign-in from this page knows more than the check from when it loaded. */
	const startedSignInRef = useRef(false);
	const onSignInEndedRef = useRef(onSignInEnded);
	onSignInEndedRef.current = onSignInEnded;

	useEffect(() => {
		void (async () => {
			try {
				const response = await fetch(`${API_BASE}/api/logins`);
				if (!response.ok) return;
				let logins = (await response.json()) as Logins;
				if (startedSignInRef.current) return;
				setLoginState(logins.soundcloud);
				if (!logins.signingIn) return;
				// Started before this page loaded, or on another one.
				const provider = logins.signingIn;
				setSigningIn(provider);
				logins = await waitForSignIn();
				setLoginState(logins.soundcloud);
				setSigningIn(null);
				onSignInEndedRef.current(provider);
			} catch {
				// The server is unreachable, which the next request reports.
			}
		})();
	}, []);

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
		startedSignInRef.current = true;
		setSigningIn(provider);
		try {
			await readAnswer(
				await fetch(`${API_BASE}/api/logins/${provider}`, { method: 'POST' }),
				'The server could not start the sign-in.',
			);
			const { last, soundcloud } = await waitForSignIn(5);
			setLoginState(soundcloud);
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
			onSignInEnded(provider);
		}
	};

	return { cleanupSoundcloud, loginState, signingIn, signIn };
}
