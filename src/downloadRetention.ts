/**
 * Proxy a file stream and run cleanup only after every byte was consumed.
 * Cancelling or failing the response deliberately keeps the source file.
 */
export function streamWithSuccessfulDownloadCleanup(
	source: ReadableStream<Uint8Array>,
	cleanup: () => Promise<void>,
	signal?: AbortSignal,
): ReadableStream<Uint8Array> {
	const reader = source.getReader();
	let cancelled = false;
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			const { done, value } = await reader.read();
			if (!done) {
				controller.enqueue(value);
				return;
			}
			if (!cancelled && !signal?.aborted) {
				await cleanup().catch((error) =>
					console.error('Post-download cleanup failed:', error),
				);
			}
			controller.close();
		},
		async cancel(reason) {
			// A read may still be waiting for the end of the source.
			cancelled = true;
			await reader.cancel(reason);
		},
	});
}
