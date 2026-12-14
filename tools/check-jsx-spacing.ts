/**
 * Finds text that runs into an element or expression because the space
 * between them is a line break.
 *
 * JSX (the Web UI) and Astro templates (the site) both drop whitespace that
 * contains a line break when it sits between text and an element:
 *
 *   under the
 *   <a href="…">AGPL-3.0</a>
 *
 * renders as "under theAGPL-3.0". Keep the text and the element on one line,
 * or end the text line with {' '}.
 *
 * Usage: bun tools/check-jsx-spacing.ts [files…] (default: all .tsx and .astro
 * files in webui/src and site/src). Exits with 1 when it finds a problem.
 */
import { parse as parseAstro } from '@astrojs/compiler-rs';
import { parseSync } from 'oxc-parser';

type Node = {
	type: string;
	start: number;
	end: number;
	[key: string]: unknown;
};

/**
 * Elements that flow inside a sentence. Others (blocks, icons, spans styled
 * as grid or flex items) usually sit where whitespace doesn't show, so they
 * are left out to keep this check quiet. Add a component here when it renders
 * inline text.
 */
const INLINE_ELEMENTS = new Set([
	'a',
	'abbr',
	'b',
	'bdi',
	'bdo',
	'cite',
	'code',
	'data',
	'dfn',
	'em',
	'i',
	'kbd',
	'mark',
	'q',
	's',
	'samp',
	'small',
	'strong',
	'sub',
	'sup',
	'time',
	'u',
	'var',
	'InlineCode',
]);

/** Expressions that print a value into the sentence, such as {count} or {track.title}. */
const VALUE_EXPRESSIONS = new Set([
	'Identifier',
	'MemberExpression',
	'CallExpression',
	'TemplateLiteral',
	'BinaryExpression',
]);

const DEFAULT_GLOBS = [
	'webui/src/**/*.tsx',
	'site/src/**/*.astro',
	'site/src/**/*.tsx',
];

/** Text ending in a visible character, then a line break and indentation. */
const TEXT_THEN_BREAK = /\S[ \t]*\r?\n\s*$/;
/** A line break and indentation, then a visible character. */
const BREAK_THEN_TEXT = /^\s*\r?\n[ \t]*\S/;
/** Spaces written as entities, such as `&#32;`, survive the line break. */
const SPACE_ENTITY = /&(?:#32|#x20|nbsp|#160|#xa0|ensp|emsp|thinsp);/i;
/** Text that may sit right after an element, such as `</a>.` or `</code>)`. */
const STARTS_WITH_CLOSING_PUNCTUATION = /^\s*[.,;:!?)\]}»’”…]/;
/** Text that may sit right before an element, such as `(<code>`. */
const ENDS_WITH_OPENING_PUNCTUATION = /[([{«‘“]\s*$/;

/** Whether the line break before an inline element swallows a space that should show. */
function missingSpaceBefore(text: string): boolean {
	if (!TEXT_THEN_BREAK.test(text) || ENDS_WITH_OPENING_PUNCTUATION.test(text))
		return false;
	return !new RegExp(`${SPACE_ENTITY.source}\\s*$`, 'i').test(text);
}

/** Whether the line break after an inline element swallows a space that should show. */
function missingSpaceAfter(text: string): boolean {
	if (!BREAK_THEN_TEXT.test(text) || STARTS_WITH_CLOSING_PUNCTUATION.test(text))
		return false;
	return !new RegExp(`^\\s*${SPACE_ENTITY.source}`, 'i').test(text);
}

function isNode(value: unknown): value is Node {
	return typeof value === 'object' && value !== null && 'type' in value;
}

function elementName(node: Node): string | undefined {
	const opening = node.openingElement as Node | undefined;
	const name = opening?.name as Node | undefined;
	return typeof name?.name === 'string' ? name.name : undefined;
}

/** Whether a sibling renders inline next to the text, so a lost space shows. */
function isInline(node: Node | undefined): node is Node {
	if (node?.type === 'JSXExpressionContainer') {
		return VALUE_EXPRESSIONS.has((node.expression as Node).type);
	}
	if (node?.type !== 'JSXElement') return false;
	const name = elementName(node);
	return name !== undefined && INLINE_ELEMENTS.has(name);
}

function lineOf(source: string, offset: number): number {
	let line = 1;
	for (let index = 0; index < offset; index++) {
		if (source.charCodeAt(index) === 10) line++;
	}
	return line;
}

function checkChildren(
	children: Node[],
	source: string,
	file: string,
	problems: string[],
) {
	children.forEach((child, index) => {
		if (child.type !== 'JSXText' || typeof child.value !== 'string') return;
		const text = child.value;
		const next = children[index + 1];
		const previous = children[index - 1];
		if (isInline(next) && missingSpaceBefore(text)) {
			const word = text.trimEnd().split(/\s+/).at(-1);
			problems.push(
				`${file}:${lineOf(source, next.start)}: "${word}" runs into the next element: the line break between them renders as nothing.`,
			);
		}
		if (isInline(previous) && missingSpaceAfter(text)) {
			const word = text.trimStart().split(/\s+/)[0];
			problems.push(
				`${file}:${lineOf(source, child.start)}: "${word}" runs into the element before it: the line break between them renders as nothing.`,
			);
		}
	});
}

function walk(node: unknown, visit: (children: Node[]) => void) {
	if (Array.isArray(node)) {
		for (const item of node) walk(item, visit);
		return;
	}
	if (!isNode(node)) return;
	for (const [key, value] of Object.entries(node)) {
		if (key === 'children' || (node.type === 'AstroRoot' && key === 'body')) {
			if (Array.isArray(value)) visit(value as Node[]);
		}
		if (typeof value === 'object' && value !== null) walk(value, visit);
	}
}

export function checkSource(file: string, source: string): string[] {
	const problems: string[] = [];
	const ast = file.endsWith('.astro')
		? parseAstro(source).ast
		: parseSync(file, source, { lang: 'tsx' }).program;
	walk(ast, (children) => checkChildren(children, source, file, problems));
	return problems;
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const files = args.length
		? args
		: DEFAULT_GLOBS.flatMap((pattern) => [
				...new Bun.Glob(pattern).scanSync('.'),
			]);
	const problems: string[] = [];
	for (const file of files.sort()) {
		problems.push(...checkSource(file, await Bun.file(file).text()));
	}
	if (problems.length) {
		console.error(problems.join('\n'));
		console.error(
			`\n${problems.length} missing space(s). Keep the text and the element on one line, or end the text line with {' '}.`,
		);
		process.exit(1);
	}
	console.log(`JSX spacing: ${files.length} files checked, no missing spaces.`);
}
