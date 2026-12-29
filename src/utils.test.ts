import { describe, expect, spyOn, test } from 'bun:test';
import {
	mkdir,
	mkdtempDisposable,
	readdir,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	artistTitleFilename,
	planAudioOutput,
	previewProcessedFilename,
	sanitizeFilenamePart,
} from './outputFormat';
import * as safeOutboundUrl from './safeOutboundUrl';
import {
	cookiesToNetscape,
	envFlag,
	extractAndResolveGateUrl,
	extractGateUrl,
	findBandcampHomepageInHtml,
	findGateInBuyModuleHtml,
	findKnownGateInHtml,
	isSoundcloudUrl,
	loadCookies,
	resolveGateProviderUrl,
	resolveGateUrlOrFollow,
	resolveSoundcloudUrl,
	resolveUnknownGateUrl,
	writeBrowserCookies,
	writePrivateFile,
	writeSoundcloudNetscapeCookies,
} from './utils';

const tempDir = () => mkdtempDisposable(join(tmpdir(), 'sc-gate-dl-test-'));

test('envFlag follows the default for anything it does not know', () => {
	for (const value of [undefined, '', 'yes']) {
		expect(envFlag(value)).toBe(false);
		expect(envFlag(value, true)).toBe(true);
	}
	expect([' TRUE ', '1'].map((value) => envFlag(value))).toEqual([true, true]);
	expect(['0', 'Off'].map((value) => envFlag(value, true))).toEqual([
		false,
		false,
	]);
});

test('writePrivateFile leaves the target and no temporary file when it fails', async () => {
	await using dir = await tempDir();
	// Nothing can replace a folder that has files in it, not even as root.
	await mkdir(join(dir.path, 'target', 'kept'), { recursive: true });
	await expect(
		writePrivateFile(join(dir.path, 'target'), 'x'),
	).rejects.toThrow();
	expect(await readdir(dir.path)).toEqual(['target']);
	expect(await readdir(join(dir.path, 'target'))).toEqual(['kept']);
});

describe('SoundCloud track URLs', () => {
	test('accepts share, mobile, and www hosts', () => {
		expect(isSoundcloudUrl('https://soundcloud.com/artist/track')).toBe(true);
		expect(isSoundcloudUrl(' https://on.soundcloud.com/AbC123 ')).toBe(true);
		expect(isSoundcloudUrl('https://m.soundcloud.com/artist/track')).toBe(true);
		expect(isSoundcloudUrl('https://www.soundcloud.com/artist/track')).toBe(
			true,
		);
		expect(isSoundcloudUrl('https://soundcloud.com.evil.test/a/b')).toBe(false);
		expect(isSoundcloudUrl('soundcloud.com/artist/track')).toBe(false);
	});

	test('expands on.soundcloud.com links without share tracking', async () => {
		const requested: string[] = [];
		const fetchImpl = (async (input: string | URL | Request) => {
			requested.push(String(input));
			return new Response(null, {
				status: 302,
				headers: {
					location:
						'https://soundcloud.com/artist/track?si=abc&utm_source=clipboard&utm_medium=text',
				},
			});
		}) as typeof fetch;
		expect(
			await resolveSoundcloudUrl('https://on.soundcloud.com/AbC123', fetchImpl),
		).toBe('https://soundcloud.com/artist/track');
		expect(requested).toEqual(['https://on.soundcloud.com/AbC123']);
	});

	test('keeps secret tokens and rewrites mobile hosts without fetching', async () => {
		const fetchImpl = (() => {
			throw new Error('unexpected fetch');
		}) as unknown as typeof fetch;
		expect(
			await resolveSoundcloudUrl(
				'https://m.soundcloud.com/artist/track/s-XyZ?si=abc',
				fetchImpl,
			),
		).toBe('https://soundcloud.com/artist/track/s-XyZ');
		expect(
			await resolveSoundcloudUrl(
				'https://soundcloud.com/artist/track?secret_token=s-XyZ',
				fetchImpl,
			),
		).toBe('https://soundcloud.com/artist/track?secret_token=s-XyZ');
		expect(
			await resolveSoundcloudUrl(
				'https://soundcloud.com/n/artist/track/s-XyZ',
				fetchImpl,
			),
		).toBe('https://soundcloud.com/artist/track/s-XyZ');
		// An artist or track may be called n.
		expect(
			await resolveSoundcloudUrl('https://soundcloud.com/n/track', fetchImpl),
		).toBe('https://soundcloud.com/n/track');
	});

	test('rejects share links that do not lead to SoundCloud', async () => {
		const fetchImpl = (async () =>
			new Response(null, {
				status: 302,
				headers: { location: 'https://example.com/' },
			})) as unknown as typeof fetch;
		await expect(
			resolveSoundcloudUrl('https://on.soundcloud.com/AbC123', fetchImpl),
		).rejects.toThrow('Could not resolve the SoundCloud link');
	});
});

