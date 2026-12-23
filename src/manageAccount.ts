import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { runGuidedLogin } from './guidedLogin';
import { managedLogin } from './managedAccount';
import { SoundcloudClient } from './soundcloud.ts';

if (process.argv.includes('--login')) {
	const done = await runGuidedLogin(['feed']);
	if (done.length === 0) process.exit(1);
	console.log('Restart a running sc-gate-dl server to use this account.');
}

const login = managedLogin();
if (!login) {
	console.error(
		'Your own SoundCloud account is not signed in. Run `bun manage-acc --login`.',
	);
	process.exit(1);
}

const client = new SoundcloudClient({ credentials: login });

const exportData = await client.exportManagedAccountData();
const me = exportData.me;
console.log(
	`Using managed SoundCloud account: ${getString(me.username) ?? getString(me.id) ?? 'unknown'}`,
);
const accountSlug = sanitizePathSegment(
	getString(me.permalink) ??
		getString(me.username) ??
		getString(me.id) ??
		'managed-account',
);
const timestamp = new Date().toISOString().replaceAll(':', '-');
const exportDir = join('exports', `${accountSlug}-${timestamp}`);

await mkdir(exportDir, { recursive: true });

await Promise.all([
	writeJson(join(exportDir, 'account.json'), exportData.me),
	writeJson(join(exportDir, 'followed-users.json'), exportData.followedUsers),
	writeJson(join(exportDir, 'liked-tracks.json'), exportData.likedTracks),
	writeJson(join(exportDir, 'reposted-tracks.json'), exportData.repostedTracks),
	writeJson(join(exportDir, 'playlists.json'), exportData.ownedPlaylists),
	writeJson(
		join(exportDir, 'reposted-playlists.json'),
		exportData.repostedPlaylists,
	),
	writeJson(join(exportDir, 'summary.json'), {
		exportedAt: new Date().toISOString(),
		account: {
			id: getString(me.id),
			username: getString(me.username),
			permalink: getString(me.permalink),
			permalinkUrl: getString(me.permalink_url),
		},
		counts: {
			followedUsers: exportData.followedUsers.length,
			likedTracks: exportData.likedTracks.length,
			repostedTracks: exportData.repostedTracks.length,
			playlists: exportData.ownedPlaylists.length,
			repostedPlaylists: exportData.repostedPlaylists.length,
		},
	}),
]);

console.log(`Managed account export written to ${exportDir}`);
console.log(`- followed users: ${exportData.followedUsers.length}`);
console.log(`- liked tracks: ${exportData.likedTracks.length}`);
console.log(`- reposted tracks: ${exportData.repostedTracks.length}`);
console.log(`- playlists: ${exportData.ownedPlaylists.length}`);
console.log(`- reposted playlists: ${exportData.repostedPlaylists.length}`);

async function writeJson(path: string, data: unknown) {
	await Bun.write(path, `${JSON.stringify(data, null, 2)}\n`);
}

function getString(value: unknown): string | undefined {
	if (typeof value === 'string' || typeof value === 'number') {
		return String(value);
	}
	return undefined;
}

function sanitizePathSegment(value: string): string {
	return value
		.trim()
		.replace(/[^a-zA-Z0-9._-]+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '');
}
