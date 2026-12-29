import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { writePrivateFile } from './utils';

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Values Bun reads back unchanged without quotes; it keeps backslashes there. */
const PLAIN_ENV_VALUE_RE = /^(?:[^\s#$'"`]+(?:[ \t]+[^\s#$'"`]+)*)?$/;

/**
 * A value as Bun's dotenv loader reads it back. Unquoted, `#` starts a
 * comment; in every quoting `$` expands a variable unless written `\$`. In
 * quotes, a backslash before the closing quote escapes it, and `\n` in
 * double quotes becomes a newline. Returns null for what it cannot write.
 */
export function formatEnvValue(value: string): string | null {
	if (PLAIN_ENV_VALUE_RE.test(value)) return value;
	if (/\\(\$|$)/.test(value)) return null;
	const escaped = value.replaceAll('$', '\\$');
	if (!value.includes("'")) return `'${escaped}'`;
	if (value.includes('\\')) return null;
	if (!value.includes('"')) return `"${escaped}"`;
	if (!value.includes('`')) return `\`${escaped}\``;
	return null;
}

/** The last pending write of each file, so saves never overwrite each other. */
const envWrites = new Map<string, Promise<unknown>>();

/**
 * Set `KEY=value` lines in a dotenv file, quoted where Bun needs it. Other
 * lines, comments and blank lines stay as they are, and so does an `export `
 * prefix. Writes to one file run one after another. Errors never contain a
 * value.
 */
export function setEnvValues(
	path: string,
	values: Record<string, string>,
): Promise<void> {
	const key = resolve(path);
	const write = (envWrites.get(key) ?? Promise.resolve())
		.catch(() => {})
		.then(() => writeEnvValues(path, values));
	envWrites.set(key, write);
	void write
		.catch(() => {})
		.finally(() => {
			if (envWrites.get(key) === write) envWrites.delete(key);
		});
	return write;
}

async function writeEnvValues(
	path: string,
	values: Record<string, string>,
): Promise<void> {
	const formatted: Record<string, string> = {};
	for (const [key, value] of Object.entries(values)) {
		if (!KEY_RE.test(key)) throw new Error('Invalid env key.');
		const text = /[\r\n]/.test(value) ? null : formatEnvValue(value);
		if (text === null) throw new Error(`Invalid env value for ${key}.`);
		formatted[key] = text;
	}

	const text = await readFile(path, 'utf8').catch((error) => {
		if (error.code !== 'ENOENT') throw error;
		return '';
	});
	const lines = text.split(/\r?\n/);
	if (lines.at(-1) === '') lines.pop();
	// Windows editors write CRLF.
	const eol = text.includes('\r\n') ? '\r\n' : '\n';

	const missing = new Set(Object.keys(values));
	const next = lines.map((line) => {
		const match = line.match(
			/^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*=/,
		);
		const key = match?.[2];
		if (!key || !Object.hasOwn(formatted, key)) return line;
		missing.delete(key);
		return `${match[1]}${key}=${formatted[key]}`;
	});
	for (const key of missing) next.push(`${key}=${formatted[key]}`);

	await writePrivateFile(path, `${next.join(eol)}${eol}`);
}