describe('browser cookie persistence', () => {
	test('treats missing and blank cookie files as empty', async () => {
		await using dir = await tempDir();
		expect(await loadCookies(join(dir.path, 'missing.json'))).toEqual([]);
		const blankPath = join(dir.path, 'blank.json');
		await writeFile(blankPath, '  \n', 'utf8');
		expect(await loadCookies(blankPath)).toEqual([]);
	});

	test('exports browser cookies for subsequent browser and yt-dlp use', async () => {
		await using dir = await tempDir();
		const cookiePath = join(dir.path, 'cookies.json');
		await writeBrowserCookies(
			[
				{
					name: 'oauth_token',
					value: 'secret',
					domain: '.soundcloud.com',
					path: '/',
					expires: 1_900_000_000,
					size: 17,
					httpOnly: true,
					secure: true,
					session: false,
				},
			],
			cookiePath,
		);
		// Windows has no Unix permission bits.
		if (process.platform !== 'win32')
			expect((await Bun.file(cookiePath).stat()).mode & 0o777).toBe(0o600);
		expect(await loadCookies(cookiePath)).toEqual([
			{
				name: 'oauth_token',
				value: 'secret',
				domain: '.soundcloud.com',
				path: '/',
				expires: 1_900_000_000,
				httpOnly: true,
				secure: true,
			},
		]);
	});
});

