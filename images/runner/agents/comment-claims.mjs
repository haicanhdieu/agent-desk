// Neutral posted-comment id extractor (knows no agent CLI and no provider). A runner's after-tool hook hands it a
// tool call's input and result; with the shapes a code plugin declared (AGENTDESK_COMMENT_ID_SHAPES) it finds the ids
// of the comments the call posted and prints `agentdesk: posted <base64 JSON>` (an id array, or an object with ids and
// command digests when the call posted several). It prints ids and digests only, never tool input or output, and never throws: a hook must not fail a tool call.

import { createHash } from 'node:crypto';

const PREFIX = 'agentdesk: posted ';
const MAX_FLATTEN_CHARS = 1024 * 1024;
const MAX_DEPTH = 32;
const MAX_IDS = 20;
const MAX_COMMANDS = 16;
const MAX_ID_CHARS = 64;
const MAX_FIELD_CHARS = 64;

/** @typedef {{ kind: 'link', pattern: string } | { kind: 'json', field: string, whenKey: string }} Shape */

/** @param {unknown} v @param {number} max @returns {v is string} */
const isText = (v, max) => typeof v === 'string' && v.length >= 1 && v.length <= max;

/**
 * Parse the AGENTDESK_COMMENT_ID_SHAPES env value. Anything invalid gives no shapes (no claim, fail closed).
 * @param {string | undefined} envValue @returns {Shape[]}
 */
export function parseShapes(envValue) {
  if (typeof envValue !== 'string' || envValue === '') return [];
  let raw;
  try {
    raw = JSON.parse(envValue);
  } catch {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > 8) return [];
  /** @type {Shape[]} */
  const shapes = [];
  for (const s of raw) {
    if (typeof s !== 'object' || s === null) return [];
    if (s.kind === 'link' && isText(s.pattern, 512)) {
      let re;
      try {
        re = new RegExp(`${s.pattern}|`);
      } catch {
        return [];
      }
      // `|` adds an empty alternative, so the match is never null and its length is groups + 1
      const groups = /** @type {RegExpExecArray} */ (re.exec('')).length - 1;
      if (groups !== 1) return [];
      shapes.push({ kind: 'link', pattern: s.pattern });
    } else if (s.kind === 'json' && isText(s.field, MAX_FIELD_CHARS) && isText(s.whenKey, MAX_FIELD_CHARS)) {
      shapes.push({ kind: 'json', field: s.field, whenKey: s.whenKey });
    } else {
      return [];
    }
  }
  return shapes;
}

/**
 * The text of a tool result: strings, nested arrays and objects (Claude and Codex content blocks), bounded to 1 MiB.
 * @param {unknown} value @returns {string}
 */
export function flatten(value) {
  /** @type {string[]} */
  const parts = [];
  let size = 0;
  /** @param {unknown} v @param {number} depth @returns {void} */
  const walk = (v, depth) => {
    if (size >= MAX_FLATTEN_CHARS || depth > MAX_DEPTH || v === null || v === undefined) return;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      const s = String(v).slice(0, MAX_FLATTEN_CHARS - size);
      parts.push(s);
      size += s.length + 1;
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) walk(item, depth + 1);
      return;
    }
    if (typeof v === 'object') for (const item of Object.values(v)) walk(item, depth + 1);
  };
  walk(value, 0);
  return parts.join('\n').slice(0, MAX_FLATTEN_CHARS);
}

/**
 * Every object inside a result, including those inside JSON a string value holds.
 * @param {unknown} value @param {number} [depth] @returns {Generator<object>}
 */
