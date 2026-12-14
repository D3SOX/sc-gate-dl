import { getCollection } from 'astro:content';

/** All doc pages in reading order. */
export async function getDocs() {
	const docs = await getCollection('docs');
	return docs.sort((a, b) => a.data.order - b.data.order);
}

export const repoUrl = 'https://github.com/D3SOX/sc-gate-dl';