describe('resolveGateProviderUrl', () => {
	test.each([
		[
			'grab it (https://artist.bandcamp.com/track/song).',
			'https://artist.bandcamp.com/track/song',
			'bandcamp',
		],
		[
			'[buy](https://x.bandcamp.com/album/y)',
			'https://x.bandcamp.com/album/y',
			'bandcamp',
		],
		[
			'listen: https://soundcloud.com/a/b!',
			'https://soundcloud.com/a/b',
			'soundcloud',
		],
		// The gate wins over a Bandcamp link in front of it.
		[
			'https://artist.bandcamp.com/track/song and https://www.mypresskit.info/gate/some-track',
			'https://www.mypresskit.info/gate/some-track',
			'mypresskit',
		],
		['https://hypeddit.com/foo', 'https://hypeddit.com/foo', 'hypeddit'],
		['http://hypeddit.com/abc', 'https://hypeddit.com/abc', 'hypeddit'],
		['https://www.hypeddit.com/abc', 'https://hypeddit.com/abc', 'hypeddit'],
		[
			'https://hypeddit.com/css/app.css https://hypeddit.com/artist/song',
			'https://hypeddit.com/artist/song',
			'hypeddit',
		],
		[
			'http://droploud.com/gate/1234',
			'https://droploud.com/gate/1234',
			'droploud',
		],
		[
			'https://www.droploud.com/track/1234',
			'https://droploud.com/track/1234',
			'droploud',
		],
		[
			'https://www.downloadgater.com/g/some-track',
			'https://www.downloadgater.com/g/some-track',
			'downloadgater',
		],
		[
			'FREE DL https://gaterush.me/1v7WRL!',
			'https://gaterush.me/1v7WRL',
			'gaterush',
		],
		[
			'FREE DOWNLOAD : http://www.stillhype.io/g/mum-dad-beauty-and-a-beat-dub-HoMren',
			'https://www.stillhype.io/g/mum-dad-beauty-and-a-beat-dub-HoMren',
			'stillhype',
		],
		[
			'FREE DOWNLOAD: https://pumpyoursound.com/f/pys/aguanile-remix/224680',
			'https://pumpyoursound.com/f/pys/aguanile-remix/224680',
			'pumpyoursound',
		],
		[
			'https://pumpyoursound.com/f/larrylars/aguanile-remix/224680',
			'https://pumpyoursound.com/f/larrylars/aguanile-remix/224680',
			'pumpyoursound',
		],
		[
			'http://www.mypresskit.info/gate/dj-felge-rihanna-umbrella-dj-felge-x-kluge-edit',
			'https://www.mypresskit.info/gate/dj-felge-rihanna-umbrella-dj-felge-x-kluge-edit',
			'mypresskit',
		],
		[
			'Free download: http://fangate.eu/tracks/user-2628-trance-edit.',
			'https://fangate.eu/tracks/user-2628-trance-edit',
			'fangate',
		],
		[
			'Free download: http://app.fangate.eu/tracks/user-2628-trance-edit.',
			'https://app.fangate.eu/tracks/user-2628-trance-edit',
			'fangate',
		],
		[
			'Free download: http://www.fangate.eu/tracks/user-2628-trance-edit.',
			'https://www.fangate.eu/tracks/user-2628-trance-edit',
			'fangate',
		],
		[
			'Free download: http://gate.backyardmix.club/g/we-rock-the-body.',
			'https://gate.backyardmix.club/g/we-rock-the-body',
			'backyardmix',
		],
		[
			'Free download: http://artistfy.io/gate/divasi-no-comment-frtas.',
			'https://artistfy.io/gate/divasi-no-comment-frtas',
			'artistfy',
		],
		[
			'https://www.artistfy.io/gate/a.b_c-1/',
			'https://www.artistfy.io/gate/a.b_c-1',
			'artistfy',
		],
		// Dropbox needs dl=1, whether the link has dl=0, no dl or no query.
		[
			'https://www.dropbox.com/scl/fi/abc/track.wav?rlkey=xyz&e=1&dl=0',
			'https://www.dropbox.com/scl/fi/abc/track.wav?rlkey=xyz&e=1&dl=1',
			'direct',
		],
		[
			'https://www.dropbox.com/s/abc123/track.wav?dl=0',
			'https://www.dropbox.com/s/abc123/track.wav?dl=1',
			'direct',
		],
		[
			'https://www.dropbox.com/scl/fi/abc/track.wav?rlkey=xyz',
			'https://www.dropbox.com/scl/fi/abc/track.wav?rlkey=xyz&dl=1',
			'direct',
		],
		[
			'http://www.dropbox.com/s/abc123/track.wav',
			'https://www.dropbox.com/s/abc123/track.wav?dl=1',
			'direct',
		],
		[
			'https://drive.google.com/file/d/abcdefghijklmnopqrstuvwx/view?usp=sharing',
			'https://drive.usercontent.google.com/download?id=abcdefghijklmnopqrstuvwx&export=download&confirm=t',
			'direct',
		],
		[
			'https://drive.google.com/file/d/abcdefghijklmnopqrstuvwx/view?usp=sharing&resourcekey=abc-123',
			'https://drive.usercontent.google.com/download?id=abcdefghijklmnopqrstuvwx&export=download&confirm=t&resourcekey=abc-123',
			'direct',
		],
		// Other file hosts keep their scheme.
		[
			'http://files.example.test/song.mp3',
			'http://files.example.test/song.mp3',
			'direct',
		],
		[
			'FREE DL: https://cdn.example.com/files/track.wav!',
			'https://cdn.example.com/files/track.wav',
			'direct',
		],
		// A complete URL keeps characters that end a link in text.
		[
			"https://www.dropbox.com/s/abc/Don't%20Stop.wav?dl=0",
			"https://www.dropbox.com/s/abc/Don't%20Stop.wav?dl=1",
			'direct',
		],
		[
			'https://cdn.test/song(remix).mp3',
			'https://cdn.test/song(remix).mp3',
			'direct',
		],
	] as const)('%s', (text, url, provider) => {
		expect(resolveGateProviderUrl(text)).toEqual({ url, provider });
	});

	test.each([
		'https://notfangate.eu/tracks/song',
		'https://fangate.eu.example.com/tracks/song',
		'https://fangate.example/tracks/song',
		'https://www.fangate.eu/',
		'https://gate.backyardmix.club/',
		'https://backyardmix.club/g/we-rock-the-body',
		'https://gate.backyardmix.club.example.com/g/we-rock-the-body',
		'https://artistfy.io/',
		'https://artistfy.io/divasi',
		'https://artistfy.io/gate/',
		'https://artistfy.io.example.com/gate/divasi-no-comment-frtas',
		'https://drive.google.com/drive/my-drive',
		'https://drive.google.com/file/d/short/view',
		'https://hypeddit.com/css/app.css',
	])('%s is no gate', (url) => {
		expect(resolveGateProviderUrl(url)).toBeNull();
	});
});

