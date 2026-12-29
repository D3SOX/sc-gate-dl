import { describe, expect, test } from 'bun:test';
import {
	parsePlaylist,
	parseRange,
	pickTranscoding,
	TrackStreams,
	trackPlayback,
} from './trackStream';

const TRACK_URL = 'https://soundcloud.com/artist/track';
const NOW = 1_800_000_000_000;

function box(type: string, ...parts: Uint8Array[]): Uint8Array {
	const body = Buffer.concat(parts);
	const head = Buffer.alloc(8);
	head.writeUInt32BE(body.length + 8);
	head.write(type, 4, 'latin1');
	return Buffer.concat([head, body]);
}

/** An `mvhd` or `mdhd` that counts 1000 units per second. */
const timescale = Buffer.alloc(24);
timescale.writeUInt32BE(1000, 12);
/** The MP4 header, whose `mvex` SoundCloud sends without the length. */
const header = (...length: Uint8Array[]) =>
	Buffer.concat([
		box('ftyp', Buffer.from('iso5')),
		box(
			'moov',
			box('mvhd', timescale),
			box('trak', box('mdia', box('mdhd', timescale))),
			box('mvex', ...length, box('trex', Buffer.alloc(24))),
		),
	]);
const INIT = header();
/** What clients get instead: the length of both segments, 12.5 seconds. */
const mehd = Buffer.alloc(8);
mehd.writeUInt32BE(12_500, 4);
const HEAD = header(box('mehd', mehd));
const audio = (text: string) =>
	Buffer.concat([box('moof', Buffer.alloc(4)), box('mdat', Buffer.from(text))]);
const segment = (text: string) =>
	Buffer.concat([
		box('styp', Buffer.alloc(4)),
		box('sidx', Buffer.alloc(8)),
		audio(text),
	]);

const transcoding = (
	preset: string,
	{
		protocol = 'hls',
		mime = 'audio/mp4; codecs="mp4a.40.2"',
		snipped = false,
	} = {},
) => ({
	url: `https://api-v2.soundcloud.com/media/${preset}`,
	preset,
	snipped,
	format: { protocol, mime_type: mime },
});

/** SoundCloud with one track of two segments whose addresses can expire. */
function soundcloud(transcodings = [transcoding('aac_160k')]) {
	const files: Record<string, Uint8Array> = {
		'init.mp4': INIT,
		'0.m4s': segment('first'),
		'1.m4s': segment('second!'),
	};
	const state = {
		version: 1,
		requests: [] as string[],
		tokens: [] as string[],
	};
	const request = async (input: string, init: RequestInit) => {
		const url = new URL(input);
		const headers = new Headers(init.headers);
		state.requests.push(`${init.method ?? 'GET'} ${url.pathname}`);
		if (url.hostname === 'api-v2.soundcloud.com') {
			state.tokens.push(headers.get('Authorization') ?? 'none');
			return url.pathname === '/resolve'
				? Response.json({
						policy: 'ALLOW',
						track_authorization: 'granted',
						media: { transcodings },
					})
				: Response.json({
						url: `https://cdn.example/${state.version}/playlist.m3u8?expires=${NOW / 1000 + 3600}`,
					});
		}
		const [, version, name = ''] = url.pathname.split('/');
		if (Number(version) !== state.version) {
			return new Response(null, { status: 403 });
		}
		if (name === 'playlist.m3u8') {
			return new Response(
				`#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:10.0,\n0.m4s\n#EXTINF:2.5,\n1.m4s\n#EXT-X-ENDLIST\n`,
			);
		}
		const file = files[name] as Uint8Array;
		if (init.method === 'HEAD') {
			return new Response(null, {
				headers: { 'content-length': String(file.length) },
			});
		}
		const range = parseRange(headers.get('Range'), file.length);
		return range && range !== 'invalid'
			? new Response(file.slice(range.start, range.end + 1), { status: 206 })
			: new Response(file.slice());
	};
	const streams = new TrackStreams(
		async () => ({ clientId: 'client', token: 'own' }),
		request,
		() => NOW,
	);
	const get = (range?: string, method = 'GET') =>
		streams.respond(
			TRACK_URL,
			new Request('http://localhost/api/stream', {
				method,
				headers: range ? { Range: range } : {},
			}),
		);
	return { state, streams, get };
}

