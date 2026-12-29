import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WEBUI = 'http://localhost:4321';
const SOUNDCLOUD = 'https://soundcloud.com';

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
			// Keeps the release check at startup off the network.
			HTTPS_PROXY: 'http://127.0.0.1:1',
		},
		stdout: 'ignore',
		stderr: 'pipe',
	});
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