describe('extractGateUrl', () => {
	test('prefers PumpYourSound in description over Bandcamp purchase_url', () => {
		expect(
			extractGateUrl({
				purchase_url:
					'https://larrylars.bandcamp.com/track/aguanile-groove-hector-lavoe-larrylars-remix',
				description:
					'FREE DOWNLOAD: https://pumpyoursound.com/f/pys/aguanile-remix/224680\n\nBandcamp: larrylars.bandcamp.com/',
			} as Parameters<typeof extractGateUrl>[0]),
		).toEqual({
			url: 'https://pumpyoursound.com/f/pys/aguanile-remix/224680',
			provider: 'pumpyoursound',
			type: 'description',
		});
	});

	test('finds a Drive link listed after social links in the description', () => {
		expect(
			extractGateUrl({
				purchase_url: null,
				description:
					'Telegram: https://t.me/artist\nDownload: https://drive.google.com/file/d/12P4JEdeKZ97NjRDpN7DuTeuJp95KL4y9/view?usp=sharing',
			} as unknown as Parameters<typeof extractGateUrl>[0]),
		).toEqual({
			url: 'https://drive.usercontent.google.com/download?id=12P4JEdeKZ97NjRDpN7DuTeuJp95KL4y9&export=download&confirm=t',
			provider: 'direct',
			type: 'description',
		});
	});
});

describe('resolveUnknownGateUrl', () => {
	const respond = (answers: Record<string, () => Response>) =>
		spyOn(safeOutboundUrl, 'safeFetch').mockImplementation(async (url) => {
			const answer = answers[url];
			if (!answer) throw new Error(`unexpected request to ${url}`);
			return { url, response: answer() };
		});
	const page = (html: string) => () =>
		new Response(html, { headers: { 'content-type': 'text/html' } });
	const timeOut = () => {
		throw new DOMException('The operation timed out.', 'TimeoutError');
	};
	const noModule = async () => '';
	const trackWith = (description: string) =>
		({ purchase_url: null, description }) as unknown as Parameters<
			typeof extractAndResolveGateUrl
		>[0];

	test('keeps a redirect target complete', async () => {
		respond({
			'https://short.test/x': () =>
				new Response(null, {
					status: 302,
					headers: { location: "https://cdn.test/Don't%20Stop%20(Remix).wav" },
				}),
		});
		expect(await resolveUnknownGateUrl('https://short.test/x')).toEqual({
			url: "https://cdn.test/Don't%20Stop%20(Remix).wav",
			provider: 'direct',
		});
	});

	test('takes an audio answer as the file and leaves a live stream alone', async () => {
		const audio = (headers: Record<string, string>) => () =>
			new Response('x', {
				headers: { 'content-type': 'audio/mpeg', ...headers },
			});
		respond({
			'https://artist.test/dl/1': audio({ 'content-length': '1' }),
			'https://radio.test/live': audio({}),
		});
		expect(await resolveUnknownGateUrl('https://artist.test/dl/1')).toEqual({
			url: 'https://artist.test/dl/1',
			provider: 'direct',
		});
		expect(await resolveUnknownGateUrl('https://radio.test/live')).toBeNull();
	});

	test('a page without a gate is null, a link that cannot be opened throws', async () => {
		respond({
			'https://a.test/': page('<p>hi</p>'),
			'https://b.test/': timeOut,
		});
		expect(await resolveUnknownGateUrl('https://a.test/')).toBeNull();
		await expect(resolveUnknownGateUrl('https://b.test/')).rejects.toThrow(
			'Could not open b.test: The operation timed out.',
		);
	});

	test('a track with an unopened link is not reported as having no gate', async () => {
		respond({
			'https://slow.test/': timeOut,
			'https://gone.test/': () => {
				throw Object.assign(new Error('getaddrinfo ENOTFOUND gone.test'), {
					code: 'ENOTFOUND',
				});
			},
			'https://bio.test/': page('<a href="https://hypeddit.com/a/b">DL</a>'),
		});
		const resolve = (description: string) =>
			extractAndResolveGateUrl(trackWith(description), noModule);
		expect(await resolve('https://slow.test/ https://bio.test/')).toMatchObject(
			{
				url: 'https://hypeddit.com/a/b',
			},
		);
		await expect(resolve('https://slow.test/')).rejects.toThrow('slow.test');
		expect(await resolve('https://gone.test/')).toBeNull();
	});
});

