import { basename, extname, join } from 'node:path';
import { safeDownloadBasename } from './downloadCleanup';
import { reserveDownloadFilename } from './downloadRename';
import {
	LOSSLESS_EXTENSIONS,
	LOSSY_EXTENSIONS,
	sanitizeFilenamePart,
} from './outputFormat';
import { titleMatchScore } from './titleMatch';
import { runForText } from './utils';

const MAX_EXTRACTED_AUDIO_BYTES = 512 * 1024 * 1024;
const AUDIO_EXTENSION_PRIORITY: string[] = [
	...LOSSLESS_EXTENSIONS,
	'.mp3',
	...LOSSY_EXTENSIONS,
];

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

/**
 * Pick the wanted track's audio, preferring lossless formats. `others` are the
 * remaining tracks, without copies of the picked one in another format.
 */
export function selectArchiveAudioMember(
	members: string[],
	title = '',
): { member: string; matched: boolean; others: string[] } | null {
	const candidates = members
		.map((member) => {
			const parts = member.split(/[\\/]/);
			const base = parts.at(-1) ?? '';
			const extension = extname(base).toLowerCase();
			const stem = basename(base, extname(base)).toLowerCase();
			return {
				member,
				hidden: parts.includes('__MACOSX') || base.startsWith('._'),
				depth: parts.length,
				extension,
				stem,
				priority: AUDIO_EXTENSION_PRIORITY.indexOf(extension),
				// Without the track number, `01 Title` is part of `Artist - Title`.
				score: titleMatchScore(stem.replace(/^\d{1,3}[\s._-]+/, ''), title),
			};
		})
		.filter(({ hidden, priority }) => !hidden && priority >= 0);
	const best = Math.max(...candidates.map(({ score }) => score));
	// The better format decides between files that match, and between equally
	// good guesses when none does.
	const wanted = Math.min(best, 1);
	const [picked] = candidates
		.filter(({ score }) => score >= wanted)
		.sort(
			(a, b) =>
				a.priority - b.priority ||
				b.score - a.score ||
				a.depth - b.depth ||
				a.member.localeCompare(b.member),
		);
	if (!picked) return null;
	return {
		member: picked.member,
		matched: wanted === 1,
		others: candidates
			.filter(
				(other) =>
					other !== picked &&
					(other.stem !== picked.stem || other.extension === picked.extension),
			)
			.map(({ member }) => member),
	};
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
 * audio of the track called [title]. The archive is removed after that, unless
 * it holds other tracks and none of them clearly was the wanted one.
 */
export async function resolveDownloadedAudio(
	filename: string,
	title: string | undefined,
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

	const listing = await runForText(
		extractor.bin,
		listArgs(extractor, archivePath),
	);
	const lines = listing.split(/\r?\n/);
	const selected = selectArchiveAudioMember(
		extractor.kind === 'bsdtar' ? lines.map(decodeBsdtarName) : lines,
		title,
	);
	if (!selected) {
		throw new Error(
			'The downloaded ZIP does not contain a supported audio file',
		);
	}

	const { member, matched, others } = selected;
	const outputFilename = await reserveDownloadFilename(
		downloadsDir,
		sanitizeFilenamePart(basename(member.replace(/\\/g, '/'))),
	);
	await extractMember(
		extractor,
		archivePath,
		member,
		join(downloadsDir, outputFilename),
	);
	// JSON form: a decoded bsdtar name can hold terminal control characters.
	console.log(`Extracted ${JSON.stringify(member)} from ${archiveFilename}`);
	if (matched || others.length === 0) {
		await Bun.file(archivePath).delete();
	} else {
		console.warn(
			`It may be the wrong track. ${archiveFilename} stays in ${downloadsDir}, because it also contains ${others.map((other) => JSON.stringify(other)).join(', ')}`,
		);
	}
	return outputFilename;
}
