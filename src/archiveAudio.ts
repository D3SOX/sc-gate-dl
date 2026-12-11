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

async function runForText(bin: string, args: string[]): Promise<string> {
	const process = Bun.spawn([bin, ...args], {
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
		throw new Error(stderr.trim() || `unzip exited with code ${exitCode}`);
	}
	return stdout;
}

/** Write a member's bytes to `outputPath`, capped at the size limit. */
async function writeMemberStream(
	stream: ReadableStream<Uint8Array>,
	outputPath: string,
	finish: () => Promise<void>,
	abort: () => void,
): Promise<void> {
	const writer = Bun.file(outputPath).writer();
	let extractedBytes = 0;
	try {
		for await (const chunk of stream) {
			extractedBytes += chunk.byteLength;
			if (extractedBytes > MAX_EXTRACTED_AUDIO_BYTES) {
				abort();
				throw new Error(
					`Audio file in ZIP is too large (max ${MAX_EXTRACTED_AUDIO_BYTES} bytes)`,
				);
			}
			writer.write(chunk);
		}
		await writer.end();
		await finish();
		if (extractedBytes === 0) {
			throw new Error('Selected audio file in ZIP is empty');
		}
	} catch (error) {
		abort();
		try {
			await writer.end();
		} catch {
			// Ignore a second close after extraction failure.
		}
		await Bun.file(outputPath)
			.delete()
			.catch(() => {});
		throw error;
	}
}

async function extractMember(
	unzipBin: string,
	archivePath: string,
	member: string,
	outputPath: string,
): Promise<void> {
	// unzip treats member names as wildcard patterns, so escape `[`, `*` and `?`.
	const pattern = member.replace(/[[\]*?\\]/g, '\\$&');
	const process = Bun.spawn([unzipBin, '-p', archivePath, pattern], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const stderrPromise = new Response(process.stderr).text();
	try {
		await writeMemberStream(
			process.stdout,
			outputPath,
			async () => {
				const stderr = await stderrPromise;
				const exitCode = await process.exited;
				if (exitCode !== 0) {
					throw new Error(
						stderr.trim() || `unzip exited with code ${exitCode}`,
					);
				}
			},
			() => process.kill(),
		);
	} catch (error) {
		await Promise.allSettled([process.exited, stderrPromise]);
		throw error;
	}
}

/** A file in a ZIP's central directory. */
export interface ZipEntry {
	name: string;
	flags: number;
	method: number;
	compressedSize: number;
	localHeaderOffset: number;
}

const ZIP_STORED = 0;
const ZIP_DEFLATED = 8;

/**
 * List a ZIP's members without `unzip`, which Windows does not ship. Covers
 * the stored and deflated archives that gates hand out; ZIP64 and encrypted
 * archives still need `unzip`.
 */
export async function readZipEntries(archivePath: string): Promise<ZipEntry[]> {
	const file = Bun.file(archivePath);
	const size = file.size;
	// End of central directory record: 22 bytes plus a comment of up to 64 KiB.
	const tailLength = Math.min(size, 22 + 0xffff);
	const tail = new Uint8Array(
		await file.slice(size - tailLength, size).arrayBuffer(),
	);
	let eocd = -1;
	for (let i = tail.length - 22; i >= 0; i--) {
		if (
			tail[i] === 0x50 &&
			tail[i + 1] === 0x4b &&
			tail[i + 2] === 0x05 &&
			tail[i + 3] === 0x06
		) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) {
		throw new Error('The downloaded ZIP is damaged or incomplete');
	}
	const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
	const count = tailView.getUint16(eocd + 10, true);
	const directorySize = tailView.getUint32(eocd + 12, true);
	const directoryOffset = tailView.getUint32(eocd + 16, true);
	if (count === 0xffff || directoryOffset === 0xffffffff) {
		throw new Error(
			'The downloaded ZIP is a ZIP64 archive. Install unzip and put it in your PATH to extract it.',
		);
	}

	const directory = new Uint8Array(
		await file
			.slice(directoryOffset, directoryOffset + directorySize)
			.arrayBuffer(),
	);
	const view = new DataView(
		directory.buffer,
		directory.byteOffset,
		directory.byteLength,
	);
	const decoder = new TextDecoder();
	const entries: ZipEntry[] = [];
	let offset = 0;
	for (let index = 0; index < count; index++) {
		if (
			offset + 46 > directory.length ||
			view.getUint32(offset, true) !== 0x02014b50
		) {
			throw new Error('The downloaded ZIP has a damaged file list');
		}
		const nameLength = view.getUint16(offset + 28, true);
		const extraLength = view.getUint16(offset + 30, true);
		const commentLength = view.getUint16(offset + 32, true);
		entries.push({
			name: decoder.decode(
				directory.subarray(offset + 46, offset + 46 + nameLength),
			),
			flags: view.getUint16(offset + 8, true),
			method: view.getUint16(offset + 10, true),
			compressedSize: view.getUint32(offset + 20, true),
			localHeaderOffset: view.getUint32(offset + 42, true),
		});
		offset += 46 + nameLength + extraLength + commentLength;
	}
	return entries;
}

async function extractZipEntry(
	archivePath: string,
	entry: ZipEntry,
	outputPath: string,
): Promise<void> {
	if (entry.flags & 0x1) {
		throw new Error('The audio file in the ZIP is password-protected');
	}
	if (entry.method !== ZIP_STORED && entry.method !== ZIP_DEFLATED) {
		throw new Error(
			`The ZIP uses compression method ${entry.method}. Install unzip and put it in your PATH to extract it.`,
		);
	}
	const file = Bun.file(archivePath);
	const header = new DataView(
		await file
			.slice(entry.localHeaderOffset, entry.localHeaderOffset + 30)
			.arrayBuffer(),
	);
	if (header.byteLength < 30 || header.getUint32(0, true) !== 0x04034b50) {
		throw new Error('The downloaded ZIP has a damaged file header');
	}
	const dataStart =
		entry.localHeaderOffset +
		30 +
		header.getUint16(26, true) +
		header.getUint16(28, true);
	const compressed = file
		.slice(dataStart, dataStart + entry.compressedSize)
		.stream();
	const stream =
		entry.method === ZIP_DEFLATED
			? compressed.pipeThrough(new DecompressionStream('deflate-raw'))
			: compressed;
	await writeMemberStream(
		stream,
		outputPath,
		async () => {},
		() => {},
	);
}

/**
 * Return the original filename for normal downloads. For a ZIP, extract the
 * best audio member and remove the archive only after extraction succeeds.
 * Uses `unzip` when it is installed and a built-in reader otherwise.
 */
export async function resolveDownloadedAudio(
	filename: string,
	downloadsDir = './downloads',
	unzipBin: string | null = Bun.which('unzip'),
): Promise<string> {
	const archiveFilename = safeDownloadBasename(filename);
	if (!archiveFilename) throw new Error('Downloaded filename is unsafe');
	const archivePath = join(downloadsDir, archiveFilename);
	const signature = new Uint8Array(
		await Bun.file(archivePath).slice(0, 4).arrayBuffer(),
	);
	if (!hasZipSignature(signature)) return archiveFilename;

	const entries = unzipBin ? null : await readZipEntries(archivePath);
	const members = entries
		? entries.map((entry) => entry.name)
		: (await runForText(unzipBin as string, ['-Z1', archivePath])).split(
				/\r?\n/,
			);
	const member = selectArchiveAudioMember(members);
	if (!member) {
		throw new Error(
			'The downloaded ZIP does not contain a supported audio file',
		);
	}

	const outputFilename = await reserveDownloadFilename(
		downloadsDir,
		safeExtractedFilename(member),
	);
	const outputPath = join(downloadsDir, outputFilename);
	const entry = entries?.find((candidate) => candidate.name === member);
	if (entry) {
		await extractZipEntry(archivePath, entry, outputPath);
	} else {
		await extractMember(unzipBin as string, archivePath, member, outputPath);
	}
	await Bun.file(archivePath).delete();
	console.log(`Extracted ${member} from ${archiveFilename}`);
	return outputFilename;
}
