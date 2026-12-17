#!/usr/bin/env node
// OpenCode transcript adapter: turns the CLI's session export (`opencode session export <id>`; the sessions live in the
// CLI's SQLite store, there is no log file to tail) into `agentdesk: transcript <base64>` lines
// (docs/adr/0110-live-view-terminal-sse-transcript.md). Plain ESM, no imports outside `node:*`. The export text is
// untrusted: it is only parsed as JSON and forwarded as data, never a shell or a path. Session ids reach argv only when
// they are plain ids. Writes go only under AGENTDESK_STATE_DIR and to the status output.
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEXT_MAX_BYTES = 8000;
const BASE64_MAX = 12000;
const TOOL_SUMMARY_MAX = 200;
const LOCK_STALE_MS = 30_000;
// The final flush waits briefly for a concurrent flush and reaps a lock left by a killed one sooner, all well inside the
// entrypoint's timeout (5 s for the first flush, 15 s for the final one). Resends are safe: the store dedupes by entry id.
const FLUSH_WAIT_MS = 1500;
const FLUSH_STALE_MS = 2000;
const WAIT_STEP_MS = 50;
// The whole listing + exports of one flush must fit the entrypoint's limit (it sends nothing if killed): 5 s with the
// default 3 s budget, 15 s with the final flush's 10 s budget (AGENTDESK_FLUSH_BUDGET_MS). A standalone call starts its
// own server from the ~270 MB binary: measured 0.15-0.4 s warm on linux-arm64 (CLI 2.4.1), so the budget leaves room for
// a cold start (plus the lock wait, still under the limit) and each call's timeout is whatever is left of it.
const CLI_BUDGET_MS = 3000;
const MAX_SESSIONS = 20;
// Child (subagent) sessions the plugin saw by event: the CLI's list has top-level sessions only. Exported for usage only.
const MAX_EXTRA_SESSIONS = 200;
// The detached flush the plugin starts (AGENTDESK_FLUSH_BUDGET_MS) has no entrypoint limit, so it may spend longer on many sessions.
const LIVE_BUDGET_MAX_MS = 60_000;
/** @returns {number} */
const liveBudget = () => {
  const n = Number(process.env.AGENTDESK_FLUSH_BUDGET_MS);
  return Number.isFinite(n) && n > CLI_BUDGET_MS ? Math.min(n, LIVE_BUDGET_MAX_MS) : CLI_BUDGET_MS;
};
// Entry ids and usage ids are capped apart: a long run of entries must not push usage ids out (they would be re-sent).
const MAX_SENT_IDS = 5000;
const PREFIX = 'agentdesk: transcript ';
const USAGE_PREFIX = 'agentdesk: usage ';
const USAGE_BASE64_MAX = 1000;
// Usage ids share the `sent` list with entry ids; this keeps the two kinds apart.
const USAGE_SENT = 'usage:';
const STATE_VERSION = 1;
const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** @typedef {{ id: string; at?: string; kind: 'user' | 'agent' | 'tool' | 'notice'; text: string; tool?: string; truncated?: boolean }} WireEntry */

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {unknown} ms @returns {string | undefined} */
const toAt = (ms) => (typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined);

/** @param {string} id @returns {string} an entry id prefix: the characters an entry id may hold */
export const sessionPrefix = (id) => id.replace(/[^A-Za-z0-9._:-]/g, '-').slice(-64);

/**
 * The rows of one export: the messages of the whole-JSON `{ info, messages }` document the CLI prints (verified against
 * CLI 2.4.1). Anything else gives [].
 * @param {string} text
 * @returns {unknown[]}
 */
export function rowsOf(text) {
  try {
    const whole = JSON.parse(text);
    if (isRecord(whole) && Array.isArray(whole.messages)) return whole.messages;
  } catch {
    // Not JSON.
  }
  return [];
}

/** @param {unknown} part a tool part: { type: 'tool', id, name, state: { status, input, ... } } @returns {{ text: string; cut: boolean }} */
const toolText = (part) => {
  const input = isRecord(part) && isRecord(part.state) ? part.state.input : undefined;
  if (input === undefined) return { text: '', cut: false };
  /** @param {string} whole */
  const capped = (whole) => ({ text: whole.slice(0, TOOL_SUMMARY_MAX), cut: whole.length > TOOL_SUMMARY_MAX });
  if (isRecord(input) && typeof input.command === 'string') return capped(input.command);
  try {
    return capped(JSON.stringify(input) ?? '');
  } catch {
    return { text: '', cut: false };
  }
};

