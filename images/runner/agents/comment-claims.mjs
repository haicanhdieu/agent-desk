// Neutral posted-comment id extractor (knows no agent CLI and no provider). A runner's after-tool hook hands it a
// tool call's input and result; with the shapes a code plugin declared (AGENTDESK_COMMENT_ID_SHAPES) it finds the id
// of the one comment the call posted and prints `agentdesk: posted <base64 JSON ids>`. It prints ids only, never tool
// output, and never throws: a hook must not fail a tool call.

const PREFIX = 'agentdesk: posted ';
const MAX_FLATTEN_CHARS = 1024 * 1024;
const MAX_DEPTH = 32;
const MAX_IDS = 20;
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
 * The id of the one comment a tool call posted, or none. Link shapes apply to the flattened result, json shapes to
 * every object that has `whenKey` as its own key. Ids found in the flattened input (a call that only read a comment)
 * are dropped; unless exactly one id remains, nothing is claimed.
 * @param {{ toolInput: unknown, toolResult: unknown, shapes: Shape[] }} i @returns {string[]}
 */
export function findPostedCommentIds({ toolInput, toolResult, shapes }) {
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
  const ids = [...found].filter((id) => id.length <= MAX_ID_CHARS && !input.includes(id));
  return ids.length === 1 ? ids : [];
}

/**
 * @param {string[]} ids @returns {string | null}
 */
export function postedLine(ids) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_IDS) return null;
  if (!ids.every((id) => isText(id, MAX_ID_CHARS))) return null;
  return `${PREFIX}${Buffer.from(JSON.stringify(ids), 'utf8').toString('base64')}`;
}

/**
 * Write one `agentdesk: posted` line when the tool call posted exactly one comment. Never throws; never writes tool
 * output.
 * @param {{ toolInput: unknown, toolResult: unknown, env: NodeJS.ProcessEnv, write: (line: string) => void }} i
 */
export function reportPostedComments({ toolInput, toolResult, env, write }) {
  try {
    const shapes = parseShapes(env?.AGENTDESK_COMMENT_ID_SHAPES);
    const line = postedLine(findPostedCommentIds({ toolInput, toolResult, shapes }));
    if (line) write(line);
  } catch {
    // a hook never fails a tool call
  }
}
