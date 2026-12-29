import { resolve, sep } from 'node:path';

const WEBUI_PORT = 4321;
const DIST_DIR = resolve(import.meta.dir, '../webui/dist');

/**
 * Serves the built Web UI from `distDir`, like Astro's static hosting. The page
 * gets `apiBaseUrl` here, because the Docker image is built without it.
 */
export function createWebuiHandler(
	distDir = DIST_DIR,
	apiBaseUrl = process.env.PUBLIC_API_BASE_URL,
) {
	const root = resolve(distDir);
	return async (request: Request): Promise<Response> => {
		if (request.method !== 'GET' && request.method !== 'HEAD') {
			return new Response('Method Not Allowed', {
				status: 405,
				headers: { Allow: 'GET, HEAD' },
			});
		}

		let pathname: string;
		try {
			pathname = decodeURIComponent(new URL(request.url).pathname);
		} catch {
			return new Response('Bad Request', {
				status: 400,
			});
		}
		if (pathname.endsWith('/')) pathname += 'index.html';
		const path = resolve(root, `.${pathname}`);
		const asset = Bun.file(path);
		if (!path.startsWith(root + sep) || !(await asset.exists())) {
			return new Response('Not Found', { status: 404 });
		}
		let file: Blob = asset;
		if (apiBaseUrl && pathname.endsWith('.html')) {
			const meta = `<meta name="api-base-url" content="${Bun.escapeHTML(apiBaseUrl)}">`;
			const html = (await asset.text()).replace(
				'<head>',
				(head) => head + meta,
			);
			file = new Blob([html], { type: asset.type });
		}

		// Astro puts a content hash in every file name under /_astro/.
		const cacheControl = pathname.startsWith('/_astro/')
			? 'public, max-age=31536000, immutable'
			: 'no-cache';
		return new Response(request.method === 'HEAD' ? null : file, {
			headers: {
				'Cache-Control': cacheControl,
				'Content-Type': file.type,
				'Content-Length': String(file.size),
			},
		});
	};
}

if (import.meta.main) {
	if (!(await Bun.file(resolve(DIST_DIR, 'index.html')).exists())) {
		console.error(
			`No Web UI build in ${DIST_DIR}. Run "bun run build:webui" first.`,
		);
		process.exit(1);
	}
	const server = Bun.serve({ port: WEBUI_PORT, fetch: createWebuiHandler() });
	console.log(`Web UI is running on ${server.url}`);
}
