import { rm } from 'node:fs/promises';
import { setEnvValues } from './envFile';
import type { SoundcloudSession } from './guidedLogin';
import {
	checkSoundcloudAccess,
	envSoundcloudTokenRefresher,
	type SoundcloudLoginCheck,
	type SoundcloudTokenRefresher,
} from './soundcloudAuth';

/**
 * The user's own SoundCloud account, next to the throwaway one gates use. It
 * is only read: for its feed, for streaming and for `bun manage-acc`. Do not
 * use it with `SoundcloudClient` in the server: soundcloud.ts keeps its token
 * in static fields, so gates would then follow and repost with this account.
 */
export const MANAGED_TOKEN_FILE = 'soundcloud-managed-token.json';
export const MANAGED_NOT_SIGNED_IN =
	'Your own SoundCloud account is not signed in. Sign in to SoundCloud feed under Settings in the Web UI.';

export interface ManagedLogin {
	clientId: string;
	/** What `.env` holds; use `accessToken` for a token that still works. */
	oauthToken?: string;
	tokenRefresher?: SoundcloudTokenRefresher;
	accessToken: () => Promise<string>;
}

/** The login in `.env`, or null without one. */
export function managedLogin(): ManagedLogin | null {
	const clientId = process.env.MANAGED_SC_CLIENT_ID;
	const oauthToken = process.env.MANAGED_SC_OAUTH_TOKEN || undefined;
	const refreshToken = process.env.MANAGED_SC_REFRESH_TOKEN?.trim();
	if (!clientId || (!oauthToken && !refreshToken)) return null;
	const tokenRefresher = refreshToken
		? envSoundcloudTokenRefresher(clientId, refreshToken, oauthToken, {
				file: MANAGED_TOKEN_FILE,
				loginHint: 'Sign in to your own SoundCloud account again.',
			})
		: undefined;
	return {
		clientId,
		oauthToken,
		tokenRefresher,
		accessToken: async () =>
			tokenRefresher ? tokenRefresher.accessToken() : (oauthToken ?? ''),
	};
}

export async function checkManagedLogin(): Promise<{
	state: SoundcloudLoginCheck['state'] | 'missing';
	username: string | null;
}> {
	const login = managedLogin();
	return login
		? checkSoundcloudAccess(login.clientId, login.accessToken)
		: { state: 'missing', username: null };
}

/** Saves a sign-in; an access token of an older login is blanked. */
export async function saveManagedSession(
	session: SoundcloudSession,
	envPath = '.env',
	env: Partial<Record<string, string>> = process.env,
): Promise<void> {
	const values = {
		MANAGED_SC_CLIENT_ID: session.clientId,
		MANAGED_SC_REFRESH_TOKEN: session.refreshToken,
		MANAGED_SC_OAUTH_TOKEN: session.accessToken ?? '',
	};
	await setEnvValues(envPath, values);
	Object.assign(env, values);
}

/** Forgets the account and its tokens on this machine. */
export async function forgetManagedLogin(
	envPath = '.env',
	env: Partial<Record<string, string>> = process.env,
	tokenFile = MANAGED_TOKEN_FILE,
): Promise<void> {
	const refresher = managedLogin()?.tokenRefresher;
	const values = {
		MANAGED_SC_CLIENT_ID: '',
		MANAGED_SC_REFRESH_TOKEN: '',
		MANAGED_SC_OAUTH_TOKEN: '',
	};
	await setEnvValues(envPath, values);
	for (const key of Object.keys(values)) delete env[key];
	await refresher?.retire();
	await rm(tokenFile, { force: true });
}
