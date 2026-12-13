import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	formatEnvValue,
	migrateEnvKeys,
	resolveGateIdentityEnv,
	setEnvValues,
} from './envFile';

let dir: string;
let file: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'sc-gate-env-'));
	file = join(dir, '.env');
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe('setEnvValues', () => {
	test('replaces only the named keys and keeps comments and other lines', async () => {
		await writeFile(
			file,
			'# my notes\nSC_COMMENT=hello world\n\nSC_REFRESH_TOKEN=old\n# trailing\nOTHER=1\n',
		);

		await setEnvValues(file, { SC_REFRESH_TOKEN: 'new' });

		expect(await readFile(file, 'utf8')).toBe(
			'# my notes\nSC_COMMENT=hello world\n\nSC_REFRESH_TOKEN=new\n# trailing\nOTHER=1\n',
		);
	});

	test('keeps an export prefix and updates every copy of a key', async () => {
		await writeFile(
			file,
			'export SC_REFRESH_TOKEN=old\nSC_REFRESH_TOKEN=dup\n',
		);
		await setEnvValues(file, { SC_REFRESH_TOKEN: 'new' });
		expect(await readFile(file, 'utf8')).toBe(
			'export SC_REFRESH_TOKEN=new\nSC_REFRESH_TOKEN=new\n',
		);
	});

	test('keeps the Windows line endings of a file saved in Notepad', async () => {
		await writeFile(file, '# notes\r\nSC_REFRESH_TOKEN=old\r\nOTHER=1\r\n');
		await setEnvValues(file, { SC_REFRESH_TOKEN: 'new', ADDED: 'x' });
		expect(await readFile(file, 'utf8')).toBe(
			'# notes\r\nSC_REFRESH_TOKEN=new\r\nOTHER=1\r\nADDED=x\r\n',
		);
	});

	test('appends a key that is not there yet', async () => {
		await writeFile(file, 'A=1\n');
		await setEnvValues(file, { B: '2' });
		expect(await readFile(file, 'utf8')).toBe('A=1\nB=2\n');
	});

	test('creates the file with mode 600 when it does not exist', async () => {
		await setEnvValues(file, { A: '1' });
		// Windows has no Unix permission bits.
		if (process.platform !== 'win32')
			expect(((await stat(file)).mode & 0o777).toString(8)).toBe('600');
	});

	test('tightens a file that was readable by others', async () => {
		await writeFile(file, 'A=1\n', { mode: 0o644 });
		await setEnvValues(file, { A: '2' });
		// Windows has no Unix permission bits.
		if (process.platform !== 'win32')
			expect(((await stat(file)).mode & 0o777).toString(8)).toBe('600');
	});

	test('leaves no temporary file behind', async () => {
		await writeFile(file, 'A=1\n');
		await setEnvValues(file, { A: '2' });
		expect(await readdir(dir)).toEqual(['.env']);
	});

	test('keeps the original untouched when the write fails', async () => {
		await writeFile(file, 'A=1\n');
		await expect(
			setEnvValues(
				file,
				{ A: 'x' },
				{
					rename: async () => {
						throw new Error('disk full');
					},
				},
			),
		).rejects.toThrow('disk full');
		expect(await readFile(file, 'utf8')).toBe('A=1\n');
		expect(await readdir(dir)).toEqual(['.env']);
	});

	test('rejects a key or value that would break the file format', async () => {
		await writeFile(file, 'A=1\n');
		await expect(setEnvValues(file, { 'A B': '1' })).rejects.toThrow('key');
		await expect(setEnvValues(file, { A: 'line1\nline2' })).rejects.toThrow(
			'value',
		);
		expect(await readFile(file, 'utf8')).toBe('A=1\n');
	});

	test('quotes values so Bun reads them back unchanged', async () => {
		const values = {
			PLAIN: 'Great track!',
			HASH: 'Fire #1',
			DOLLAR: 'http://user:pa$$word@host:8080',
			SINGLE: "it's $5",
			BOTH: `say "it's" now`,
			EDGES: '  padded  ',
			BACKSLASH: 'Alex\\',
			QUOTED_BACKSLASH: 'C:\\Music #1',
			EMPTY: '',
		};
		await setEnvValues(file, values);
		const read = Bun.spawnSync([
			process.execPath,
			`--env-file=${file}`,
			'-e',
			`console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(values))}.map((k) => [k, process.env[k] ?? '']))))`,
		]);
		expect(JSON.parse(read.stdout.toString())).toEqual(values);
		expect(await readFile(file, 'utf8')).toContain('PLAIN=Great track!\n');
	});

	test('refuses values Bun cannot read back', () => {
		expect(formatEnvValue('a\\$b')).toBeNull();
		// Quoted, a trailing backslash escapes the closing quote.
		expect(formatEnvValue('Fire #1\\')).toBeNull();
		expect(formatEnvValue(`'"\``)).toBeNull();
	});

	test('keeps both of two saves made at once', async () => {
		await writeFile(file, 'A=1\n');
		await Promise.all([
			setEnvValues(file, { B: '2' }),
			setEnvValues(file, { C: '3' }),
		]);
		expect(await readFile(file, 'utf8')).toBe('A=1\nB=2\nC=3\n');
	});

	test('never puts the value in an error message', async () => {
		await writeFile(file, 'A=1\n');
		const error = await setEnvValues(file, { A: 'secret\nvalue' }).catch(
			(e: Error) => e,
		);
		expect(String((error as Error).message)).not.toContain('secret');
	});
});

