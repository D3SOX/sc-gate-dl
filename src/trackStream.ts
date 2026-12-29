import type { TrackPlayback } from './types';

/**
 * SoundCloud only streams audio as HLS: an MP4 header and a file for every ten
 * seconds. Joined, they are one MP4 file. With an index in front that names
 * the segments' sizes and lengths, players can seek in it over plain HTTP, so
 * clients need no HLS support and never contact SoundCloud themselves.
 */

type Request = (input: string, init: RequestInit) => Promise<Response>;

const SOUNDCLOUD_HEADERS = {
	Origin: 'https://soundcloud.com',
	Referer: 'https://soundcloud.com/',
};
const KEPT_STREAMS = 20;
const SIZE_REQUESTS = 24;
/** Ask for new addresses a minute early, since a segment takes a moment. */
const EXPIRY_MARGIN_MS = 60_000;

interface Transcoding {
	url: string;
	preset: string;
	snipped?: boolean;
	format: { protocol: string; mime_type: string };
}

interface StreamableTrack {
	policy?: string | null;
	track_authorization?: string | null;
	media?: { transcodings?: Transcoding[] };
}

/** `aac_160k` → 160; presets without a bitrate sort last. */
const bitrate = (transcoding: Transcoding) =>
	Number(/_(\d+)k$/.exec(transcoding.preset)?.[1] ?? 0);

/**
 * The best AAC stream, whole tracks before previews. Copy-protected streams
 * (`ctr-encrypted-hls`, `cbc-encrypted-hls`) are left out.
 */
export function pickTranscoding(track: StreamableTrack): Transcoding | null {
	if (track.policy === 'BLOCK') return null;
	return (
		(track.media?.transcodings ?? [])
			.filter(
				({ format }) =>
					format.protocol === 'hls' && format.mime_type.startsWith('audio/mp4'),
			)
			.sort(
				(a, b) =>
					Number(a.snipped ?? false) - Number(b.snipped ?? false) ||
					bitrate(b) - bitrate(a),
			)[0] ?? null
	);
}

export function trackPlayback(track: StreamableTrack): TrackPlayback {
	const transcoding = pickTranscoding(track);
	if (!transcoding) return 'none';
	return transcoding.snipped ? 'preview' : 'full';
}

export interface HlsPlaylist {
	init: string;
	segments: { url: string; seconds: number }[];
}

export function parsePlaylist(text: string, baseUrl: string): HlsPlaylist {
	const init = /^#EXT-X-MAP:.*\bURI="([^"]+)"/m.exec(text)?.[1];
	if (!init || /^#EXT-X-KEY:(?!METHOD=NONE)/m.test(text)) {
		throw new Error('SoundCloud sent a stream sc-gate-dl cannot read');
	}
	const segments: HlsPlaylist['segments'] = [];
	let seconds = 0;
	for (const line of text.split(/\r?\n/)) {
		const length = /^#EXTINF:([\d.]+)/.exec(line)?.[1];
		if (length) seconds = Number(length);
		else if (line && !line.startsWith('#')) {
			segments.push({ url: new URL(line, baseUrl).href, seconds });
		}
	}
	if (segments.length === 0) throw new Error('SoundCloud sent an empty stream');
	return { init: new URL(init, baseUrl).href, segments };
}

/** The start and end of an MP4 box, found by its path, such as `moov/trak`. */
function findBox(
	bytes: Uint8Array,
	path: string[],
	start = 0,
	end = bytes.length,
): { start: number; end: number } | null {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const [name, ...rest] = path;
	for (let at = start; at + 8 <= end; ) {
		const size = view.getUint32(at);
		if (size < 8) return null;
		const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
		if (type === name) {
			return rest.length
				? findBox(bytes, rest, at + 8, Math.min(at + size, end))
				: { start: at, end: at + size };
		}
		at += size;
	}
	return null;
}