test('resolveGateUrlOrFollow keeps the token of a private SoundCloud link', async () => {
	expect(
		await resolveGateUrlOrFollow(
			'https://m.soundcloud.com/a/b?secret_token=s-XyZ&si=1',
		),
	).toEqual({
		url: 'https://soundcloud.com/a/b?secret_token=s-XyZ',
		provider: 'soundcloud',
	});
});

// Excerpt of soundcloud.com/n/embeds/buy-module/module for a track whose
// purchase_url is null: SoundCloud wraps the target in gate.sc.
const BUY_MODULE_HTML =
	'<h2>Free download</h2><a href="https://gate.sc?url=https%3A%2F%2Fgaterush.me%2F1v7WRL&amp;token=5a4a81-1-1795610251694" target="_blank">Download</a>' +
	'<a href="https://gate.sc?url=https%3A%2F%2Finstagram.com%2Fx&amp;token=1">ig</a>';

describe('findGateInBuyModuleHtml', () => {
	test('reads the gate behind the gate.sc download link', () => {
		expect(findGateInBuyModuleHtml(BUY_MODULE_HTML)).toEqual({
			url: 'https://gaterush.me/1v7WRL',
			provider: 'gaterush',
		});
	});

	test('ignores social links, unknown pages and pages without a link', () => {
		expect(
			findGateInBuyModuleHtml(
				'<a href="https://gate.sc?url=https%3A%2F%2Finstagram.com%2Fx&amp;token=1">ig</a>' +
					'<a href="https://gate.sc?url=https%3A%2F%2Fexample.com%2Fpage&amp;token=2">site</a>',
			),
		).toBeNull();
		expect(findGateInBuyModuleHtml('<h2>nothing</h2>')).toBeNull();
	});
});

describe('extractAndResolveGateUrl buy module', () => {
	const track = {
		permalink_url: 'https://soundcloud.com/a/b',
		purchase_url: null,
		description: 'no link here',
	} as unknown as Parameters<typeof extractAndResolveGateUrl>[0];

	test('uses the buy module when purchase_url and description have no gate', async () => {
		const requested: string[] = [];
		const gate = await extractAndResolveGateUrl(track, async (url) => {
			requested.push(url);
			return BUY_MODULE_HTML;
		});
		expect(gate).toEqual({
			url: 'https://gaterush.me/1v7WRL',
			provider: 'gaterush',
			type: 'buy_module',
		});
		const url = new URL(requested[0] ?? '');
		expect(url.origin + url.pathname).toBe(
			'https://soundcloud.com/n/embeds/buy-module/module',
		);
		expect(url.searchParams.get('permalink_url')).toBe(
			'https://soundcloud.com/a/b',
		);
	});

	test('is not fetched when the track already links a gate or has a purchase_url', async () => {
		const fetchBuyModule = async () => {
			throw new Error('buy module must not be fetched');
		};
		expect(
			(
				await extractAndResolveGateUrl(
					{
						...track,
						description: 'https://gaterush.me/abc',
					} as typeof track,
					fetchBuyModule,
				)
			)?.type,
		).toBe('description');
		expect(
			await extractAndResolveGateUrl(
				{ ...track, purchase_url: 'mailto:artist' } as typeof track,
				fetchBuyModule,
			),
		).toBeNull();
	});

	test('a failing buy-module request leaves the result empty', async () => {
		const gate = await extractAndResolveGateUrl(track, async () => {
			throw new Error('network');
		});
		expect(gate).toBeNull();
	});
});