/**
 * One export row to wire entries; unknown shapes give []. A user message is one row; an assistant message is sent once it
 * has completed: its text parts are one agent row, each tool part a tool row. Reasoning and idle markers are skipped.
 * @param {unknown} row
 * @param {string} sessionId
 * @returns {WireEntry[]}
 */
export function mapEntry(row, sessionId) {
  if (!isRecord(row) || typeof row.id !== 'string' || row.id === '') return [];
  const prefix = sessionPrefix(sessionId);
  const time = isRecord(row.time) ? row.time : {};
  const at = toAt(time.created);
  /** @param {string} suffix @param {Omit<WireEntry, 'id' | 'at'>} rest @returns {WireEntry} */
  const make = (suffix, rest) => ({ id: `${prefix}:${row.id}${suffix}`, ...(at ? { at } : {}), ...rest });

  if (row.type === 'user') {
    return typeof row.text === 'string' && row.text.trim() !== '' ? [make('', { kind: 'user', text: row.text })] : [];
  }
  if (row.type === 'assistant' && time.completed !== undefined && Array.isArray(row.content)) {
    const parts = row.content.filter(isRecord);
    const text = parts
      .filter((p) => p.type === 'text' && typeof p.text === 'string')
      .map((p) => /** @type {string} */ (p.text))
      .join('\n');
    /** @type {WireEntry[]} */
    const entries = text.trim() === '' ? [] : [make('', { kind: 'agent', text })];
    parts.forEach((p, i) => {
      if (p.type === 'tool' && typeof p.name === 'string' && p.name !== '') {
        const { text: summary, cut } = toolText(p);
        entries.push(
          make(`:${i}`, {
            kind: 'tool',
            tool: p.name.slice(0, 64),
            text: summary,
            ...(cut ? { truncated: true } : {}),
          }),
        );
      }
    });
    return entries;
  }
  return [];
}

/** @typedef {{ id: string; model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; cacheWriteLongTokens: number; reasoningTokens: number }} UsageWire */

const USAGE_TOKENS_MAX = 100_000_000;

/** @param {unknown} v @returns {v is number} */
const isCount = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/**
 * A completed assistant message to one agent-neutral usage record (disjoint buckets), or undefined when it has no model
 * or no usable, non-zero tokens. OpenCode reports `tokens.input` without the cached and cache-written tokens, and
 * `tokens.output` without `tokens.reasoning`, so reasoning is added back into the output total (and kept as the subset).
 * The id is the session id plus the message id, so a repeated export gives the same id.
 * @param {unknown} row
 * @param {string} sessionId
 * @returns {UsageWire | undefined}
 */
export function mapUsage(row, sessionId) {
  if (!isRecord(row) || row.type !== 'assistant' || typeof row.id !== 'string' || row.id === '') return undefined;
  if (!isRecord(row.time) || row.time.completed === undefined) return undefined;
  const model = isRecord(row.model) && typeof row.model.id === 'string' ? row.model.id : '';
  // The worker rejects a model the usage contract does not accept (1..128 chars of this set).
  if (model === '' || model.length > 128 || !/^[A-Za-z0-9._:/@-]+$/.test(model) || !isRecord(row.tokens)) {
    return undefined;
  }
  const t = row.tokens;
  const cache = isRecord(t.cache) ? t.cache : {};
  const optional = (/** @type {unknown} */ v) => (v === undefined ? 0 : v);
  const parts = [t.input, t.output, optional(t.reasoning), optional(cache.read), optional(cache.write)];
  if (!parts.every(isCount)) return undefined;
  const [input, output, reasoning, cacheRead, cacheWrite] = /** @type {number[]} */ (parts);
  if (input + output + reasoning + cacheRead + cacheWrite === 0) return undefined;
  // The worker drops a row outside the usage contract (id charset and length, 100,000,000 per bucket), so skip it here
  // instead of marking it as sent.
  const id = `${sessionPrefix(sessionId)}:${row.id}`;
  if (id.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(id)) return undefined;
  if (input > USAGE_TOKENS_MAX || cacheRead > USAGE_TOKENS_MAX || cacheWrite > USAGE_TOKENS_MAX) return undefined;
  if (output + reasoning > USAGE_TOKENS_MAX) return undefined;
  return {
    id,
    model,
    inputTokens: input,
    outputTokens: output + reasoning,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    cacheWriteLongTokens: 0,
    reasoningTokens: reasoning,
  };
}

