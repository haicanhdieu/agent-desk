// Neutral activity line builder (knows no agent CLI). A plugin's activity mapper hands it ops without a seq;
// it assigns a monotonic seq, persists it in stateDir (the run volume, so it survives a resume), caps the text,
// splits into wire lines and returns `agentdesk: activity <base64 JSON>` strings for stdout.
// Replay: an op identical to one already emitted (same kind and id, same fields) keeps its seq, so the worker's
// src_seq guard ignores it; a changed op gets the next seq.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_OPS_PER_LINE = 20;
export const MAX_BASE64_CHARS = 8000;
export const MAX_TEXT_CHARS = 200;
const PREFIX = 'agentdesk: activity ';
const STATE_FILE = 'activity-seq.json';

/** @typedef {{ kind: string, id: string, text?: string, status: string, seq?: number, [field: string]: unknown }} Op */
/** @typedef {{ next: number, ops: Record<string, { sig: string, seq: number }> }} State */

/** @param {string} file @returns {State} */
function loadState(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed && typeof parsed.next === 'number' && parsed.ops && typeof parsed.ops === 'object') return parsed;
  } catch {
    // missing or unreadable state starts fresh
  }
  return { next: 0, ops: {} };
}

/** @param {string} dir @param {string} file @param {State} state */
function saveState(dir, file, state) {
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state));
  renameSync(tmp, file);
}

/** @param {string | undefined} text @returns {string | undefined} */
function cut(text) {
  if (typeof text !== 'string' || text.length <= MAX_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_TEXT_CHARS - 1)}…`;
}

/** @param {unknown} line */
const encode = (line) => Buffer.from(JSON.stringify(line), 'utf8').toString('base64');

/** @param {{ stateDir: string, caps?: Record<string, string> }} options */
export function createActivityLine({ stateDir, caps }) {
  const file = join(stateDir, STATE_FILE);
  return {
    /** @param {Op[]} ops @returns {string[]} */
    emit(ops) {
      const state = loadState(file);
      const stamped = ops.map((op) => {
        const base = { ...op, text: cut(op.text) };
        delete base.seq;
        const key = `${base.kind}:${base.id}`;
        const sig = JSON.stringify(base);
        const known = state.ops[key];
        if (known && known.sig === sig) return { ...base, seq: known.seq };
        state.next += 1;
        state.ops[key] = { sig, seq: state.next };
        return { ...base, seq: state.next };
      });
      saveState(stateDir, file, state);

      /** @type {string[]} */
      const lines = [];
      /** @type {Op[]} */
      let current = [];
      /** @param {Op[]} chunk */
      const wrap = (chunk) => (lines.length === 0 && caps ? { v: 1, caps, ops: chunk } : { v: 1, ops: chunk });
      for (const op of stamped) {
        /** @type {Op[]} */
        const next = [...current, op];
        if (current.length > 0 && (next.length > MAX_OPS_PER_LINE || encode(wrap(next)).length > MAX_BASE64_CHARS)) {
          lines.push(encode(wrap(current)));
          current = [op];
        } else {
          current = next;
        }
      }
      if (current.length > 0 || (lines.length === 0 && caps)) lines.push(encode(wrap(current)));
      return lines.map((b64) => `${PREFIX}${b64}`);
    },
  };
}

// The observed action is one line per 2 s: true when `now` is far enough from the last emitted time.
/** @param {number} now @param {number | null | undefined} lastAt @param {number} [minMs] */
export function throttle(now, lastAt, minMs = 2000) {
  if (lastAt === null || lastAt === undefined) return true;
  return now - lastAt >= minMs;
}
