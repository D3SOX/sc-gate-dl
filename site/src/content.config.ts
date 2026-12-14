import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

const docs = defineCollection({
	loader: glob({ pattern: '*.md', base: './src/content/docs' }),
	schema: z.object({
		title: z.string(),
		description: z.string(),
		/** Reading order in the sidebar and the previous/next links. */
		order: z.number().int().positive(),
	}),
});

export const collections = { docs };
