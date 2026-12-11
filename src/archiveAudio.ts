import { basename, extname, join } from 'node:path';
import { safeDownloadBasename } from './downloadCleanup';
import { reserveDownloadFilename } from './downloadRename';

const MAX_EXTRACTED_AUDIO_BYTES = 512 * 1024 * 1024;
const AUDIO_EXTENSION_PRIORITY = [
	'.flac',
	'.wav',
	'.aiff',
	'.aif',
	'.ape',
	'.wv',
	'.alac',
	'.mp3',
	'.m4a',
	'.aac',
	'.ogg',
	'.opus',
	'.webm',
] as const;

/** ZIP signatures for regular, empty, and spanned archives. */
export function hasZipSignature(bytes: Uint8Array): boolean {
	return (
		bytes.length >= 4 &&
		bytes[0] === 0x50 &&
		bytes[1] === 0x4b &&
		((bytes[2] === 0x03 && bytes[3] === 0x04) ||
			(bytes[2] === 0x05 && bytes[3] === 0x06) ||
			(bytes[2] === 0x07 && bytes[3] === 0x08))
	);
}

function audioPriority(member: string): number {
	const extension = extname(member).toLowerCase();
	return AUDIO_EXTENSION_PRIORITY.indexOf(
		extension as (typeof AUDIO_EXTENSION_PRIORITY)[number],
	);
}

/** Pick one audio payload, preferring known lossless formats. */
export function selectArchiveAudioMember(members: string[]): string | null {
	const candidates = members
		.filter((member) => {
			const parts = member.split(/[\\/]/);
			const memberBase = parts.at(-1) ?? '';
			return (
				memberBase.length > 0 &&
				!member.endsWith('/') &&
				!parts.includes('__MACOSX') &&
				!memberBase.startsWith('._')
			);
		})
		.map((member) => ({ member, priority: audioPriority(member) }))
		.filter((candidate) => candidate.priority >= 0)
		.sort(
			(a, b) =>
				a.priority - b.priority ||
				a.member.split(/[\\/]/).length - b.member.split(/[\\/]/).length ||
				a.member.localeCompare(b.member),
		);
	return candidates[0]?.member ?? null;
}

