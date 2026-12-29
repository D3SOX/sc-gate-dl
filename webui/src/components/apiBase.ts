export function resolveApiBase(
	location: Pick<Location, 'origin'> | undefined,
	configuredBase?: string,
): string {
	const configured = configuredBase?.trim().replace(/\/$/, '');
	if (configured) return configured;
	if (!location) return 'http://localhost:3000';

	const url = new URL(location.origin);
	url.port = '3000';
	return url.origin;
}

export const API_BASE = resolveApiBase(
	typeof window === 'undefined' ? undefined : window.location,
	// webuiServer.ts puts PUBLIC_API_BASE_URL into the page it serves.
	globalThis.document?.querySelector<HTMLMetaElement>(
		'meta[name="api-base-url"]',
	)?.content ?? import.meta.env.PUBLIC_API_BASE_URL,
);

/** The answer's JSON, or an error with the server's message or [fallback]. */
export async function readAnswer<T>(
	response: Response,
	fallback: string,
): Promise<T> {
	const data = await response.json().catch(() => null);
	if (!response.ok || data === null) throw new Error(data?.error || fallback);
	return data as T;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error
		? error.message
		: 'The request failed. Try again.';
}