/**
 * One protocol line: `agentdesk: usage <base64(JSON)>`; undefined when the body is over 1000 chars.
 * @param {UsageWire} u
 * @returns {string | undefined}
 */
export function usageLine(u) {
  const body = Buffer.from(JSON.stringify(u), 'utf8').toString('base64');
  return body.length > USAGE_BASE64_MAX ? undefined : `${USAGE_PREFIX}${body}`;
}

/**
 * Cuts text to at most 8000 UTF-8 bytes on a code point boundary, and so that `encode(text)` (the base64 body of the
 * whole line) is at most 12000 chars.
 * @param {string} text
 * @param {(text: string) => string} encode
 * @returns {{ text: string; truncated: boolean }}
 */
export function fitText(text, encode) {
  const points = Array.from(text);
  let bytes = 0;
  let count = 0;
  for (const p of points) {
    const size = Buffer.byteLength(p);
    if (bytes + size > TEXT_MAX_BYTES) break;
    bytes += size;
    count += 1;
  }
  const head = (/** @type {number} */ n) => points.slice(0, n).join('');
  if (encode(head(count)).length > BASE64_MAX) {
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (encode(head(mid)).length <= BASE64_MAX) lo = mid;
      else hi = mid - 1;
    }
    count = lo;
  }
  return { text: head(count), truncated: count < points.length };
}

/** One protocol line: `agentdesk: transcript <base64(JSON)>`. @param {WireEntry} entry @returns {string} */
export function wireLine(entry) {
  // Measured with `truncated: true` so the final line, which may add it, cannot exceed the limit.
  const encode = (/** @type {string} */ t) =>
    Buffer.from(JSON.stringify({ ...entry, text: t, truncated: true }), 'utf8').toString('base64');
  const fit = fitText(entry.text, encode);
  const final = { ...entry, text: fit.text, ...(fit.truncated ? { truncated: true } : {}) };
  return `${PREFIX}${Buffer.from(JSON.stringify(final), 'utf8').toString('base64')}`;
}

/** @param {string} stateDir */
const stateFileOf = (stateDir) => join(stateDir, 'transcript.json');

/** @param {string} stateDir @returns {string[]} the entry ids already sent */
function readSent(stateDir) {
  try {
    const parsed = JSON.parse(readFileSync(stateFileOf(stateDir), 'utf8'));
    return isRecord(parsed) && parsed.version === STATE_VERSION && Array.isArray(parsed.sent)
      ? parsed.sent.filter((/** @type {unknown} */ s) => typeof s === 'string')
      : [];
  } catch {
    return [];
  }
}

/** @param {number} ms */
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** @param {string} lock @param {number} staleMs @returns {boolean} */
function tryAcquire(lock, staleMs) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      closeSync(openSync(lock, 'wx'));
      return true;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs <= staleMs) return false;
        unlinkSync(lock);
      } catch {
        // The holder released it, or it cannot be inspected: try once more, then give up.
      }
    }
  }
  return false;
}

/** @param {string} lock @param {number} waitMs @param {number} staleMs @returns {boolean} */
function acquire(lock, waitMs, staleMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (tryAcquire(lock, staleMs)) return true;
    if (Date.now() >= deadline) return false;
    sleep(WAIT_STEP_MS);
  }
}

/**
 * Sends the entries of the given exports that were not sent before; holds the lock; returns the number of lines written.
 * An export marked `usageOnly` (a subagent session) sends usage lines only, never its prompts and replies.
 * `outcome.locked` is set when the lock was held, so the exports were handled and not dropped.
 * @param {{ exports: { id: string; text: string; usageOnly?: boolean }[]; stateDir: string; out: string; waitMs?: number; staleMs?: number; outcome?: { locked: boolean } }} args
 * @returns {number}
 */
