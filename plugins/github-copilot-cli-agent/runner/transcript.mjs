#!/usr/bin/env node
// GitHub Copilot CLI transcript adapter: turns the CLI's session log (~/.copilot/session-state/<id>/events.jsonl) into
// `agentdesk: transcript <base64>` and `agentdesk: usage <base64>` lines
// (docs/adr/0110-live-view-terminal-sse-transcript.md, docs/adr/0111-agents-models-prompts-usage.md). Plain ESM, no
// imports outside `node:*`. The log text is untrusted: it is only parsed as JSON and forwarded as data, never a shell or
// a path. Writes go only under AGENTDESK_STATE_DIR and to the status output.
// A call is sent when it starts and its result when it ends; ids already sent are remembered.
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The reason the hook gives for one more turn; the CLI logs it as a prompt, which no person wrote. */
export const BLOCK_REASON =
  'Before ending your turn, run `agentdesk-status done "<summary>"` if the task is complete, or `agentdesk-status needs_input "<the question>"` if you need an answer from the human. Then end your turn.';

const TEXT_MAX_BYTES = 8000;
const RESULT_MAX_BYTES = 4000;
const BASE64_MAX = 12000;
const USAGE_MAX_CHARS = 1000;
const SUMMARY_MAX = 200;
const TOOL_MAX = 64; // the host drops a line with a longer tool name or id
const ID_MAX = 128;
const TOKENS_MAX = 100_000_000;
const SENT_MAX = 2000;
const LOCK_STALE_MS = 30_000;
// The final flush runs after the last hook: it waits briefly for a hook holding the lock and reaps a lock left by a
// killed hook sooner, all well inside the entrypoint's 5 s timeout.
const FLUSH_WAIT_MS = 2500;
const FLUSH_STALE_MS = 2000;
const WAIT_STEP_MS = 50;
const STATE_VERSION = 1;

/** @typedef {{ id: string; at?: string; kind: 'user' | 'agent' | 'tool' | 'result'; text: string; tool?: string; truncated?: boolean; call?: string; failed?: boolean; format?: 'diff'; moreLines?: number }} WireEntry */

const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : '');
const safeId = (v) => str(v).replace(/[^A-Za-z0-9._:-]/g, '-');
/** An id as the host accepts it: its end, which is what tells two apart. */
const capId = (id) => id.slice(-ID_MAX);

const toAt = (ts) => {
  const ms = Date.parse(str(ts));
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
};

/** The start of an output, in whole lines, and how many lines follow it. */
function preview(text) {
  const lines = text.trimEnd().split('\n');
  let bytes = 0;
  let kept = 0;
  for (const line of lines) {
    bytes += Buffer.byteLength(line) + 1;
    if (kept > 0 && bytes > RESULT_MAX_BYTES) break;
    kept += 1;
  }
  const head = Buffer.from(lines.slice(0, kept).join('\n'));
  let end = Math.min(head.length, RESULT_MAX_BYTES);
  while (end < head.length && (head[end] & 0xc0) === 0x80) end -= 1;
  const moreLines = lines.length - kept;
  return {
    text: head.toString('utf8', 0, end),
    ...(moreLines > 0 || end < head.length ? { truncated: true } : {}),
    ...(moreLines > 0 ? { moreLines } : {}),
  };
}

function shownPath(path, cwd) {
  if (cwd === undefined || !path.startsWith('/')) return path;
  const rel = relative(cwd, path);
  return rel === '' || rel.startsWith('..') ? path : rel;
}

/** The start of an argument text; marked when cut, so the host drops a half-cut secret. */
const summary = (text) => ({
  text: text.slice(0, SUMMARY_MAX),
  ...(text.length > SUMMARY_MAX ? { truncated: true } : {}),
});

/** What the call was asked to do: the command, the file, the question or else its arguments. Never its description. */
function callText(args, cwd) {
  if (str(args.command)) return { text: str(args.command) };
  if (str(args.path)) return { text: shownPath(str(args.path), cwd) };
  if (str(args.message)) return { text: str(args.message) };
  if (str(args.name)) return { text: str(args.name) };
  const { description: _description, prompt: _prompt, ...rest } = args;
  return summary(JSON.stringify(rest));
}

/** What one ended call shows under its line, if anything. */
function resultOf(data) {
  const result = isRecord(data.result) ? data.result : {};
  const content = str(result.content);
  const shell = isRecord(data.shellExecution) ? data.shellExecution : undefined;
  const failed = data.success !== true || (shell !== undefined && shell.exitCode !== 0);
  if (!failed && Array.isArray(data.fileEdits)) {
    const lines = str(result.detailedContent).replace(/\n$/, '').split('\n');
    const from = lines.findIndex((l) => l.startsWith('@@'));
    if (from >= 0) {
      const hunks = lines.slice(from).filter((l) => !l.startsWith('\\'));
      return { ...preview(hunks.join('\n')), format: 'diff' };
    }
  }
  const properties = isRecord(data.toolTelemetry) ? data.toolTelemetry.properties : undefined;
  // The screen shows no file content for a read.
  if (!failed && isRecord(properties) && properties.command === 'view') return undefined;
  let text = shell ? content.replace(/\n?<shellId: \w+ completed with exit code -?\d+>\s*$/, '') : content;
  if (data.success !== true) text = (isRecord(data.error) && str(data.error.message)) || text || 'Failed';
  if (text.trim() === '') {
    if (!shell) return undefined;
    text = '(no output)';
  }
  return { ...preview(text), ...(failed ? { failed: true } : {}) };
}

