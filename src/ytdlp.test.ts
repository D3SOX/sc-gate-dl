import { describe, expect, spyOn, test } from 'bun:test';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	canAccessSoundcloudOriginalDownload,
	parseYtDlpProgressLine,
	YtDlpDownloader,
} from './ytdlp';

describe('parseYtDlpProgressLine', () => {
	test('calculates byte progress using the exact total', () => {
		expect(
			parseYtDlpProgressLine('SC_GATE_DL_PROGRESS:31161266:62322532:NA:NA:NA'),
		).toEqual({
			downloadBytes: 31161266,
			totalBytes: 62322532,
			percent: 50,
		});
	});

	test('uses an estimated total when yt-dlp has no exact size', () => {
		expect(
			parseYtDlpProgressLine('SC_GATE_DL_PROGRESS:25:NA:100:NA:NA'),
		).toEqual({ downloadBytes: 25, totalBytes: 100, percent: 25 });
	});

	test('uses fragment progress for HLS downloads without byte totals', () => {
		expect(parseYtDlpProgressLine('SC_GATE_DL_PROGRESS:NA:NA:NA:3:12')).toEqual(
			{ downloadBytes: undefined, totalBytes: undefined, percent: 25 },
		);
	});

	test('ignores regular yt-dlp output', () => {
		expect(parseYtDlpProgressLine('./downloads/track.m4a')).toBeNull();
	});
});

describe('canAccessSoundcloudOriginalDownload', () => {
	test('does not allow automatic direct download without exported cookies', async () => {
		expect(
			await canAccessSoundcloudOriginalDownload(
				'https://soundcloud.com/artist/track',
				'./missing-soundcloud-cookies.json',
			),
		).toBe(false);
	});
});

test.skipIf(process.platform === 'win32')(
	'stops yt-dlp for lack of output, not for a long run',
	async () => {
		await using dir = await mkdtempDisposable(join(tmpdir(), 'sc-gate-dl-'));
		// Prints a line every 0.2 s for 1 s, or nothing for 5 s.
		await writeFile(
			join(dir.path, 'yt-dlp'),
			'#!/bin/sh\n[ "$1" = hang ] && exec sleep 5\nfor i in 1 2 3 4 5; do echo "$i"; sleep 0.2; done\n',
			{ mode: 0o755 },
		);
		spyOn(Bun, 'which').mockReturnValue(join(dir.path, 'yt-dlp'));
		const downloader = new YtDlpDownloader('Test');
		expect(await downloader.runYtDlp(['run'], 600)).toBe('1\n2\n3\n4\n5');
		await expect(downloader.runYtDlp(['hang'], 300)).rejects.toThrow(
			'yt-dlp made no progress for 0.3 seconds',
		);
	},
);
