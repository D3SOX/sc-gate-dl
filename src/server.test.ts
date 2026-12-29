import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WEBUI = 'http://localhost:4321';
const SOUNDCLOUD = 'https://soundcloud.com';

// Both wait for tags, with a name that is already taken.
const REVIEW_JOBS = [
	{
		id: '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
		destination: 'client',
		expected: 'Artist - Track [FREE DL] [11111111].wav',
	},
	{
		id: '22222222-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
		destination: 'library',
		expected: 'Artist - Song [FREE DL] (2).wav',
	},
] as const;

let dir: string;
let base: string;
let server: ReturnType<typeof startServer>;

function startServer(port: number) {
	return Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
		cwd: dir,
		env: {
			// Not the logins and settings of whoever runs the tests.
			...Object.fromEntries(
				Object.entries(process.env).filter(([key]) => !/^(SC|GATE)_/.test(key)),
			),
			SC_COMMENT: 'Great track!',
			SC_GATE_DL_PORT: String(port),
			SC_GATE_DL_LIBRARY_DIR: join(dir, 'library'),
			// Keeps the release check at startup off the network.
			HTTPS_PROXY: 'http://127.0.0.1:1',
		},
		stdout: 'ignore',
		stderr: 'pipe',
	});
}

function savedReviewJob({ id, destination }: (typeof REVIEW_JOBS)[number]) {
	return {
		id,
		destination,
		soundcloudUrl: 'https://soundcloud.com/artist/track',
		gateUrl: null,
		browserMode: 'headless',
		outputFormat: 'original',
		reviewTags: true,
		track: null,
		defaultMetadata: { title: 'Artist - Track [FREE DL]', artist: 'Artist' },
		progress: { stage: 'waiting_metadata', message: '', percent: 100 },
		downloadFilename: `${destination}.wav`,
		createdAt: new Date().toISOString(),
	};
}

async function call(path: string, origin = WEBUI, init: RequestInit = {}) {
	const response = await fetch(`${base}${path}`, {
		...init,
		headers: { Origin: origin },
	});
	return {
		status: response.status,
		cors: response.headers.get('Access-Control-Allow-Origin'),
		body: await response.text(),
	};
}

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'sc-gate-server-'));
	await mkdir(join(dir, 'data'));
	await writeFile(join(dir, 'data', 'download-history.json'), '{broken');
	await mkdir(join(dir, 'downloads'));
	await mkdir(join(dir, 'library'));
	for (const file of [
		'downloads/client.wav',
		'downloads/library.wav',
		'downloads/Artist - Track [FREE DL].wav',
		'library/Artist - Song [FREE DL].wav',
	]) {
		await writeFile(join(dir, file), 'audio');
	}
	await writeFile(
		join(dir, 'data', 'queue.json'),
		JSON.stringify({ stopped: true, jobs: REVIEW_JOBS.map(savedReviewJob) }),
	);
	const probe = Bun.serve({ port: 0, fetch: () => new Response() });
	const port = probe.port ?? 0;
	await probe.stop(true);
	base = `http://localhost:${port}`;
	server = startServer(port);
	while (!(await fetch(base).catch(() => null))) {
		if (server.exitCode !== null) {
			throw new Error(await new Response(server.stderr).text());
		}
		await Bun.sleep(50);
	}
}, 30_000);

afterAll(async () => {
	server?.kill('SIGKILL');
	await server?.exited;
	await rm(dir, { recursive: true, force: true });
});

test('answers an unknown job with 404 and a bad request with 400', async () => {
	expect(await call('/api/job/none')).toEqual({
		status: 404,
		cors: WEBUI,
		body: '{"error":"Job not found"}',
	});
	expect(
		await call('/api/job', WEBUI, { method: 'POST', body: '{}' }),
	).toMatchObject({ status: 400, cors: WEBUI });
});

test.each([
	['GET', '/api/settings'],
	['GET', '/api/history'],
	['DELETE', '/api/history'],
	['POST', '/api/soundcloud/cleanup'],
	['POST', '/api/job/none/soundcloud-cleanup'],
	['POST', '/api/job/none/metadata/preview'],
])('refuses %s %s from a page on soundcloud.com', async (method, path) => {
	expect((await call(path, SOUNDCLOUD, { method })).status).toBe(403);
});

test('answers what the userscript calls from soundcloud.com', async () => {
	expect(await call('/api/capabilities', SOUNDCLOUD)).toMatchObject({
		status: 200,
		cors: SOUNDCLOUD,
	});
	expect(
		(await call('/api/job/none/cancel', SOUNDCLOUD, { method: 'POST' })).status,
	).toBe(404);
});

test.each(REVIEW_JOBS)(
	'previews the tags and name of a $destination job',
	async ({ id, destination, expected }) => {
		const post = async (path: string, body: unknown) => {
			const answer = await call(`/api/job/${id}${path}`, WEBUI, {
				method: 'POST',
				body: JSON.stringify(body),
			});
			return { status: answer.status, body: JSON.parse(answer.body) };
		};
		const tags = {
			title: destination === 'client' ? 'Track [FREE DL]' : 'Song [FREE DL]',
			artist: 'Artist',
			album: '',
			nameAsArtistTitle: true,
		};
		const before = await call(`/api/job/${id}`);

		expect(await post('/metadata/preview', tags)).toEqual({
			status: 200,
			body: {
				// The emptied album stays empty and the missing genre missing.
				cleanedMetadata: {
					title: destination === 'client' ? 'Track' : 'Song',
					artist: 'Artist',
					album: '',
				},
				filename: expected,
			},
		});
		expect(
			await post('/metadata/preview', { ...tags, nameAsArtistTitle: false }),
		).toMatchObject({ body: { filename: `${destination}.wav` } });
		expect((await call(`/api/job/${id}`)).body).toBe(before.body);

		// Saving the same tags gives the file the predicted name.
		expect((await post('/metadata', tags)).status).toBe(200);
		let job = JSON.parse(before.body);
		while (!['ready', 'error'].includes(job.progress.stage)) {
			await Bun.sleep(20);
			job = JSON.parse((await call(`/api/job/${id}`)).body);
		}
		expect(job.libraryFilename ?? job.outputFilename).toBe(expected);
		expect(
			await readdir(
				join(dir, destination === 'library' ? 'library' : 'downloads'),
			),
		).toContain(expected);
		expect((await post('/metadata/preview', tags)).status).toBe(409);
	},
);

// Last, because it stops the server to read its whole log.
test('logs a thrown error and answers it with the CORS header', async () => {
	const answer = await call('/api/history');
	server.kill('SIGKILL');
	expect(answer).toMatchObject({ status: 500, cors: WEBUI });
	expect(answer.body).toContain('JSON Parse error');
	expect(await new Response(server.stderr).text()).toMatch(
		/GET \/api\/history[\s\S]*JSON Parse error/,
	);
});