/** A prompt the log holds as the user's but no person wrote: our hook's reason, or a notice of the CLI. */
const isPersonsPrompt = (text) =>
  text.trim() !== '' && text.trim() !== BLOCK_REASON && !text.startsWith('<system_notification>');

/**
 * One row of the session log to wire entries; an unknown record gives [].
 * @param {unknown} row
 * @param {string} prefix the session id
 * @param {string | undefined} [cwd]
 * @returns {WireEntry[]}
 */
export function mapEntry(row, prefix, cwd) {
  if (!isRecord(row) || typeof row.id !== 'string' || !isRecord(row.data)) return [];
  const { type, data } = row;
  const at = toAt(row.timestamp);
  const make = (id, rest) => ({ id: capId(`${prefix}:${id}`), ...(at ? { at } : {}), ...rest });
  const content = str(data.content);
  if (type === 'user.message') {
    return isPersonsPrompt(content) ? [make(safeId(row.id), { kind: 'user', text: content })] : [];
  }
  if (type === 'assistant.message') {
    return content.trim() === '' ? [] : [make(safeId(row.id), { kind: 'agent', text: content.trim() })];
  }
  const callId = capId(safeId(data.toolCallId));
  if (callId === '') return [];
  if (type === 'tool.execution_start') {
    const args = isRecord(data.arguments) ? data.arguments : {};
    return [
      make(callId, {
        kind: 'tool',
        tool: str(data.toolName).slice(0, TOOL_MAX),
        ...callText(args, cwd),
        call: callId,
      }),
    ];
  }
  if (type !== 'tool.execution_complete') return [];
  const result = resultOf(data);
  return result ? [make(`${callId}:r`, { kind: 'result', ...result, call: callId })] : [];
}

/**
 * One model call's token counts as one agent-neutral usage record (disjoint buckets). `inputTokens` includes the cached
 * tokens and `outputTokens` the reasoning. No cost: the log's number counts premium requests.
 * @param {unknown} row
 * @param {string} prefix the session id
 */
export function mapUsage(row, prefix) {
  if (!isRecord(row) || row.type !== 'session.usage_record' || !isRecord(row.data)) return undefined;
  const raw = row.data.usage;
  if (!isRecord(raw) || typeof raw.inputTokens !== 'number' || typeof raw.outputTokens !== 'number') return undefined;
  const model = str(raw.model);
  if (!/^[A-Za-z0-9._:/@-]{1,128}$/.test(model)) return undefined;
  const id = safeId((isRecord(raw.accounting) && str(raw.accounting.usageId)) || row.id);
  if (id === '') return undefined;
  const count = (k) => {
    const v = raw[k];
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0;
  };
  const read = count('cacheReadTokens');
  const write = count('cacheWriteTokens');
  const usage = {
    id: capId(`${prefix}:${id}`),
    model,
    inputTokens: Math.max(0, count('inputTokens') - read - write),
    outputTokens: count('outputTokens'),
    cacheReadTokens: read,
    cacheWriteTokens: write,
    cacheWriteLongTokens: 0,
    reasoningTokens: count('reasoningTokens'),
  };
  const fits = [usage.inputTokens, usage.outputTokens, read, write].every((n) => n <= TOKENS_MAX);
  return fits ? usage : undefined;
}

const base64 = (v) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');

/** One protocol line, its text cut until the line fits. */
function wireLine(entry) {
  let points = Array.from(entry.text);
  let cut = false;
  const fits = (text) =>
    Buffer.byteLength(text) <= TEXT_MAX_BYTES && base64({ ...entry, text, truncated: true }).length <= BASE64_MAX;
  while (!fits(points.join(''))) {
    points = points.slice(0, Math.floor(points.length * 0.9));
    cut = true;
  }
  return `agentdesk: transcript ${base64({ ...entry, text: points.join(''), ...(cut ? { truncated: true } : {}) })}`;
}

function usageLine(usage) {
  const body = base64(usage);
  return body.length > USAGE_MAX_CHARS ? undefined : `agentdesk: usage ${body}`;
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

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

function acquire(lock, waitMs, staleMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (tryAcquire(lock, staleMs)) return true;
    if (Date.now() >= deadline) return false;
    sleep(WAIT_STEP_MS);
  }
}

/** The complete new lines of one file from `offset`; a half-written last line waits for the next call. */
function readNew(path, offset) {
  const size = statSync(path).size;
  const from = offset > size ? 0 : offset; // a rewritten, shorter file starts over
  const buf = Buffer.alloc(size - from);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buf, 0, buf.length, from);
  } finally {
    closeSync(fd);
  }
  const end = buf.lastIndexOf(0x0a);
  if (end < 0) return { lines: [], offset: from };
  return { lines: buf.subarray(0, end).toString('utf8').split('\n'), offset: from + end + 1 };
}

