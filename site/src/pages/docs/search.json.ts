import { getDocs } from '../../docs';
import type { SearchEntry } from '../../search';

const entities: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
};

/**
 * Plain text of rendered Markdown, without the column names of tables. Only
 * inline tags don't separate words.
 */
function toText(html: string): string {
	return (
		html
			.replace(/<thead>.*?<\/thead>/gs, '')
			.replace(/<\/?(?:a|code|em|span|strong)\b[^>]*>/g, '')
			.replace(/<[^>]+>/g, ' ')
			.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (entity, hex, dec, name) =>
				name
					? (entities[name] ?? entity)
					: String.fromCodePoint(Number.parseInt(hex ?? dec, hex ? 16 : 10)),
			)
			// Markdown rendering curls quotes, but people type straight ones.
			.replace(/[‘’]/g, "'")
			.replace(/[“”]/g, '"')
			.replace(/\s+/g, ' ')
			.trim()
	);
}

/** The search index: one entry per page intro and per section. */
export async function GET() {
	const entries: SearchEntry[] = [];
	for (const { id, data, rendered } of await getDocs()) {
		if (!rendered) throw new Error(`Doc page ${id} has no rendered HTML`);
		const url = `/docs/${id}/`;
		const [intro = '', ...sections] = rendered.html.split(/(?=<h[2-6] id=")/);
		entries.push({
			url,
			page: data.title,
			heading: data.title,
			text: `${data.description.replaceAll('`', '')} ${toText(intro)}`.trim(),
		});
		for (const section of sections) {
			const [, anchor, heading, body] =
				section.match(/^<h\d id="([^"]+)">(.*?)<\/h\d>(.*)$/s) ?? [];
			if (!anchor || !heading) {
				throw new Error(`Unexpected heading in ${id}: ${section.slice(0, 80)}`);
			}
			entries.push({
				url: `${url}#${anchor}`,
				page: data.title,
				heading: toText(heading),
				text: toText(body ?? ''),
			});
		}
	}
	return Response.json(entries);
}
