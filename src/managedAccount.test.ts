import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGuidedLogin } from './guidedLogin';
import { forgetManagedLogin, managedLogin } from './managedAccount';
import {
	envSoundcloudTokenRefresher,
	SoundcloudTokenRefresher,
} from './soundcloudAuth';

const KEYS = [
	'MANAGED_SC_CLIENT_ID',
	'MANAGED_SC_REFRESH_TOKEN',
	'MANAGED_SC_OAUTH_TOKEN',
];
const saved = KEYS.map((key) => [key, process.env[key]] as const);
let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'sc-managed-'));
	for (const key of KEYS) delete process.env[key];
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

test('signing in to the feed leaves the gate login alone, and signing out forgets it', async () => {
	const envPath = join(dir, '.env');
	await writeFile(envPath, 'SC_CLIENT_ID=gate\nSC_REFRESH_TOKEN=gate-token\n');
	const env: Record<string, string> = {};
	const done = await runGuidedLogin(['feed'], {
		envPath,
		env,
		log: () => {},
		openBrowser: () => {
			throw new Error('The gate browser must stay closed');
		},
		feed: async () => ({
			clientId: 'web',
			refreshToken: 'own',
			accessToken: null,
		}),
	});
	expect(done).toEqual(['feed']);
	expect(env).toEqual({
		MANAGED_SC_CLIENT_ID: 'web',
		MANAGED_SC_REFRESH_TOKEN: 'own',
		MANAGED_SC_OAUTH_TOKEN: '',
	});
	expect(await readFile(envPath, 'utf8')).toStartWith(
		'SC_CLIENT_ID=gate\nSC_REFRESH_TOKEN=gate-token\n',
	);

	Object.assign(process.env, env);
	expect(managedLogin()?.clientId).toBe('web');
	await forgetManagedLogin(envPath, process.env, join(dir, 'token.json'));
	expect(managedLogin()).toBeNull();
	expect(await readFile(envPath, 'utf8')).not.toContain('own');
});

test('both accounts keep their own refresher', () => {
	const gate = envSoundcloudTokenRefresher('web', 'gate-token');
	process.env.MANAGED_SC_CLIENT_ID = 'web';
	process.env.MANAGED_SC_REFRESH_TOKEN = 'own';
	const managed = managedLogin()?.tokenRefresher;
	expect(managed).toBeDefined();
	expect(managed).not.toBe(gate);
	expect(managedLogin()?.tokenRefresher).toBe(managed);
	expect(envSoundcloudTokenRefresher('web', 'gate-token')).toBe(gate);
});

test('a renewal under way when signing out does not bring the token file back', async () => {
	const file = join(dir, 'token.json');
	const asked = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<Response>();
	const refresher = new SoundcloudTokenRefresher({
		clientId: 'web',
		refreshToken: 'own',
		file,
		fetch: () => {
			asked.resolve();
			return answer.promise;
		},
	});
	const token = refresher.accessToken();
	await asked.promise;
	const retired = refresher.retire();
	answer.resolve(Response.json({ access_token: 'new', refresh_token: 'next' }));
	await retired;
	expect(await token).toBe('new');
	expect(await Bun.file(file).exists()).toBe(false);
});