/** The time units per second the box at [path], an `mvhd` or `mdhd`, counts in. */
function timescale(init: Uint8Array, path: string[]): number {
	const box = findBox(init, path);
	if (!box) throw new Error('SoundCloud sent a stream without a time scale');
	const view = new DataView(init.buffer, init.byteOffset, init.byteLength);
	// Version 1 has two 8-byte dates in front instead of two 4-byte ones.
	return view.getUint32(box.start + (view.getUint8(box.start + 8) ? 28 : 20));
}

/**
 * Names the whole length in the MP4 header (`mehd`), which SoundCloud leaves
 * out. Firefox does not take it from the index: it would only know the length
 * of what it downloaded so far, and could not seek past that.
 */
function withLength(init: Uint8Array, seconds: number): Uint8Array {
	const moov = findBox(init, ['moov']);
	const mvex = findBox(init, ['moov', 'mvex']);
	if (!moov || !mvex || findBox(init, ['moov', 'mvex', 'mehd'])) return init;
	const mehd = Buffer.alloc(16);
	mehd.writeUInt32BE(mehd.length);
	mehd.write('mehd', 4, 'latin1');
	mehd.writeUInt32BE(
		Math.round(seconds * timescale(init, ['moov', 'mvhd'])),
		12,
	);
	const at = mvex.start + 8;
	const bytes = Buffer.concat([init.subarray(0, at), mehd, init.subarray(at)]);
	for (const { start, end } of [moov, mvex]) {
		bytes.writeUInt32BE(end - start + mehd.length, start);
	}
	return bytes;
}

/**
 * A segment index (`sidx`) for the segments that follow it. [starts] holds
 * the segments' start times and the end of the last one, in seconds.
 */
function segmentIndex(
	timescale: number,
	sizes: number[],
	starts: number[],
): Uint8Array {
	const bytes = new Uint8Array(40 + sizes.length * 12);
	const view = new DataView(bytes.buffer);
	view.setUint32(0, bytes.length);
	bytes.set([0x73, 0x69, 0x64, 0x78], 4); // sidx
	view.setUint8(8, 1); // Version 1; its times and the offset after them are 0.
	view.setUint32(12, 1); // Track ID
	view.setUint32(16, timescale);
	view.setUint16(38, sizes.length);
	sizes.forEach((size, index) => {
		const at = 40 + index * 12;
		const time = (seconds = 0) => Math.round(seconds * timescale);
		view.setUint32(at, size);
		view.setUint32(at + 4, time(starts[index + 1]) - time(starts[index]));
		view.setUint32(at + 8, 0x80000000); // Starts with a sync sample.
	});
	return bytes;
}

/** A null start asks for the last [end] bytes. */
export function parseRange(
	header: string | null,
	total: number,
): { start: number; end: number } | 'invalid' | null {
	const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
	if (!match || (!match[1] && !match[2])) return null;
	const [, first, last] = match;
	const start = first ? Number(first) : Math.max(0, total - Number(last));
	const end = first && last ? Math.min(Number(last), total - 1) : total - 1;
	return start >= total || end < start ? 'invalid' : { start, end };
}

interface OpenStream {
	/** The MP4 header and the index in front of the segments. */
	head: Uint8Array;
	segments: { url: string; start: number; size: number }[];
	/** Bytes at the start of each segment file that are left out. */
	skip: number;
	total: number;
	expiresAt: number;
}

/** What requests are made with; [token] is null without an own account. */
export interface StreamCredentials {
	clientId: string;
	token: string | null;
}

export class TrackStreamError extends Error {
	constructor(
		message: string,
		readonly status = 502,
	) {
		super(message);
		this.name = 'TrackStreamError';
	}
}

export class TrackStreams {
	private readonly streams = new Map<string, Promise<OpenStream>>();

	constructor(
		private readonly credentials: () => Promise<StreamCredentials>,
		private readonly request: Request = fetch,
		private readonly now: () => number = Date.now,
	) {}

	/** Opens every stream anew, such as after another account signed in or out. */
	forget(): void {
		this.streams.clear();
	}