describe('findKnownGateInHtml', () => {
	test('keeps an HTML-encoded Drive resource key after a social link', () => {
		expect(
			findKnownGateInHtml(
				'<a href="https://instagram.com/artist">IG</a><a href="https://drive.google.com/file/d/abcdefghijklmnopqrstuvwx/view?usp=sharing&amp;resourcekey=abc-123">DL</a>',
				'https://linktr.ee/artist',
			),
		).toEqual({
			url: 'https://drive.usercontent.google.com/download?id=abcdefghijklmnopqrstuvwx&export=download&confirm=t&resourcekey=abc-123',
			provider: 'direct',
		});
	});

	test('follows a smart-link Bandcamp homepage to its newest album', () => {
		const smartLinkHtml = `
			<a href="https://underzoneco.bandcamp.com/">Bandcamp</a>
		`;
		const homepage = findBandcampHomepageInHtml(smartLinkHtml);
		expect(homepage).toBe('https://underzoneco.bandcamp.com/');

		const bandcampHtml = `
			<a href="/track/unrelated-featured-track">Featured track</a>
			<a href="/album/club-anthems-vol-4">Club Anthems Vol. 4</a>
		`;
		expect(findKnownGateInHtml(bandcampHtml, homepage as string)).toEqual({
			url: 'https://underzoneco.bandcamp.com/album/club-anthems-vol-4',
			provider: 'bandcamp',
		});
	});

	test('does not fall back to an unrelated Bandcamp track', () => {
		expect(
			findKnownGateInHtml(
				'<a href="/track/unrelated-featured-track">Featured track</a>',
				'https://underzoneco.bandcamp.com/',
			),
		).toBeNull();
	});

	test('keeps a Bandcamp track embedded in a smart-link page', () => {
		const html = `
			<script>{"serviceName":"bandcamp","url":"https:\\/\\/pressurerecs.bandcamp.com\\/track\\/tha-boom-extended-mix"}</script>
		`;
		expect(
			findKnownGateInHtml(html, 'https://material.bio.to/thaboom'),
		).toEqual({
			url: 'https://pressurerecs.bandcamp.com/track/tha-boom-extended-mix',
			provider: 'bandcamp',
		});
	});

	test('prefers a relative album over an earlier absolute featured track', () => {
		const html = `
			<a href="https://underzoneco.bandcamp.com/track/unrelated-featured-track">Featured</a>
			<a href="/album/club-anthems-vol-4">Album</a>
		`;
		expect(
			findKnownGateInHtml(html, 'https://underzoneco.bandcamp.com/'),
		).toEqual({
			url: 'https://underzoneco.bandcamp.com/album/club-anthems-vol-4',
			provider: 'bandcamp',
		});
	});

	test('scans links when a meta refresh is not a known gate', () => {
		const html = `
			<meta http-equiv="refresh" content="0;url=/news">
			<a href="/album/club-anthems-vol-4">Album</a>
		`;
		expect(
			findKnownGateInHtml(html, 'https://underzoneco.bandcamp.com/'),
		).toEqual({
			url: 'https://underzoneco.bandcamp.com/album/club-anthems-vol-4',
			provider: 'bandcamp',
		});
	});

	test('finds embedded Hypeddit destination in smart-link HTML', () => {
		const html = `
			<script>
			window.linkfire.destination = {"url":"https:\\/\\/hypeddit.com\\/dorey\\/strobedoreyedit","serviceType":"contentlink"};
			</script>
		`;
		expect(findKnownGateInHtml(html, 'https://smart.link/x')).toEqual({
			url: 'https://hypeddit.com/dorey/strobedoreyedit',
			provider: 'hypeddit',
		});
	});

	test('follows meta refresh to a known gate', () => {
		const html =
			'<meta http-equiv="refresh" content="0;url=https://hypeddit.com/artist/track">';
		expect(findKnownGateInHtml(html, 'https://smart.link/x')).toEqual({
			url: 'https://hypeddit.com/artist/track',
			provider: 'hypeddit',
		});
	});

	test('takes a file only when the page links to it', () => {
		const find = (html: string) =>
			findKnownGateInHtml(html, 'https://smart.link/x');
		expect(find('<audio src="https://cdn.test/preview.mp3">')).toBeNull();
		expect(find(`<a href="https://cdn.test/Don't.mp3">DL</a>`)?.url).toBe(
			"https://cdn.test/Don't.mp3",
		);
		expect(find('<a href = "https://cdn.test/a.mp3">DL</a>')?.url).toBe(
			'https://cdn.test/a.mp3',
		);
		expect(find('<a class=dl href=https://cdn.test/a.mp3>DL</a>')?.url).toBe(
			'https://cdn.test/a.mp3',
		);
	});

	test.each([
		'https://hypeddit.com/',
		'http-equiv="refresh" ',
		'content="url=',
		'<meta content="x url=a ',
		' href="',
	])('scans a page that repeats %j without blocking', (text) => {
		const started = performance.now();
		findKnownGateInHtml(`${text.repeat(20_000)}a.js`, 'https://smart.link/x');
		// Takes minutes when the time grows with the square of the length.
		expect(performance.now() - started).toBeLessThan(2_000);
	});

	test('prefers Hypeddit when Bandcamp is also present', () => {
		const html = 'https://hypeddit.com/a/b and https://x.bandcamp.com/track/y';
		expect(findKnownGateInHtml(html, 'https://smart.link/x')).toEqual({
			url: 'https://hypeddit.com/a/b',
			provider: 'hypeddit',
		});
	});
});