function safeExtractedFilename(member: string): string {
	const memberBase = basename(member.replace(/\\/g, '/'));
	const withoutControlCharacters = [...memberBase]
		.filter((character) => {
			const code = character.charCodeAt(0);
			return code > 31 && code !== 127;
		})
		.join('');
	const cleaned = withoutControlCharacters
		.replace(/[<>:"/\\|?*]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
	return cleaned || `extracted-audio${extname(member)}`;
}

export interface ZipExtractor {
	kind: 'unzip' | 'bsdtar';
	bin: string;
}

/** True when `bin --version` names bsdtar, as the Windows and macOS `tar` do. */
function isBsdtar(bin: string): boolean {
	try {
		const result = Bun.spawnSync([bin, '--version'], {
			stdout: 'pipe',
			stderr: 'ignore',
		});
		return result.stdout.toString().includes('bsdtar');
	} catch {
		return false;
	}
}

/**
 * The tool that reads the ZIP: unzip, else libarchive's bsdtar, which is the
 * `tar` that ships with Windows 10+ and macOS. GNU tar, such as Git Bash's,
 * cannot read ZIPs, so a `tar` counts only when it is bsdtar.
 */
export function findZipExtractor(
	which: (name: string) => string | null = Bun.which,
	checkBsdtar: (bin: string) => boolean = isBsdtar,
): ZipExtractor | null {
	const unzip = which('unzip');
	if (unzip) return { kind: 'unzip', bin: unzip };
	const bsdtar = which('bsdtar');
	if (bsdtar) return { kind: 'bsdtar', bin: bsdtar };
	const tar = which('tar');
	return tar && checkBsdtar(tar) ? { kind: 'bsdtar', bin: tar } : null;
}

async function runForText(
	extractor: ZipExtractor,
	args: string[],
): Promise<string> {
	const process = Bun.spawn([extractor.bin, ...args], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(process.stdout).text(),
		new Response(process.stderr).text(),
		process.exited,
	]);
	if (exitCode !== 0) {
		throw new Error(
			stderr.trim() || `${extractor.kind} exited with code ${exitCode}`,
		);
	}
	return stdout;
}

const BSDTAR_ESCAPES: Record<string, number> = {
	a: 7,
	b: 8,
	f: 12,
	n: 10,
	r: 13,
	t: 9,
	v: 11,
	'\\': 92,
};

/**
 * A member name as bsdtar lists it: it writes `\t`, `\\` and `\001`-style
 * escapes for characters it won't print, but matches patterns against the
 * real name.
 */
export function decodeBsdtarName(listed: string): string {
	if (!listed.includes('\\')) return listed;
	const bytes: number[] = [];
	const encoder = new TextEncoder();
	for (let i = 0; i < listed.length; i++) {
		const octal = /^[0-7]{3}/.exec(listed.slice(i + 1, i + 4));
		const escaped = BSDTAR_ESCAPES[listed[i + 1] ?? ''];
		if (listed[i] === '\\' && octal) {
			bytes.push(Number.parseInt(octal[0], 8));
			i += 3;
		} else if (listed[i] === '\\' && escaped !== undefined) {
			bytes.push(escaped);
			i += 1;
		} else {
			const codePoint = listed.codePointAt(i) ?? 0;
			const character = String.fromCodePoint(codePoint);
			bytes.push(...encoder.encode(character));
			i += character.length - 1;
		}
	}
	return new TextDecoder().decode(new Uint8Array(bytes));
}

function listArgs(extractor: ZipExtractor, archivePath: string): string[] {
	return extractor.kind === 'unzip'
		? ['-Z1', archivePath]
		: ['-tf', archivePath];
}

function extractArgs(
	extractor: ZipExtractor,
	archivePath: string,
	member: string,
): string[] {
	// Both treat member names as wildcard patterns, so escape `[`, `*` and `?`.
	const pattern = member.replace(/[[\]*?\\]/g, '\\$&');
	return extractor.kind === 'unzip'
		? ['-p', archivePath, pattern]
		: ['-xOqf', archivePath, pattern];
}

async function extractMember(
	extractor: ZipExtractor,
	archivePath: string,
	member: string,
	outputPath: string,
): Promise<void> {
	const process = Bun.spawn(
		[extractor.bin, ...extractArgs(extractor, archivePath, member)],
		{
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);
	const stderrPromise = new Response(process.stderr).text();
	const writer = Bun.file(outputPath).writer();
	let extractedBytes = 0;
	try {
		for await (const chunk of process.stdout) {
			extractedBytes += chunk.byteLength;
			if (extractedBytes > MAX_EXTRACTED_AUDIO_BYTES) {
				process.kill();
				throw new Error(
					`Audio file in ZIP is too large (max ${MAX_EXTRACTED_AUDIO_BYTES} bytes)`,
				);
			}
			writer.write(chunk);
		}
		await writer.end();
		const stderr = await stderrPromise;
		const exitCode = await process.exited;
		if (exitCode !== 0) {
			throw new Error(
				stderr.trim() || `${extractor.kind} exited with code ${exitCode}`,
			);
		}
		if (extractedBytes === 0) {
			throw new Error('Selected audio file in ZIP is empty');
		}
	} catch (error) {
		process.kill();
		try {
			await writer.end();
		} catch {
			// Ignore a second close after extraction failure.
		}
		await Promise.allSettled([process.exited, stderrPromise]);
		await Bun.file(outputPath)
			.delete()
			.catch(() => {});
		throw error;
	}
}

/**
 * Return the original filename for normal downloads. For a ZIP, extract the
 * best audio member and remove the archive only after extraction succeeds.
 */
export async function resolveDownloadedAudio(
	filename: string,
	downloadsDir = './downloads',
	extractor: ZipExtractor | null = findZipExtractor(),
): Promise<string> {
	const archiveFilename = safeDownloadBasename(filename);
	if (!archiveFilename) throw new Error('Downloaded filename is unsafe');
	const archivePath = join(downloadsDir, archiveFilename);
	const signature = new Uint8Array(
		await Bun.file(archivePath).slice(0, 4).arrayBuffer(),
	);
	if (!hasZipSignature(signature)) return archiveFilename;

	if (!extractor) {
		throw new Error(
			'The downloaded file is a ZIP, but neither unzip nor bsdtar is installed or in PATH (GNU tar cannot read ZIPs).',
		);
	}

	const listing = await runForText(extractor, listArgs(extractor, archivePath));
	const lines = listing.split(/\r?\n/);
	const member = selectArchiveAudioMember(
		extractor.kind === 'bsdtar' ? lines.map(decodeBsdtarName) : lines,
	);
	if (!member) {
		throw new Error(
			'The downloaded ZIP does not contain a supported audio file',
		);
	}

	const outputFilename = await reserveDownloadFilename(
		downloadsDir,
		safeExtractedFilename(member),
	);
	await extractMember(
		extractor,
		archivePath,
		member,
		join(downloadsDir, outputFilename),
	);
	await Bun.file(archivePath).delete();
	// JSON form: a decoded bsdtar name can hold terminal control characters.
	console.log(`Extracted ${JSON.stringify(member)} from ${archiveFilename}`);
	return outputFilename;
}
