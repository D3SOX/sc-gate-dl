import { existsSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

/** Serialize picking a free name and taking it. */
let renameChain: Promise<unknown> = Promise.resolve();

export function withDownloadRenameLock<T>(fn: () => Promise<T>): Promise<T> {
	const run = renameChain.then(fn, fn);
	renameChain = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

/** `desired`, or a variant with a ` [shortId]` suffix when it is taken. */
function freeName(
	desired: string,
	id: string,
	isTaken: (name: string) => boolean,
): string {
	const extension = extname(desired);
	const stem = `${basename(desired, extension)} [${id.slice(0, 8)}]`;
	let name = desired;
	for (let n = 1; isTaken(name); n += 1) {
		name = n === 1 ? `${stem}${extension}` : `${stem} (${n})${extension}`;
	}
	return name;
}

/**
 * Claim a free downloads/ filename by creating it empty, so concurrent
 * downloads that suggest the same name never write into each other's file.
 */
export function reserveDownloadFilename(
	downloadsDir: string,
	desired: string,
): Promise<string> {
	return withDownloadRenameLock(async () => {
		const filename = freeName(desired, crypto.randomUUID(), (name) =>
			existsSync(join(downloadsDir, name)),
		);
		await Bun.write(join(downloadsDir, filename), new Uint8Array());
		return filename;
	});
}

/** The name `renameToFreeDownloadName` would give the file now. */
export function freeDownloadName(
	downloadsDir: string,
	from: string,
	desired: string,
	{
		id = crypto.randomUUID(),
		mayReplace,
	}: { id?: string; mayReplace?: string } = {},
): string {
	return freeName(
		desired,
		id,
		(name) =>
			name !== from &&
			name !== mayReplace &&
			existsSync(join(downloadsDir, name)),
	);
}

/**
 * Rename a downloads/ file without replacing another one, except `mayReplace`.
 * Returns the name it got.
 */
export function renameToFreeDownloadName(
	downloadsDir: string,
	from: string,
	desired: string,
	options: { id?: string; mayReplace?: string } = {},
): Promise<string> {
	return withDownloadRenameLock(async () => {
		const filename = freeDownloadName(downloadsDir, from, desired, options);
		await rename(join(downloadsDir, from), join(downloadsDir, filename));
		return filename;
	});
}