function* objectsOf(value, depth = 0) {
  if (depth > MAX_DEPTH || value === null || value === undefined) return;
  if (typeof value === 'string') {
    const t = value.trim();
    if ((t.startsWith('{') || t.startsWith('[')) && t.length <= MAX_FLATTEN_CHARS) {
      try {
        yield* objectsOf(JSON.parse(t), depth + 1);
      } catch {
        // plain text
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) yield* objectsOf(item, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    yield value;
    for (const item of Object.values(value)) yield* objectsOf(item, depth + 1);
  }
}

/**
 * Every comment id the call's output shows that its input does not hold (a call that only read a comment names it).
 * Link shapes apply to the flattened result, json shapes to every object that has `whenKey` as its own key.
 * @param {{ toolInput: unknown, toolResult: unknown, shapes: Shape[] }} i @returns {string[]}
 */
function newCommentIds({ toolInput, toolResult, shapes }) {
  if (!Array.isArray(shapes) || shapes.length === 0) return [];
  const found = new Set();
  const text = flatten(toolResult);
  for (const s of shapes) {
    if (s.kind === 'link') {
      for (const m of text.matchAll(new RegExp(s.pattern, 'g'))) if (m[1]) found.add(m[1]);
    }
  }
  const jsonShapes = shapes.filter((s) => s.kind === 'json');
  if (jsonShapes.length > 0) {
    for (const obj of objectsOf(toolResult)) {
      for (const s of jsonShapes) {
        if (!Object.hasOwn(obj, s.whenKey) || !Object.hasOwn(obj, s.field)) continue;
        const v = Reflect.get(obj, s.field);
        if (typeof v === 'string' && v !== '') found.add(v);
        else if (typeof v === 'number' && Number.isFinite(v)) found.add(String(v));
      }
    }
  }
  const input = flatten(toolInput);
  return [...found].filter((id) => id.length <= MAX_ID_CHARS && !input.includes(id));
}

/**
 * The id of the one comment a tool call posted, or none (the single-post rule; see findPostedClaim for several).
 * @param {{ toolInput: unknown, toolResult: unknown, shapes: Shape[] }} i @returns {string[]}
 */
export function findPostedCommentIds(i) {
  const ids = newCommentIds(i);
  return ids.length === 1 ? ids : [];
}

// A command word is `/<word>` with the start of the text, whitespace, a quote or `=` before it and the end of the
// text, whitespace or a quote after it, so `/tmp/x` and `2>/dev/null` do not count.
const COMMAND_WORD = /(?:^|[\s'"=])\/([a-z0-9-]{1,64})(?=$|[\s'"])/g;

/**
 * What a call posted: one id with no digests (the single-post rule), or 2 to 20 ids with the SHA-256 digests of the
 * distinct command words in the call's input (the same string as the desk's command, without the slash). A call that
 * shows several ids and no command word, too many ids or too many words claims nothing.
 * @param {{ toolInput: unknown, toolResult: unknown, shapes: Shape[] }} i
 * @returns {{ ids: string[], commands: string[] | null } | null}
 */
export function findPostedClaim(i) {
  const ids = newCommentIds(i);
  if (ids.length === 1) return { ids, commands: null };
  if (ids.length < 2 || ids.length > MAX_IDS) return null;
  const words = new Set([...flatten(i.toolInput).matchAll(COMMAND_WORD)].map((m) => m[1]));
  if (words.size < 1 || words.size > MAX_COMMANDS) return null;
  const commands = [...words].map((w) => createHash('sha256').update(w, 'utf8').digest('hex'));
  return { ids, commands };
}

/**
 * @param {string[]} ids @param {string[] | null} [commands] @returns {string | null}
 */
export function postedLine(ids, commands = null) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_IDS) return null;
  if (!ids.every((id) => isText(id, MAX_ID_CHARS))) return null;
  if (commands === null) return `${PREFIX}${Buffer.from(JSON.stringify(ids), 'utf8').toString('base64')}`;
  if (!Array.isArray(commands) || commands.length < 1 || commands.length > MAX_COMMANDS) return null;
  if (!commands.every((c) => typeof c === 'string' && /^[0-9a-f]{64}$/.test(c))) return null;
  return `${PREFIX}${Buffer.from(JSON.stringify({ ids, commands }), 'utf8').toString('base64')}`;
}

/**
 * Write one `agentdesk: posted` line when the tool call posted comments it can claim. Never throws; never writes tool
 * output.
 * @param {{ toolInput: unknown, toolResult: unknown, env: NodeJS.ProcessEnv, write: (line: string) => void }} i
 */
export function reportPostedComments({ toolInput, toolResult, env, write }) {
  try {
    const shapes = parseShapes(env?.AGENTDESK_COMMENT_ID_SHAPES);
    const claim = findPostedClaim({ toolInput, toolResult, shapes });
    const line = claim && postedLine(claim.ids, claim.commands);
    if (line) write(line);
  } catch {
    // a hook never fails a tool call
  }
}