/** The log sits in a folder named by its session id. */
const sessionPrefix = (path) => safeId(basename(dirname(path))).slice(-64);

const stateFileOf = (stateDir) => join(stateDir, 'transcript.json');

function readState(stateDir) {
  try {
    const parsed = JSON.parse(readFileSync(stateFileOf(stateDir), 'utf8'));
    if (isRecord(parsed) && parsed.version === STATE_VERSION && isRecord(parsed.files)) {
      return { files: parsed.files, sent: Array.isArray(parsed.sent) ? parsed.sent : [] };
    }
  } catch {
    // no saved state yet
  }
  return { files: {}, sent: [] };
}

/**
 * Sends what was appended to each known session file since the last call; returns the number of lines written.
 * @param {{ paths: string[]; stateDir: string; out: string; cwd?: string; waitMs?: number; staleMs?: number }} args
 * @returns {number}
 */
export function sendNew({ paths, stateDir, out, cwd, waitMs = 0, staleMs = LOCK_STALE_MS }) {
  mkdirSync(stateDir, { recursive: true });
  const lock = join(stateDir, 'transcript.lock');
  if (!acquire(lock, waitMs, staleMs)) return 0;
  try {
    const { files, sent } = readState(stateDir);
    const known = new Set(sent);
    let written = 0;
    for (const path of paths) files[path] ??= 0;
    for (const [path, offset] of Object.entries(files)) {
      try {
        const read = readNew(path, typeof offset === 'number' && offset >= 0 ? offset : 0);
        const prefix = sessionPrefix(path);
        const wire = [];
        const keys = [];
        const add = (key, line) => {
          if (!line || known.has(key)) return;
          known.add(key);
          keys.push(key);
          wire.push(line);
        };
        for (const line of read.lines) {
          let row;
          try {
            row = JSON.parse(line);
          } catch {
            continue;
          }
          for (const e of mapEntry(row, prefix, cwd)) add(e.id, wireLine(e));
          const usage = mapUsage(row, prefix);
          if (usage) add(`usage:${usage.id}`, usageLine(usage));
        }
        if (wire.length > 0) appendFileSync(out, `${wire.join('\n')}\n`);
        written += wire.length;
        sent.push(...keys);
        files[path] = read.offset;
      } catch {
        // A missing or unreadable file, or an unwritable output: its offset stays, so the next call retries.
      }
    }
    const tmp = `${stateFileOf(stateDir)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: STATE_VERSION, files, sent: sent.slice(-SENT_MAX) }));
    renameSync(tmp, stateFileOf(stateDir));
    return written;
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      // Already gone.
    }
  }
}

const dirs = (env) => {
  const home = env.HOME || '/home/runner';
  return {
    home,
    stateDir: env.AGENTDESK_STATE_DIR || join(home, '.agentdesk'),
    out: env.AGENTDESK_STATUS_OUT || '/proc/1/fd/1',
  };
};

const sessionLog = (home, id) => join(home, '.copilot', 'session-state', id, 'events.jsonl');

/**
 * Hook entry point: records the session log (input.transcript_path under $HOME, else the one of input.session_id) and
 * sends; never throws.
 * @param {unknown} input
 * @param {NodeJS.ProcessEnv} [env]
 */
export function transcriptStep(input, env = process.env) {
  try {
    if (!isRecord(input)) return;
    const { home, stateDir, out } = dirs(env);
    const named = str(input.transcript_path);
    // A subagent's session id is its own and has no log; its entries are in the run's.
    const id = input.agent_id === undefined ? str(input.session_id) : '';
    let paths = [];
    if (named) paths = [resolve(named)];
    else if (/^[A-Za-z0-9-]{1,64}$/.test(id) && existsSync(sessionLog(home, id))) paths = [sessionLog(home, id)];
    if (paths.some((p) => !p.startsWith(resolve(home) + sep))) return;
    sendNew({ paths, stateDir, out, cwd: str(input.cwd) || undefined });
  } catch {
    // The transcript step never changes the hook's result.
  }
}

/** The most recently written session log, or none. */
function newestSessionFile(home) {
  let ids;
  try {
    ids = readdirSync(join(home, '.copilot', 'session-state'));
  } catch {
    return [];
  }
  let best;
  let bestTime = -1;
  for (const id of ids) {
    const file = sessionLog(home, id);
    if (!existsSync(file)) continue;
    const time = statSync(file).mtimeMs;
    if (time > bestTime) {
      best = file;
      bestTime = time;
    }
  }
  return best ? [best] : [];
}

/** `flush`: sends every recorded path plus the newest session file, from the repository folder. Never throws. */
function flush() {
  try {
    const { home, stateDir, out } = dirs(process.env);
    const paths = newestSessionFile(home);
    sendNew({ paths, stateDir, out, cwd: process.cwd(), waitMs: FLUSH_WAIT_MS, staleMs: FLUSH_STALE_MS });
  } catch {
    // Best effort.
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'flush') flush();
  process.exit(0);
}
