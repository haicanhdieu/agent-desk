// Neutral activity line builder (knows no agent CLI). A plugin's activity mapper hands it ops without a seq;
// it assigns a monotonic seq, persists it in stateDir (the run volume, so it survives a resume), caps the text,
// splits into wire lines and returns `agentdesk: activity <base64 JSON>` strings for stdout.
// Replay: an op identical to one already emitted (same kind and id, same fields) keeps its seq, so the worker's
// src_seq guard ignores it; a changed op gets the next seq.
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const MAX_OPS_PER_LINE = 20;
export const MAX_BASE64_CHARS = 8000;
export const MAX_TEXT_CHARS = 200;
const PREFIX = 'agentdesk: activity ';
const STATE_FILE = 'activity-seq.json';

/** @typedef {{ kind: string, id: string, text?: string, status: string, seq?: number, [field: string]: unknown }} Op */
/** @typedef {{ next: number, ops: Record<string, { sig: string, seq: number }> }} State */

/**
 * Take an exclusive lock (an O_EXCL lock file) so two hook processes of one run do not read-modify-write the same
 * state file at once. Retries for up to `timeoutMs`; a lock file older than `staleMs` (its owner died) is removed.
 * Past the timeout the caller goes on without the lock: activity is best effort and must never block a hook.
 * @param {string} lockPath @param {{ timeoutMs?: number, staleMs?: number }} [options] @returns {() => void} release
 */
export function acquireLock(lockPath, { timeoutMs = 3000, staleMs = 10_000 } = {}) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      closeSync(openSync(lockPath, 'wx'));
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {
          // already gone
        }
      };
    } catch (err) {
      if (!(err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST')) return () => {};
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > staleMs) unlinkSync(lockPath);
      } catch {
        // the owner released it meanwhile
      }
      if (Date.now() >= deadline) return () => {};
      Atomics.wait(nap, 0, 0, 5 + Math.floor(Math.random() * 10));
    }
  }
}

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

/** Read the seq state, give each op its seq and save the state; call it under the state lock. @param {string} dir @param {string} file @param {Op[]} ops */
function stampOps(dir, file, ops) {
  const state = loadState(file);
  const result = ops.map((op) => {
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
  saveState(dir, file, state);
  return result;
}

/** @param {unknown} line */
const encode = (line) => Buffer.from(JSON.stringify(line), 'utf8').toString('base64');

/** @param {{ stateDir: string, caps?: Record<string, string> }} options */
export function createActivityLine({ stateDir, caps }) {
  const file = join(stateDir, STATE_FILE);
  return {
    /** @param {Op[]} ops @returns {string[]} */
    emit(ops) {
      const release = acquireLock(`${file}.lock`);
      let stamped;
      try {
        stamped = stampOps(stateDir, file, ops);
      } finally {
        release();
      }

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
