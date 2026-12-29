import { expect, test } from 'bun:test';
import { fakeHypeddit } from './testHypeddit';
import type { GateConfig } from './types';

const gateUrl = 'https://hypeddit.com/transition/trsn005onlywithyoucomeon';

function manualStep({
	gate = 'bc',
	skipVisible = null,
	completes = true,
	browserMode = 'headed',
}: {
	gate?: string;
	/** Null without a skip button. */
	skipVisible?: boolean | null;
	completes?: boolean;
	browserMode?: GateConfig['browserMode'];
}) {
	const clicks: string[] = [];
	const attention: boolean[] = [];
	const downloader = fakeHypeddit(
		{
			evaluate: async () => [gate, 'dw'],
			$: async (selector: string) =>
				selector !== `#skipper_${gate}` || skipVisible === null
					? null
					: {
							isVisible: async () => skipVisible,
							evaluate: async () => {
								clicks.push(selector);
							},
						},
			waitForFunction: async (_done: unknown, options: unknown) => {
				expect(attention).toEqual([true]);
				expect(options).toMatchObject({ timeout: 120_000 });
				if (!completes) throw new Error('Waiting failed');
			},
		},
		browserMode,
	);
	Object.assign(downloader, {
		handleDownloadSlide: async () => {
			Object.assign(downloader, { downloadFilename: 'Come On.mp3' });
		},
	});
	downloader.setProgressCallback((_stage, _message, _percent, extra) => {
		if (extra?.currentGate === gate && extra.requiresAttention !== undefined)
			attention.push(extra.requiresAttention);
	});
	return { downloader, clicks, attention };
}

test('Bandcamp uses the offered visible skip and downloads the gate recording', async () => {
	const { downloader, clicks, attention } = manualStep({ skipVisible: true });
	expect(await downloader.downloadAudio(gateUrl)).toBe('Come On.mp3');
	expect(clicks).toEqual(['#skipper_bc']);
	expect(attention).toEqual([]);
});

for (const [name, step] of [
	['Bandcamp with a hidden skip', { skipVisible: false }],
	['Bandcamp without a skip', {}],
	['Instagram without account links', { gate: 'ig' }],
] as const) {
	test(`${name} waits for a person in a visible browser`, async () => {
		const { downloader, clicks, attention } = manualStep(step);
		expect(await downloader.downloadAudio(gateUrl)).toBe('Come On.mp3');
		expect(attention).toEqual([true, false]);
		expect(clicks).toEqual([]);
	});
}

test('an unfinished mandatory Bandcamp step fails with an actionable message', async () => {
	const { downloader } = manualStep({ completes: false });
	await expect(downloader.downloadAudio(gateUrl)).rejects.toThrow(
		'Complete the Bandcamp step in the remote browser',
	);
});

test('a step for a person fails at once when nobody can see the browser', async () => {
	const { downloader, attention } = manualStep({ browserMode: 'xvfb' });
	await expect(downloader.downloadAudio(gateUrl)).rejects.toThrow(
		"Hypeddit's Bandcamp step needs a person",
	);
	expect(attention).toEqual([]);
});
