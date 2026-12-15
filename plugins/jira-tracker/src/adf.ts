/** Atlassian Document Format: plain text goes in, plain text comes out, and nothing in a document is ever executed. */

export interface AdfDoc {
  type: 'doc';
  version: 1;
  content: { type: 'paragraph'; content: { type: 'text'; text: string }[] }[];
}

/** A comment body: one paragraph per line, text nodes only. No marks, so Markdown and links stay literal text. */
export function textToAdf(text: string): AdfDoc {
  return {
    type: 'doc',
    version: 1,
    content: text.split(/\r?\n/).map((line) => ({
      type: 'paragraph',
      content: line === '' ? [] : [{ type: 'text', text: line }],
    })),
  };
}

/** Documents deeper than this are cut off: comment text is untrusted and a parser must not recurse without bound. */
const MAX_DEPTH = 32;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function attrText(node: Record<string, unknown>, key: string): string {
  const attrs = node.attrs;
  if (!isRecord(attrs)) return '';
  const value = attrs[key];
  return typeof value === 'string' ? value : '';
}

function children(node: Record<string, unknown>): unknown[] {
  return Array.isArray(node.content) ? node.content : [];
}

/** Types whose children run together on one line; every other container puts its children on separate lines. */
const LINE_TYPES = new Set(['paragraph', 'heading', 'codeBlock']);

function walk(node: unknown, depth: number): string {
  if (depth > MAX_DEPTH || !isRecord(node)) return '';
  const type = typeof node.type === 'string' ? node.type : '';
  if (type === 'text') return typeof node.text === 'string' ? node.text : '';
  if (type === 'hardBreak') return '\n';
  // Marks (links, formatting) are dropped: only the words travel, never a target.
  if (type === 'mention') return attrText(node, 'text') || '@user';
  if (type === 'emoji') return attrText(node, 'text') || attrText(node, 'shortName');
  if (type === 'inlineCard') return attrText(node, 'url');
  const parts = children(node).map((child) => walk(child, depth + 1));
  if (LINE_TYPES.has(type)) return parts.join('');
  return parts.filter((p) => p !== '').join('\n');
}

/** The plain text of a comment body: ADF as a document, a string (wiki markup) as is, anything else as empty. */
export function adfToText(body: unknown): string {
  if (typeof body === 'string') return body;
  return walk(body, 0);
}