describe('writeSoundcloudNetscapeCookies', () => {
	test('returns null for malformed JSON', async () => {
		await using dir = await tempDir();
		const jsonPath = join(dir.path, 'cookies.json');
		await writeFile(jsonPath, 'not valid json{{{', 'utf8');
		expect(await writeSoundcloudNetscapeCookies(jsonPath)).toBeNull();
	});

	test('replaces a stale oauth_token with the given token', async () => {
		await using dir = await tempDir();
		const jsonPath = join(dir.path, 'cookies.json');
		const outPath = join(dir.path, 'cookies.txt');
		await writeFile(
			jsonPath,
			JSON.stringify([
				{ name: 'oauth_token', value: 'stale', domain: 'soundcloud.com' },
				{ name: 'datadome', value: 'dd', domain: '.soundcloud.com' },
			]),
			'utf8',
		);
		await writeSoundcloudNetscapeCookies(jsonPath, outPath, 'fresh');
		const text = await readFile(outPath, 'utf8');
		expect(text).toContain('\toauth_token\tfresh');
		expect(text).toContain('\tdatadome\tdd');
		expect(text).not.toContain('stale');

		await rm(jsonPath);
		await writeSoundcloudNetscapeCookies(jsonPath, outPath, 'only');
		expect(await readFile(outPath, 'utf8')).toContain(
			'.soundcloud.com\tTRUE\t/\tTRUE\t0\toauth_token\tonly',
		);
	});
});

describe('cookiesToNetscape', () => {
	test('emits Netscape rows with subdomain flag from leading dot', () => {
		const text = cookiesToNetscape([
			{
				name: 'oauth_token',
				value: 'tok',
				domain: 'soundcloud.com',
				path: '/',
				secure: true,
				expirationDate: 1700000000.5,
			},
			{
				name: 'datadome',
				value: 'dd',
				domain: '.soundcloud.com',
				path: '/',
				secure: false,
			},
		]);
		expect(text).not.toBeNull();
		expect(text?.startsWith('# Netscape HTTP Cookie File\n')).toBe(true);
		expect(text).toContain(
			'soundcloud.com\tFALSE\t/\tTRUE\t1700000000\toauth_token\ttok',
		);
		expect(text).toContain('.soundcloud.com\tTRUE\t/\tFALSE\t0\tdatadome\tdd');
	});

	test('returns null for null entries and empty objects', () => {
		expect(cookiesToNetscape([null, {}])).toBeNull();
		expect(
			cookiesToNetscape([
				null,
				{},
				{ name: 'oauth_token', value: 'tok', domain: 'soundcloud.com' },
			]),
		).toContain('oauth_token\ttok');
	});
});

