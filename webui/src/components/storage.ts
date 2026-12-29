/** Storage may be blocked when the Web UI is embedded cross-origin. */
export function readStorage(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

/** Whether the value was stored; without it the choice only lasts for this page. */
export function writeStorage(key: string, value: string): boolean {
	try {
		localStorage.setItem(key, value);
		return true;
	} catch {
		return false;
	}
}

export function removeStorage(key: string) {
	try {
		localStorage.removeItem(key);
	} catch {
		// Nothing was stored either.
	}
}