describe('migrateEnvKeys', () => {
	test('renames legacy keys in place while preserving comments, values and export prefix', async () => {
		await writeFile(
			file,
			'# gate identity\nHYPEDDIT_NAME=DJ Test\nexport HYPEDDIT_EMAIL=test@example.com\nSC_COMMENT=Fire track!\n',
		);

		const migrated = await migrateEnvKeys(file, {
			HYPEDDIT_NAME: 'GATE_NAME',
			HYPEDDIT_EMAIL: 'GATE_EMAIL',
		});

		expect(migrated).toEqual(['HYPEDDIT_NAME', 'HYPEDDIT_EMAIL']);
		expect(await readFile(file, 'utf8')).toBe(
			'# gate identity\nGATE_NAME=DJ Test\nexport GATE_EMAIL=test@example.com\nSC_COMMENT=Fire track!\n',
		);
		// Windows has no Unix permission bits.
		if (process.platform !== 'win32')
			expect(((await stat(file)).mode & 0o777).toString(8)).toBe('600');
	});

	test('skips an old key when the new key is already present', async () => {
		await writeFile(
			file,
			'GATE_NAME=New Name\nHYPEDDIT_NAME=Old Name\nHYPEDDIT_EMAIL=old@example.com\n',
		);

		const migrated = await migrateEnvKeys(file, {
			HYPEDDIT_NAME: 'GATE_NAME',
			HYPEDDIT_EMAIL: 'GATE_EMAIL',
		});

		expect(migrated).toEqual(['HYPEDDIT_EMAIL']);
		expect(await readFile(file, 'utf8')).toBe(
			'GATE_NAME=New Name\nHYPEDDIT_NAME=Old Name\nGATE_EMAIL=old@example.com\n',
		);
	});

	test('returns an empty list and does not create the file when missing', async () => {
		const migrated = await migrateEnvKeys(file, {
			HYPEDDIT_NAME: 'GATE_NAME',
		});
		expect(migrated).toEqual([]);
		expect(await readdir(dir)).toEqual([]);
	});

	test('handles CRLF line endings cleanly', async () => {
		await writeFile(file, 'HYPEDDIT_NAME=Alice\r\nHYPEDDIT_EMAIL=a@b.com\r\n');
		const migrated = await migrateEnvKeys(file, {
			HYPEDDIT_NAME: 'GATE_NAME',
			HYPEDDIT_EMAIL: 'GATE_EMAIL',
		});
		expect(migrated).toEqual(['HYPEDDIT_NAME', 'HYPEDDIT_EMAIL']);
		expect(await readFile(file, 'utf8')).toBe(
			'GATE_NAME=Alice\r\nGATE_EMAIL=a@b.com\r\n',
		);
	});
});

describe('resolveGateIdentityEnv', () => {
	test('auto-migrates .env and prefers GATE_* over legacy HYPEDDIT_* values', async () => {
		await writeFile(
			file,
			'HYPEDDIT_NAME=Old\nHYPEDDIT_EMAIL=old@example.com\n',
		);
		const logs: string[] = [];

		const fromLegacy = await resolveGateIdentityEnv({
			env: { HYPEDDIT_NAME: 'Old', HYPEDDIT_EMAIL: 'old@example.com' },
			envPath: file,
			log: (line) => logs.push(line),
		});
		expect(fromLegacy).toEqual({ name: 'Old', email: 'old@example.com' });
		expect(logs).toEqual([
			`Migrated ${file}: HYPEDDIT_NAME -> GATE_NAME, HYPEDDIT_EMAIL -> GATE_EMAIL`,
		]);
		expect(await readFile(file, 'utf8')).toBe(
			'GATE_NAME=Old\nGATE_EMAIL=old@example.com\n',
		);

		const prefersNew = await resolveGateIdentityEnv({
			env: {
				GATE_NAME: 'New',
				HYPEDDIT_NAME: 'Old',
				GATE_EMAIL: 'new@example.com',
				HYPEDDIT_EMAIL: 'old@example.com',
			},
			envPath: file,
			log: (line) => logs.push(line),
		});
		expect(prefersNew).toEqual({ name: 'New', email: 'new@example.com' });
		expect(logs).toHaveLength(1);
	});

	test('defers migrating a key whose legacy value is overridden in the environment', async () => {
		await writeFile(
			file,
			'HYPEDDIT_NAME="File Name" # DJ name\nHYPEDDIT_EMAIL=file@example.com\n',
		);
		const logs: string[] = [];

		const resolved = await resolveGateIdentityEnv({
			env: {
				HYPEDDIT_NAME: 'File Name',
				HYPEDDIT_EMAIL: 'shell@example.com',
			},
			envPath: file,
			log: (line) => logs.push(line),
		});

		expect(resolved).toEqual({
			name: 'File Name',
			email: 'shell@example.com',
		});
		expect(logs).toEqual([`Migrated ${file}: HYPEDDIT_NAME -> GATE_NAME`]);
		expect(await readFile(file, 'utf8')).toBe(
			'GATE_NAME="File Name" # DJ name\nHYPEDDIT_EMAIL=file@example.com\n',
		);
	});
});
