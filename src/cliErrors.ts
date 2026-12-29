/**
 * Errors the CLI reports with a machine-readable code, a fix and an exit code,
 * so a person knows what to do next and a script can branch on the failure.
 */

/** Exit codes; documented in `bun start --help` and https://sc-gate-dl.d3sox.me/docs/usage/. */
export const EXIT = {
	ok: 0,
	failure: 1,
	usage: 2,
	/** Not 3: a Bun panic ends with 3 on Windows, and src/cli.ts reports that. */
	notFound: 66,
	auth: 4,
	transient: 75,
	config: 78,
	aborted: 130,
} as const;

export interface CliErrorInfo {
	/** SCREAMING_SNAKE_CASE identifier a script can branch on. */
	code: string;
	message: string;
	/** What to run or change to get past the error. */
	fix: string;
	/** True when running the same command again may work. */
	transient: boolean;
	exitCode: number;
}

export class CliError extends Error {
	override name = 'CliError';
	readonly code: string;
	readonly fix: string;
	readonly transient: boolean;
	readonly exitCode: number;

	constructor(
		message: string,
		{
			code = 'FAILED',
			fix = '',
			transient = false,
			exitCode = EXIT.failure,
		}: Partial<Omit<CliErrorInfo, 'message'>> = {},
	) {
		super(message);
		this.code = code;
		this.fix = fix;
		this.transient = transient;
		this.exitCode = exitCode;
	}
}

export const LOGIN_FIX = 'Run: bun start --login';
const RETRY_FIX = 'Run the same command again in a minute.';
export const GATE_FIX =
	'Watch the gate with: bun start --browser headed <url>. Details: bun start --debug <url>, or logs/last-run.log';

const NETWORK_CODES = new Set([
	'ECONNRESET',
	'ECONNREFUSED',
	'ETIMEDOUT',
	'ENOTFOUND',
	'EAI_AGAIN',
	'ENETUNREACH',
	'EPIPE',
	'ConnectionRefused',
	'ConnectionClosed',
	'FailedToOpenSocket',
]);

/** True when the connection failed, not when a step on a page took too long. */
export function isNetworkError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return (
		NETWORK_CODES.has(String((error as { code?: unknown }).code)) ||
		(error instanceof DOMException && error.name === 'TimeoutError') ||
		/fetch failed|socket hang up|net::ERR_|The operation timed out|Navigation timeout|TransportError|\b(?:ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b/i.test(
			error.message,
		) ||
		isNetworkError(error.cause)
	);
}

/** Code, fix and exit code for any error the CLI ends on. */
export function classifyError(error: unknown): CliErrorInfo {
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof CliError) {
		return {
			code: error.code,
			message,
			fix: error.fix,
			transient: error.transient,
			exitCode: error.exitCode,
		};
	}
	const info = (
		code: string,
		exitCode: number,
		fix: string,
		transient = false,
	): CliErrorInfo => ({ code, message, fix, transient, exitCode });

	// soundcloud.ts says "Status code 404"; the downloaders "HTTP 404",
	// "… failed (503 Service Unavailable)" or "… failed: 503".
	const statusMatch =
		/\b(?:Status code|HTTP) (\d{3})\b|\bfailed(?: \(|: )(\d{3})\b/.exec(
			message,
		);
	const status = Number(statusMatch?.[1] ?? statusMatch?.[2]);
	if (status === 404 || status === 410 || /\b404\b.*not found/i.test(message)) {
		return info(
			'NOT_FOUND',
			EXIT.notFound,
			'Check the link: the track may be private, deleted, or the URL mistyped.',
		);
	}
	// Before the login check: a refresh that failed with 503 is SoundCloud's
	// outage, not a broken login.
	if (
		status === 429 ||
		status >= 500 ||
		/rate.?limit|too many requests/i.test(message)
	) {
		return info('RATE_LIMITED', EXIT.transient, RETRY_FIX, true);
	}
	if (
		/Status code 40[13]\b|token refresh failed|Log in again|credentials|SC_CLIENT_ID|SC_OAUTH_TOKEN|not logged in/i.test(
			message,
		)
	) {
		return info('AUTH', EXIT.auth, LOGIN_FIX);
	}
	if (isNetworkError(error)) {
		return info(
			'NETWORK',
			EXIT.transient,
			`${RETRY_FIX} Check your internet connection or proxy.`,
			true,
		);
	}
	return info('FAILED', EXIT.failure, GATE_FIX);
}