describe('sanitizeFilenamePart', () => {
	test('strips unsafe filename characters and collapses whitespace', () => {
		expect(sanitizeFilenamePart('  a/b:c*d?e  ')).toBe('abcde');
		expect(sanitizeFilenamePart('foo   bar')).toBe('foo bar');
		expect(sanitizeFilenamePart('tab\there\u0007')).toBe('tab here');
	});
});

describe('artistTitleFilename', () => {
	test('builds Artist - Title', () => {
		expect(artistTitleFilename('Wax Thief', 'When I grow up', '.mp3')).toBe(
			'Wax Thief - When I grow up.mp3',
		);
	});

	test('falls back for empty artist/title', () => {
		expect(artistTitleFilename('  ', '', '.wav')).toBe(
			'Unknown Artist - Unknown Title.wav',
		);
	});

	test('falls back when artist/title are only invalid filename characters', () => {
		expect(artistTitleFilename('<>:"/\\|?*', '<>:"/\\|?*', '.mp3')).toBe(
			'Unknown Artist - Unknown Title.mp3',
		);
	});
});

describe('previewProcessedFilename', () => {
	test('prefers artist-title naming when requested', () => {
		expect(
			previewProcessedFilename('track.wav', {
				nameAsArtistTitle: true,
				artist: 'Artist',
				title: 'Title',
			}),
		).toBe('Artist - Title.mp3');
	});

	test('converts lossless and non-AAC lossy files to mp3 when not renaming', () => {
		expect(
			previewProcessedFilename('song.flac', { nameAsArtistTitle: false }),
		).toBe('song.mp3');
		expect(
			previewProcessedFilename('song.aiff', { nameAsArtistTitle: false }),
		).toBe('song.mp3');
		expect(
			previewProcessedFilename('song.ogg', { nameAsArtistTitle: false }),
		).toBe('song.mp3');
		expect(
			previewProcessedFilename('song.m4a', {
				nameAsArtistTitle: false,
				sourceIsLossless: true,
			}),
		).toBe('song.mp3');
	});

	test('converts a non-AAC codec in an .m4a', () => {
		expect(planAudioOutput('song.m4a', false, 'mp3-320', 'opus')).toBe('mp3');
		expect(planAudioOutput('song.m4a', false, 'mp3-320', 'aac')).toBe('retag');
		expect(planAudioOutput('song.m4a', false, 'mp3-320', null)).toBe('retag');
	});

	test('keeps AAC as m4a for mp3 output', () => {
		expect(
			previewProcessedFilename('song.m4a', {
				nameAsArtistTitle: false,
				sourceIsLossless: false,
			}),
		).toBe('song.m4a');
		expect(
			previewProcessedFilename('song.aac', { nameAsArtistTitle: false }),
		).toBe('song.m4a');
	});

	test('previews m4a for M4A/AAC output and keeps lossy mp3', () => {
		expect(
			previewProcessedFilename('song.wav', {
				nameAsArtistTitle: false,
				outputFormat: 'm4a-aac',
			}),
		).toBe('song.m4a');
		expect(
			previewProcessedFilename('song.mp3', {
				nameAsArtistTitle: false,
				outputFormat: 'm4a-aac',
			}),
		).toBe('song.mp3');
	});

	test('keeps mp3 filenames unchanged when not renaming', () => {
		expect(
			previewProcessedFilename('song.mp3', { nameAsArtistTitle: false }),
		).toBe('song.mp3');
	});

	test('always previews a flac extension for flac output', () => {
		expect(
			previewProcessedFilename('song.mp3', {
				nameAsArtistTitle: false,
				outputFormat: 'flac',
			}),
		).toBe('song.flac');
		expect(
			previewProcessedFilename('song.m4a', {
				nameAsArtistTitle: true,
				artist: 'Artist',
				title: 'Title',
				outputFormat: 'flac',
			}),
		).toBe('Artist - Title.flac');
	});
});