	/** Answers a GET or HEAD for the track at [trackUrl], also for a range. */
	async respond(
		trackUrl: string,
		{
			method,
			headers,
			signal,
		}: Pick<globalThis.Request, 'method' | 'headers' | 'signal'>,
	): Promise<Response> {
		const stream = await this.open(trackUrl);
		const range = parseRange(headers.get('Range'), stream.total);
		const common = { 'Accept-Ranges': 'bytes', 'Content-Type': 'audio/mp4' };
		if (range === 'invalid') {
			return new Response(null, {
				status: 416,
				headers: { ...common, 'Content-Range': `bytes */${stream.total}` },
			});
		}
		const { start, end } = range ?? { start: 0, end: stream.total - 1 };
		return new Response(
			method === 'HEAD'
				? null
				: this.body(trackUrl, stream, start, end, signal),
			{
				status: range ? 206 : 200,
				headers: {
					...common,
					'Content-Length': String(end - start + 1),
					...(range && {
						'Content-Range': `bytes ${start}-${end}/${stream.total}`,
					}),
				},
			},
		);
	}

	private body(
		trackUrl: string,
		stream: OpenStream,
		start: number,
		end: number,
		signal: AbortSignal,
	): ReadableStream<Uint8Array> {
		const stopped = new AbortController();
		const chunks = this.read(
			trackUrl,
			stream,
			start,
			end,
			AbortSignal.any([signal, stopped.signal]),
		);
		return new ReadableStream<Uint8Array>({
			async pull(controller) {
				try {
					const { done, value } = await chunks.next();
					if (done) controller.close();
					else controller.enqueue(value);
				} catch (error) {
					controller.error(error);
				}
			},
			// The player seeks elsewhere or stops.
			cancel() {
				stopped.abort();
			},
		});
	}

	private async *read(
		trackUrl: string,
		opened: OpenStream,
		start: number,
		end: number,
		signal: AbortSignal,
	): AsyncGenerator<Uint8Array<ArrayBuffer>> {
		let stream = opened;
		if (start < stream.head.length) {
			yield stream.head.slice(start, end + 1);
		}
		for (let index = 0; index < stream.segments.length; index++) {
			const { start: at, size } = stream.segments[
				index
			] as (typeof stream.segments)[number];
			if (at + size <= start || at > end) continue;
			const from = stream.skip + Math.max(0, start - at);
			const to = stream.skip + Math.min(size - 1, end - at);
			const get = () =>
				this.request(stream.segments[index]?.url ?? '', {
					headers: { Range: `bytes=${from}-${to}` },
					signal,
				});
			let response = await get();
			if ([401, 403, 404, 410].includes(response.status)) {
				// The addresses expire while a player stays paused.
				await response.body?.cancel();
				stream = await this.open(trackUrl, stream);
				// The head holds the size of every segment.
				if (
					stream.skip !== opened.skip ||
					!Buffer.from(stream.head).equals(opened.head)
				) {
					throw new Error('SoundCloud replaced the stream');
				}
				response = await get();
			}
			if (response.status !== 206 || !response.body) {
				throw new Error(`Segment request failed: HTTP ${response.status}`);
			}
			for await (const chunk of response.body) yield chunk;
		}
	}

	/** Opened streams are kept, since players ask for many ranges of one. */
	private async open(
		trackUrl: string,
		expired?: OpenStream,
	): Promise<OpenStream> {
		const kept = this.streams.get(trackUrl);
		const stream = await kept?.catch(() => null);
		// Another request may have replaced it meanwhile.
		const current = this.streams.get(trackUrl);
		if (current && current !== kept) return current;
		if (
			stream &&
			stream !== expired &&
			stream.expiresAt - EXPIRY_MARGIN_MS > this.now()
		) {
			return stream;
		}
		const opening = this.load(trackUrl);
		this.streams.delete(trackUrl);
		this.streams.set(trackUrl, opening);
		const [oldest] = this.streams.keys();
		if (this.streams.size > KEPT_STREAMS && oldest) this.streams.delete(oldest);
		opening.catch(() => {
			if (this.streams.get(trackUrl) === opening) this.streams.delete(trackUrl);
		});
		return opening;
	}

