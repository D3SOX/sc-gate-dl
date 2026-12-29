import { describe, expect, test } from 'bun:test';
import { createServer } from 'node:net';
import { fetchFromTarget, resolveSafeConnectTarget } from './safeOutboundUrl';

describe('resolveSafeConnectTarget', () => {
	test.each([
		'http://127.0.0.1/x.mp3',
		'http://10.1.2.3/',
		'http://192.168.1.1/',
		'http://198.18.0.1/',
		'http://224.0.0.1/',
		'http://255.255.255.255/',
		'http://[::1]/',
		'http://[fd00::1]/',
		'http://[::ffff:127.0.0.1]:3000/x.mp3',
		'http://[::ffff:192.168.1.1]/',
		'http://[::127.0.0.1]/',
		'http://[64:ff9b::127.0.0.1]/',
		'http://[64:ff9b::10.0.0.1]/',
		'http://[64:ff9b:1::1]/x.mp3',
		'http://localhost/',
		'http://metadata.google.internal./',
	])('rejects %s', async (url) => {
		await expect(resolveSafeConnectTarget(url)).rejects.toThrow(
			/^Refusing to fetch/,
		);
	});

	test.each([
		'https://8.8.8.8/',
		'http://[::ffff:8.8.8.8]/',
		'http://[64:ff9b::8.8.8.8]/',
		'http://[2606:4700:4700::1111]/',
	])('allows %s', async (url) => {
		await expect(resolveSafeConnectTarget(url)).resolves.toMatchObject({
			url: new URL(url),
		});
	});
});

describe('fetchFromTarget', () => {
	async function answer(head: string) {
		const server = createServer((socket) => {
			socket.on('error', () => {});
			socket.once('data', () => socket.write(`${head}\r\n\r\nhello`));
		});
		await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
		const { port } = server.address() as { port: number };
		try {
			const { response } = await fetchFromTarget({
				url: new URL(`http://example.test:${port}/`),
				address: '127.0.0.1',
			});
			return `${response.status} ${await response.text()}`;
		} finally {
			server.close();
		}
	}

	test('reads a normal answer', async () => {
		expect(await answer('HTTP/1.1 200 OK\r\nContent-Length: 5')).toBe(
			'200 hello',
		);
	});

	test.each([
		'HTTP/1.1 999 Request denied\r\nContent-Length: 5',
		'HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade',
	])('rejects %p instead of throwing or hanging', async (head) => {
		await expect(answer(head)).rejects.toThrow();
	});
});
