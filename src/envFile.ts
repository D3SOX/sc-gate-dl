import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Lines of a dotenv file and the line ending it uses (CRLF from Windows editors). */
async function readEnvLines(
	path: string,
): Promise<{ lines: string[]; eol: string }> {
	const text = await readFile(path, 'utf8');
	const lines = text.split(/\r?\n/);
	if (lines.at(-1) === '') lines.pop();
	return { lines, eol: text.includes('\r\n') ? '\r\n' : '\n' };
}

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
 * prefix. The file is replaced atomically with mode 600, so a failed write
 * keeps the old file. Writes to one file run one after another. Errors never
 * contain a value.
 */
export function setEnvValues(
	path: string,
	values: Record<string, string>,
	ops: { rename?: typeof rename } = {},
): Promise<void> {
	const key = resolve(path);
	const write = (envWrites.get(key) ?? Promise.resolve())
		.catch(() => {})
		.then(() => writeEnvValues(path, values, ops));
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
	ops: { rename?: typeof rename },
): Promise<void> {
	const formatted: Record<string, string> = {};
	for (const [key, value] of Object.entries(values)) {
		if (!KEY_RE.test(key)) throw new Error('Invalid env key.');
		const text = /[\r\n]/.test(value) ? null : formatEnvValue(value);
		if (text === null) throw new Error(`Invalid env value for ${key}.`);
		formatted[key] = text;
	}

	let lines: string[] = [];
	let eol = '\n';
	try {
		({ lines, eol } = await readEnvLines(path));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}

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

	const temporary = `${path}.${crypto.randomUUID()}.tmp`;
	try {
		// The mode applies on create, which always holds for the unique temp name.
		await writeFile(temporary, `${next.join(eol)}${eol}`, { mode: 0o600 });
		await (ops.rename ?? rename)(temporary, path);
	} finally {
		await rm(temporary, { force: true }).catch(() => {});
	}
}

function parseSimpleEnvValue(raw: string): string {
	const trimmed = raw.trim();
	const quoted = trimmed.match(/^(?:"([^"]*)"|'([^']*)')(?:\s*(?:#.*)?)?$/);
	if (quoted) return quoted[1] ?? quoted[2] ?? '';
	return trimmed.replace(/\s+#.*$/, '').trim();
}

/**
 * Rename legacy `OLD=value` lines in a dotenv file to `NEW=value` in place,
 * skipping any old key whose replacement already appears in the file or whose
 * legacy value is overridden in `ops.env`. Keeps comments, order, values and
 * any `export ` prefix. Returns the old keys that were renamed.
 */
export async function migrateEnvKeys(
	path: string,
	renames: Record<string, string>,
	ops: {
		rename?: typeof rename;
		env?: Record<string, string | undefined>;
	} = {},
): Promise<string[]> {
	for (const [oldKey, newKey] of Object.entries(renames)) {
		if (!KEY_RE.test(oldKey) || !KEY_RE.test(newKey)) {
			throw new Error('Invalid env key.');
		}
	}

	let lines: string[];
	let eol: string;
	try {
		({ lines, eol } = await readEnvLines(path));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw error;
	}

	const fileValues = new Map<string, string>();
	for (const line of lines) {
		const match = line.match(
			/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=([^\n]*)$/,
		);
		if (match?.[1]) {
			fileValues.set(match[1], parseSimpleEnvValue(match[2] ?? ''));
		}
	}

	const isOverridden = (oldKey: string): boolean => {
		if (!ops.env || ops.env[oldKey] === undefined) return false;
		return ops.env[oldKey] !== fileValues.get(oldKey);
	};

	const migrated = new Set<string>();
	const next = lines.map((line) => {
		const match = line.match(
			/^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=[^\n]*)$/,
		);
		const oldKey = match?.[2];
		if (!oldKey || !Object.hasOwn(renames, oldKey)) return line;
		const newKey = renames[oldKey];
		if (!newKey || fileValues.has(newKey) || isOverridden(oldKey)) return line;
		migrated.add(oldKey);
		return `${match[1]}${newKey}${match[3]}`;
	});

	if (migrated.size === 0) return [];

	const temporary = `${path}.${crypto.randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${next.join(eol)}${eol}`, { mode: 0o600 });
		await (ops.rename ?? rename)(temporary, path);
	} finally {
		await rm(temporary, { force: true }).catch(() => {});
	}
	return [...migrated];
}

export const LEGACY_GATE_ENV_RENAMES = {
	HYPEDDIT_NAME: 'GATE_NAME',
	HYPEDDIT_EMAIL: 'GATE_EMAIL',
} as const;

/**
 * Resolve `GATE_NAME` and `GATE_EMAIL`, auto-migrating legacy `HYPEDDIT_*` keys
 * in `.env` on startup and falling back to them in `env` for shell or service
 * environments.
 */
export async function resolveGateIdentityEnv(
	options: {
		env?: Record<string, string | undefined>;
		envPath?: string;
		log?: (line: string) => void;
	} = {},
): Promise<{ name?: string; email?: string }> {
	const { env = process.env, envPath = '.env', log = console.log } = options;
	try {
		const migrated = await migrateEnvKeys(envPath, LEGACY_GATE_ENV_RENAMES, {
			env,
		});
		if (migrated.length > 0) {
			const pairs = migrated
				.map(
					(oldKey) =>
						`${oldKey} -> ${LEGACY_GATE_ENV_RENAMES[oldKey as keyof typeof LEGACY_GATE_ENV_RENAMES]}`,
				)
				.join(', ');
			log(`Migrated ${envPath}: ${pairs}`);
		}
	} catch (error) {
		log(
			`Could not migrate legacy keys in ${envPath} (${error instanceof Error ? error.message : String(error)}); continuing with current environment.`,
		);
	}

	return {
		name: env.GATE_NAME || env.HYPEDDIT_NAME || undefined,
		email: env.GATE_EMAIL || env.HYPEDDIT_EMAIL || undefined,
	};
}