describe('TrackStreams', () => {
	test('joins the segments behind their length and an index of their sizes and lengths', async () => {
		const { state, get } = soundcloud();
		const response = await get();
		const bytes = Buffer.from(await response.arrayBuffer());
		expect(response.status).toBe(200);
		expect(response.headers.get('Content-Length')).toBe(String(bytes.length));

		const index = bytes.subarray(HEAD.length, HEAD.length + 64);
		expect(bytes.subarray(0, HEAD.length)).toEqual(HEAD);
		expect(index.toString('latin1', 4, 8)).toBe('sidx');
		expect(index.readUInt32BE(16)).toBe(1000);
		expect(index.readUInt16BE(38)).toBe(2);
		expect([40, 44, 52, 56].map((at) => index.readUInt32BE(at))).toEqual([
			audio('first').length,
			10_000,
			audio('second!').length,
			2_500,
		]);
		// The segments' own indexes are gone.
		expect(bytes.subarray(HEAD.length + 64)).toEqual(
			Buffer.concat([audio('first'), audio('second!')]),
		);
		expect(state.tokens).toEqual(['OAuth own', 'OAuth own']);
	});

	test('answers every range with exactly those bytes, opening the stream once', async () => {
		const { state, get } = soundcloud();
		const whole = Buffer.from(await (await get()).arrayBuffer());
		for (let start = 0; start < whole.length; start += 7) {
			const end = Math.min(start + 60, whole.length - 1);
			const response = await get(`bytes=${start}-${end}`);
			expect(response.status).toBe(206);
			expect(response.headers.get('Content-Range')).toBe(
				`bytes ${start}-${end}/${whole.length}`,
			);
			expect(Buffer.from(await response.arrayBuffer())).toEqual(
				whole.subarray(start, end + 1),
			);
		}
		expect((await get(`bytes=${whole.length}-`)).status).toBe(416);
		expect(state.requests.filter((line) => line.endsWith('/resolve'))).toEqual([
			'GET /resolve',
		]);
	});

	test('continues with new addresses once the old ones expired', async () => {
		const { state, get } = soundcloud();
		const whole = Buffer.from(await (await get()).arrayBuffer());
		state.version = 2;
		const response = await get(`bytes=${HEAD.length + 64}-`);
		expect(Buffer.from(await response.arrayBuffer())).toEqual(
			whole.subarray(HEAD.length + 64),
		);
	});

	test('opens an expired stream once for several ranges', async () => {
		const { state, get } = soundcloud();
		await get('bytes=0-1');
		state.version = 2;
		await Promise.all(
			[64, 65, 66].map(async (at) =>
				(await get(`bytes=${HEAD.length + at}-`)).arrayBuffer(),
			),
		);
		expect(
			state.requests.filter((line) => line.endsWith('/resolve')),
		).toHaveLength(2);
	});

	test('opens a stream anew once another account signed in', async () => {
		const { state, streams, get } = soundcloud();
		await get('bytes=0-1');
		streams.forget();
		await get('bytes=0-1');
		expect(
			state.requests.filter((line) => line.endsWith('/resolve')),
		).toHaveLength(2);
	});

	test('does not touch a copy-protected track', async () => {
		const { get } = soundcloud([
			transcoding('aac_160k', { protocol: 'ctr-encrypted-hls' }),
		]);
		await expect(get()).rejects.toMatchObject({ status: 409 });
	});
});

test('prefers whole tracks, then the higher bitrate', () => {
	const preview = transcoding('aac_256k', { snipped: true });
	const low = transcoding('aac_96k');
	const high = transcoding('aac_160k');
	const adaptive = transcoding('abr_sq', { mime: 'audio/mpegurl' });
	const track = (...transcodings: (typeof low)[]) => ({
		media: { transcodings },
	});
	expect(pickTranscoding(track(adaptive, preview, low, high))).toBe(high);
	expect(trackPlayback(track(low))).toBe('full');
	expect(trackPlayback(track(preview, adaptive))).toBe('preview');
	expect(trackPlayback(track(adaptive))).toBe('none');
	expect(trackPlayback({ policy: 'BLOCK', ...track(high) })).toBe('none');
});

test('rejects an encrypted playlist', () => {
	expect(() =>
		parsePlaylist(
			'#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXT-X-MAP:URI="i"\n#EXTINF:1,\na\n',
			'https://cdn.example/',
		),
	).toThrow();
});
