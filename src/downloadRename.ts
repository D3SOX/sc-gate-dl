import { existsSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

/** Serialize destination allocation + rename + ownership claim. */
let renameChain: Promise<unknown> = Promise.resolve();

export function withDownloadRenameLock<T>(fn: () => Promise<T>): Promise<T> {
	const run = renameChain.then(fn, fn);
	renameChain = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

/** Choose a downloads/ filename that is free on disk and not owned by another job. */
export function pickUniqueDownloadFilename(options: {
	desiredFilename: string;
	currentFilename: string;
	jobId: string;
	exists: (filename: string) => boolean;
	isOwnedByOtherJob: (filename: string, jobId: string) => boolean;
}): string {
	const { desiredFilename, currentFilename, jobId, exists, isOwnedByOtherJob } =
		options;

	if (desiredFilename === currentFilename) {
		return currentFilename;
	}

	let finalName = desiredFilename;
	const blocked =
		isOwnedByOtherJob(finalName, jobId) ||
		(exists(finalName) && finalName !== currentFilename);

	if (!blocked) {
		return finalName;
	}

	const ext = extname(desiredFilename);
	const stem = basename(desiredFilename, ext);
	const shortId = jobId.slice(0, 8);
	finalName = `${stem} [${shortId}]${ext}`;
	let n = 2;
	while (exists(finalName) || isOwnedByOtherJob(finalName, jobId)) {
		finalName = `${stem} [${shortId}] (${n})${ext}`;
		n += 1;
	}
	return finalName;
}

/**
 * Claim a free downloads/ filename by creating it empty, so concurrent
 * downloads that suggest the same name never write into each other's file.
 */
export function reserveDownloadFilename(
	downloadsDir: string,
	desiredFilename: string,
): Promise<string> {
	return withDownloadRenameLock(async () => {
		const filename = pickUniqueDownloadFilename({
			desiredFilename,
			currentFilename: '',
			jobId: crypto.randomUUID(),
			exists: (name) => existsSync(join(downloadsDir, name)),
			isOwnedByOtherJob: () => false,
		});
		await Bun.write(join(downloadsDir, filename), new Uint8Array());
		return filename;
	});
}

/**
 * Atomically allocate a destination, rename the file, and claim it on the job.
 * Concurrent callers are serialized so two jobs cannot race onto the same name.
 */
export async function renameDownloadFileExclusive(options: {
	downloadsDir: string;
	jobId: string;
	currentFilename: string;
	desiredFilename: string;
	isOwnedByOtherJob: (filename: string, jobId: string) => boolean;
	claimFilenames: (jobId: string, filename: string) => void;
}): Promise<string> {
	const {
		downloadsDir,
		jobId,
		currentFilename,
		desiredFilename,
		isOwnedByOtherJob,
		claimFilenames,
	} = options;

	return withDownloadRenameLock(async () => {
		if (currentFilename === desiredFilename) {
			claimFilenames(jobId, currentFilename);
			return currentFilename;
		}

		const finalName = pickUniqueDownloadFilename({
			desiredFilename,
			currentFilename,
			jobId,
			exists: (filename) => existsSync(join(downloadsDir, filename)),
			isOwnedByOtherJob,
		});

		await rename(
			join(downloadsDir, currentFilename),
			join(downloadsDir, finalName),
		);
		claimFilenames(jobId, finalName);
		return finalName;
	});
}

/**
 * Rename a downloads/ file without replacing another one. Returns the name it
 * got.
 */
export function renameToFreeDownloadName(
	downloadsDir: string,
	from: string,
	desired: string,
): Promise<string> {
	return withDownloadRenameLock(async () => {
		const filename = pickUniqueDownloadFilename({
			desiredFilename: desired,
			currentFilename: from,
			jobId: crypto.randomUUID(),
			exists: (name) => existsSync(join(downloadsDir, name)),
			isOwnedByOtherJob: () => false,
		});
		await rename(join(downloadsDir, from), join(downloadsDir, filename));
		return filename;
	});
}