	private async load(trackUrl: string): Promise<OpenStream> {
		const credentials = await this.credentials();
		const track = await this.api<StreamableTrack>(
			'https://api-v2.soundcloud.com/resolve',
			{ url: trackUrl },
			credentials,
		);
		const transcoding = pickTranscoding(track);
		if (!transcoding) {
			throw new TrackStreamError(
				track.policy === 'BLOCK'
					? "SoundCloud blocks this track in the server's country"
					: 'SoundCloud only offers this track with copy protection',
				409,
			);
		}
		const { url } = await this.api<{ url: string }>(
			transcoding.url,
			{ track_authorization: track.track_authorization ?? '' },
			credentials,
		);
		const signal = AbortSignal.timeout(30_000);
		const file = async (address: string, headers?: Record<string, string>) => {
			const response = await this.request(address, { headers, signal });
			if (!response.ok) {
				throw new TrackStreamError(
					`Loading the stream failed: HTTP ${response.status}`,
				);
			}
			return response;
		};
		const playlist = parsePlaylist(await (await file(url)).text(), url);
		const [init, first, sizes] = await Promise.all([
			file(playlist.init).then((response) => response.bytes()),
			file(playlist.segments[0]?.url ?? '', { Range: 'bytes=0-1023' }).then(
				(response) => response.bytes(),
			),
			this.sizes(playlist, signal),
		]);
		// Each segment starts with an index of its own. Players would take it for
		// the whole file's, so only the audio after it is served.
		const skip = findBox(first, ['moof'])?.start;
		if (skip === undefined) {
			throw new TrackStreamError('SoundCloud sent segments without audio');
		}
		const starts = [0];
		for (const { seconds } of playlist.segments) {
			starts.push((starts.at(-1) ?? 0) + seconds);
		}
		const index = segmentIndex(
			timescale(init, ['moov', 'trak', 'mdia', 'mdhd']),
			sizes.map((size) => size - skip),
			starts,
		);
		const head = Buffer.concat([withLength(init, starts.at(-1) ?? 0), index]);
		let total = head.length;
		const segments = playlist.segments.map((segment, at) => {
			const size = (sizes[at] ?? 0) - skip;
			const start = total;
			total += size;
			return { url: segment.url, start, size };
		});
		const expires = Number(new URL(url).searchParams.get('expires')) * 1000;
		return {
			head,
			segments,
			skip,
			total,
			expiresAt: expires || this.now() + 10 * 60_000,
		};
	}

	/** The segments' file sizes, which the playlist does not name. */
	private async sizes(
		{ segments }: HlsPlaylist,
		signal: AbortSignal,
	): Promise<number[]> {
		const sizes = new Array<number>(segments.length);
		let next = 0;
		await Promise.all(
			Array.from({ length: SIZE_REQUESTS }, async () => {
				for (let at = next++; at < segments.length; at = next++) {
					const response = await this.request(segments[at]?.url ?? '', {
						method: 'HEAD',
						headers: { 'Accept-Encoding': 'identity' },
						signal,
					});
					const size = Number(response.headers.get('content-length'));
					if (!response.ok || !size) {
						throw new TrackStreamError(
							`Loading the stream failed: HTTP ${response.status}`,
						);
					}
					sizes[at] = size;
				}
			}),
		);
		return sizes;
	}

	private async api<T>(
		address: string,
		params: Record<string, string>,
		{ clientId, token }: StreamCredentials,
	): Promise<T> {
		const url = new URL(address);
		for (const [key, value] of Object.entries({
			...params,
			client_id: clientId,
		})) {
			url.searchParams.set(key, value);
		}
		const response = await this.request(url.href, {
			headers: {
				...SOUNDCLOUD_HEADERS,
				...(token && { Authorization: `OAuth ${token}` }),
			},
			signal: AbortSignal.timeout(15_000),
		});
		if (!response.ok) {
			throw response.status === 404
				? new TrackStreamError('SoundCloud no longer has this track', 404)
				: new TrackStreamError(
						`SoundCloud answered with HTTP ${response.status}`,
					);
		}
		return (await response.json()) as T;
	}
}
