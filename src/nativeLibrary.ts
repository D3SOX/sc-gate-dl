import { dlopen, FFIType, ptr } from 'bun:ffi';

/**
 * Loads a system library on first use. Null on other systems, and when it
 * cannot be loaded, after logging why.
 */
export function lazyNative<T>(
	name: string,
	platform: NodeJS.Platform,
	load: () => T,
): () => T | null {
	let library: T | null | undefined;
	return () => {
		if (library !== undefined) return library;
		library = null;
		if (process.platform !== platform) return null;
		try {
			library = load();
		} catch (error) {
			console.warn(
				`${name} is not available: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		return library;
	};
}

/**
 * Copies a variable into the C environment, where native libraries read it.
 * Values Bun loads from `.env` only reach `process.env`.
 */
export function exportToNativeEnv(name: string): void {
	const value = process.env[name];
	if (process.platform !== 'linux' || value === undefined) return;
	try {
		const { symbols } = dlopen('libc.so.6', {
			setenv: {
				args: [FFIType.ptr, FFIType.ptr, FFIType.i32],
				returns: FFIType.i32,
			},
		});
		symbols.setenv(
			ptr(Buffer.from(`${name}\0`, 'utf8')),
			ptr(Buffer.from(`${value}\0`, 'utf8')),
			1,
		);
	} catch {
		// Not glibc; the variable keeps whatever the process started with.
	}
}
