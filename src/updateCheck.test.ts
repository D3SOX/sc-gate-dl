import { describe, expect, test } from 'bun:test';
import { checkServerVersion } from './updateCheck';

const release = (tag: string) => async () =>
	Response.json({ tag_name: tag, html_url: `https://example.com/${tag}` });

describe('checkServerVersion', () => {
	test('is outdated only when a newer release is out', async () => {
		expect(await checkServerVersion('1.9.0', release('v1.10.0'))).toEqual({
			version: '1.9.0',
			latestVersion: '1.10.0',
			outdated: true,
			releaseUrl: 'https://example.com/v1.10.0',
		});
		expect(
			(await checkServerVersion('1.10.0', release('v1.10.0'))).outdated,
		).toBeFalse();
		// A checkout whose version is bumped before its release is published.
		expect(
			(await checkServerVersion('1.11.0', release('v1.10.0'))).outdated,
		).toBeFalse();
	});

	test('reports nothing without a release or a connection', async () => {
		const unknown = {
			version: '1.0.0',
			latestVersion: null,
			outdated: false,
			releaseUrl: null,
		};
		expect(
			await checkServerVersion(
				'1.0.0',
				async () => new Response('{}', { status: 404 }),
			),
		).toEqual(unknown);
		expect(
			await checkServerVersion('1.0.0', async () => {
				throw new Error('offline');
			}),
		).toEqual(unknown);
	});
});
