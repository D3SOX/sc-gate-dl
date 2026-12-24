/** Storage may be blocked when the Web UI is embedded cross-origin. */
export function readStorage(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

export function writeStorage(key: string, value: string) {
	try {
		localStorage.setItem(key, value);
	} catch {
		// Keep the in-memory choice when persistent storage is unavailable.
	}
}
