/** A doc page's intro, or one section below a heading. Built by pages/docs/search.json.ts. */
export interface SearchEntry {
	/** Page path, with the heading's anchor for sections. */
	url: string;
	/** Title of the page the section is on. */
	page: string;
	heading: string;
	text: string;
}

export function searchTerms(query: string): string[] {
	return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/** Matches any of the terms, in a capture group so that split() keeps them. */
export function termPattern(terms: string[]): RegExp {
	const escaped = terms
		.toSorted((a, b) => b.length - a.length)
		.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
	return new RegExp(`(${escaped.join('|')})`, 'gi');
}

/**
 * Where a term occurs in a text, preferring the start of a word, so "port"
 * finds "port" before "support". `_` separates words, as in PROXY_URL.
 */
function find(text: string, term: string): { at: number; weight: number } {
	const lower = text.toLowerCase();
	const first = lower.indexOf(term);
	for (let at = first; at !== -1; at = lower.indexOf(term, at + 1)) {
		if (!/[a-z0-9]/.test(lower[at - 1] ?? '')) return { at, weight: 5 };
	}
	return { at: first, weight: first === -1 ? 0 : 1 };
}

/** Entries containing every term, best match first, otherwise in reading order. */
export function searchDocs(
	entries: SearchEntry[],
	terms: string[],
): SearchEntry[] {
	return entries
		.map((entry) => {
			let own = 0;
			let page = 0;
			for (const term of terms) {
				const inEntry =
					3 * find(entry.heading, term).weight + find(entry.text, term).weight;
				const inPage = 2 * find(entry.page, term).weight;
				if (!inEntry && !inPage) return { entry, score: 0 };
				own += inEntry;
				page += inPage;
			}
			// The page title alone would list every section of that page.
			return { entry, score: own && own + page };
		})
		.filter(({ score }) => score > 0)
		.sort((a, b) => b.score - a.score)
		.map(({ entry }) => entry);
}

/** The part of a text around the first term it contains, or its beginning. */
export function excerpt(text: string, terms: string[]): string {
	const at = terms.map((term) => find(text, term).at).find((at) => at !== -1);
	// Short lead-ins stay whole, so an excerpt never skips just a word or two.
	const start = at && at > 60 ? text.indexOf(' ', at - 40) + 1 : 0;
	return `${start ? '…' : ''}${text.slice(start, start + 240)}`;
}