export function sendAll({ exports, stateDir, out, waitMs = 0, staleMs = LOCK_STALE_MS, outcome }) {
  mkdirSync(stateDir, { recursive: true });
  const lock = join(stateDir, 'transcript.lock');
  if (!acquire(lock, waitMs, staleMs)) return 0;
  if (outcome) outcome.locked = true;
  try {
    const sent = readSent(stateDir);
    const known = new Set(sent);
    /** @type {string[]} */
    const wire = [];
    /** @type {string[]} */
    const fresh = [];
    for (const { id, text, usageOnly } of exports) {
      for (const row of rowsOf(text)) {
        for (const entry of usageOnly ? [] : mapEntry(row, id)) {
          if (known.has(entry.id)) continue;
          known.add(entry.id);
          fresh.push(entry.id);
          wire.push(wireLine(entry));
        }
        const u = mapUsage(row, id);
        const line = u && !known.has(USAGE_SENT + u.id) ? usageLine(u) : undefined;
        if (u && line) {
          known.add(USAGE_SENT + u.id);
          fresh.push(USAGE_SENT + u.id);
          wire.push(line);
        }
      }
    }
    if (wire.length > 0) {
      appendFileSync(out, `${wire.join('\n')}\n`);
      const tmp = `${stateFileOf(stateDir)}.${process.pid}.tmp`;
      const all = [...sent, ...fresh];
      const kept = [
        ...all.filter((id) => !id.startsWith(USAGE_SENT)).slice(-MAX_SENT_IDS),
        ...all.filter((id) => id.startsWith(USAGE_SENT)).slice(-MAX_SENT_IDS),
      ];
      writeFileSync(tmp, JSON.stringify({ version: STATE_VERSION, sent: kept }));
      renameSync(tmp, stateFileOf(stateDir));
    }
    return wire.length;
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      // Already gone.
    }
  }
}

/** One session's export. @param {{ id: string; text: string; stateDir: string; out: string }} args @returns {number} */
export const sendExport = ({ id, text, stateDir, out }) => sendAll({ exports: [{ id, text }], stateDir, out });

/** @param {string[]} args @param {number} timeoutMs @returns {string} the CLI's stdout; throws on a failure or a timeout */
const cli = (args, timeoutMs) =>
  execFileSync('opencode', args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 16 * 1024 * 1024,
  });

/**
 * The plain ids of the CLI's session list: `session list --format json` prints an array of { id, updated, created,
 * projectId, directory } (verified against CLI 2.4.1), newest first.
 * @param {string} text
 * @returns {string[]}
 */
function sessionIds(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  /** @type {string[]} */
  const ids = [];
  for (const s of parsed) {
    if (isRecord(s) && typeof s.id === 'string' && PLAIN_ID.test(s.id)) ids.push(s.id);
  }
  return ids.slice(0, MAX_SESSIONS);
}

/** @param {string} stateDir */
const extraFileOf = (stateDir) => join(stateDir, 'sessions.json');
/** @param {string} stateDir */
const cursorFileOf = (stateDir) => join(stateDir, 'sessions-cursor.json');

/**
 * The child session ids the plugin recorded (`sessions.json`, { version, ids }), plain ids only: they reach argv.
 * @param {string} stateDir
 * @returns {string[]}
 */
export function readExtraIds(stateDir) {
  try {
    const parsed = JSON.parse(readFileSync(extraFileOf(stateDir), 'utf8'));
    if (!isRecord(parsed) || parsed.version !== STATE_VERSION || !Array.isArray(parsed.ids)) return [];
    return parsed.ids.filter((/** @type {unknown} */ s) => typeof s === 'string' && PLAIN_ID.test(s));
  } catch {
    return [];
  }
}

/**
 * The ids the plugin recorded as finished (`sessions.json` `done`: their job ended), plain ids only.
 * @param {string} stateDir
 * @returns {string[]}
 */
export function readDoneIds(stateDir) {
  try {
    const parsed = JSON.parse(readFileSync(extraFileOf(stateDir), 'utf8'));
    if (!isRecord(parsed) || parsed.version !== STATE_VERSION || !Array.isArray(parsed.done)) return [];
    return parsed.done.filter((/** @type {unknown} */ s) => typeof s === 'string' && PLAIN_ID.test(s));
  } catch {
    return [];
  }
}

/** @param {string} stateDir @returns {{ next: number; drained: string[] }} */
function readCursor(stateDir) {
  try {
    const parsed = JSON.parse(readFileSync(cursorFileOf(stateDir), 'utf8'));
    if (!isRecord(parsed)) return { next: 0, drained: [] };
    return {
      next: isCount(parsed.next) ? parsed.next : 0,
      drained: Array.isArray(parsed.drained)
        ? parsed.drained.filter((/** @type {unknown} */ s) => typeof s === 'string' && PLAIN_ID.test(s))
        : [],
    };
  } catch {
    return { next: 0, drained: [] };
  }
}

