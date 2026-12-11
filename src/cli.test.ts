import { expect, test } from 'bun:test';
import { describeUnexpectedExit } from './cli';

test('the CLI ending a run on purpose is not reported', () => {
	for (const code of [0, 1, 2, 130]) {
		expect(describeUnexpectedExit(code, null)).toBeNull();
	}
	expect(describeUnexpectedExit(null, 'SIGINT')).toBeNull();
	// Ctrl+C in a Windows console.
	expect(describeUnexpectedExit(0xc000013a, null)).toBeNull();
	expect(describeUnexpectedExit(-1073741510, null)).toBeNull();
});

test('a crash names its Windows status', () => {
	expect(describeUnexpectedExit(3221225477, null)).toBe(
		'exit code 3221225477 (0xC0000005, access violation)',
	);
	expect(describeUnexpectedExit(-1073740791, null)).toBe(
		'exit code -1073740791 (0xC0000409, fail-fast / stack buffer overrun)',
	);
	expect(describeUnexpectedExit(3, null)).toBe(
		'exit code 3 (0x00000003, aborted (a Bun panic ends this way))',
	);
	expect(describeUnexpectedExit(null, 'SIGSEGV')).toBe('killed by SIGSEGV');
	expect(describeUnexpectedExit(7, null)).toBe('exit code 7 (0x00000007)');
});