/**
 * Lists and exports the CLI's sessions within one time budget: each call gets what is left of it, and the exports stop
 * when it is spent. A session that cannot be exported does not hide the others; a failed list throws. `extraIds` are
 * sessions the list does not show (subagents): exported after the listed ones, marked `usageOnly`, starting at
 * `extraStart` so a short budget does not starve the same ones every flush; `stats.extraTried` counts the attempts and
 * `stats.extraDone` lists the ids exported. With extras, the listed sessions get at most half of the budget, so many
 * listed sessions cannot use it all.
 * @param {{ run: (args: string[], timeoutMs: number) => string; budgetMs: number; extraIds?: string[]; extraStart?: number; stats?: { extraTried: number; extraDone?: string[] } }} args
 * @returns {{ id: string; text: string; usageOnly?: boolean }[]}
 */
export function collectExports({ run, budgetMs, extraIds = [], extraStart = 0, stats }) {
  const started = Date.now();
  const deadline = started + budgetMs;
  const left = () => Math.max(1, deadline - Date.now());
  /** @type {{ id: string; text: string; usageOnly?: boolean }[]} */
  const exports = [];
  const listed = sessionIds(run(['session', 'list', '--standalone', '--format', 'json'], left()));
  const extras = extraIds.filter((id) => PLAIN_ID.test(id) && !listed.includes(id)).slice(-MAX_EXTRA_SESSIONS);
  const listedDeadline = extras.length > 0 ? started + budgetMs / 2 : deadline;
  for (const id of listed) {
    if (Date.now() >= listedDeadline) break;
    try {
      exports.push({
        id,
        text: run(
          ['session', 'export', '--standalone', id],
          Math.min(left(), Math.max(1, listedDeadline - Date.now())),
        ),
      });
    } catch {
      // One session that cannot be exported does not hide the others.
    }
  }
  for (let n = 0; n < extras.length; n += 1) {
    if (Date.now() >= deadline) break;
    const id = extras[(extraStart + n) % extras.length];
    if (stats) stats.extraTried += 1;
    try {
      exports.push({ id, text: run(['session', 'export', '--standalone', id], left()), usageOnly: true });
      stats?.extraDone?.push(id);
    } catch {
      // A child that cannot be exported does not hide the others.
    }
  }
  return exports;
}

/** `flush`: exports the CLI's sessions and sends the new rows. Never throws. @param {number} budgetMs */
function flush(budgetMs) {
  try {
    const home = process.env.HOME || '/home/runner';
    const stateDir = process.env.AGENTDESK_STATE_DIR || join(home, '.agentdesk');
    const out = process.env.AGENTDESK_STATUS_OUT || '/proc/1/fd/1';
    const cursor = readCursor(stateDir);
    // A child whose job ended and that an earlier flush drained is not exported again (each export starts a CLI server).
    // `done` is read before the exports, so a drained child was exported after its job ended.
    const done = new Set(readDoneIds(stateDir));
    // A drained id that is no longer done ran again (resumed): it is exported again.
    const drained = new Set(cursor.drained.filter((id) => done.has(id)));
    /** @type {{ extraTried: number; extraDone: string[] }} */
    const stats = { extraTried: 0, extraDone: [] };
    const exports = collectExports({
      run: cli,
      budgetMs,
      extraIds: readExtraIds(stateDir).filter((id) => !drained.has(id)),
      extraStart: cursor.next,
      stats,
    });
    const outcome = { locked: false };
    sendAll({ exports, stateDir, out, waitMs: FLUSH_WAIT_MS, staleMs: FLUSH_STALE_MS, outcome });
    if (outcome.locked && stats.extraTried > 0) {
      for (const id of stats.extraDone) if (done.has(id)) drained.add(id);
      try {
        writeFileSync(
          cursorFileOf(stateDir),
          JSON.stringify({
            next: cursor.next + stats.extraTried,
            drained: [...drained].slice(-MAX_EXTRA_SESSIONS * 5),
          }),
        );
      } catch {
        // The next flush starts at the same place.
      }
    }
  } catch {
    // Best effort.
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'flush') flush(liveBudget());
  process.exit(0);
}
