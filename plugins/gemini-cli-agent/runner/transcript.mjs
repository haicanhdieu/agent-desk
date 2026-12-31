#!/usr/bin/env node
// Gemini CLI transcript adapter: turns the CLI's session log (~/.gemini/tmp/<project>/chats/session-*.jsonl) into
// `agentdesk: transcript <base64>` and `agentdesk: usage <base64>` lines
// (docs/adr/0110-live-view-terminal-sse-transcript.md, docs/adr/0111-agents-models-prompts-usage.md). Plain ESM, no
// imports outside `node:*`. The log text is untrusted: it is only parsed as JSON and forwarded as data, never a shell or
// a path. Writes go only under AGENTDESK_STATE_DIR and to the status output.
// A message is written again under its id as it changes: a tool call is sent once it has ended, and ids already sent are
// remembered.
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
import { basename, join, relative, resolve, sep } from 'node:path';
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
const HEADER_MAX_BYTES = 64 * 1024;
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

/** A message's text: a string, or the `text` parts of a list (tool answers are other parts). */
const textOf = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.flatMap((p) => (isRecord(p) && typeof p.text === 'string' ? [p.text] : [])).join('\n')
      : '';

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

/** What the call was asked to do: the command, the file, or else its arguments. Never its description. */
function callText(call, cwd) {
  const args = isRecord(call.args) ? call.args : {};
  if (str(args.command)) return { text: str(args.command) };
  if (str(args.file_path)) return { text: shownPath(str(args.file_path), cwd) };
  return summary(JSON.stringify(args));
}

/** The text the model got back from a call. */
const answerOf = (call) =>
  (Array.isArray(call.result) ? call.result : [])
    .map((part) => {
      const response = isRecord(part) && isRecord(part.functionResponse) ? part.functionResponse.response : undefined;
      return isRecord(response) ? str(response.output) || str(response.error) : '';
    })
    .join('\n');

/** The screen text of a call: a string, or rows of styled cells. */
const screenText = (display) =>
  Array.isArray(display)
    ? display
        .map((row) => (Array.isArray(row) ? row.map((c) => (isRecord(c) ? str(c.text) : '')).join('') : ''))
        .join('\n')
    : str(display);

/** What one ended call shows under its line, if anything. */
function resultOf(call) {
  const display = call.resultDisplay;
  const shell = call.name === 'run_shell_command';
  const exit = shell ? /^Exit Code: (\d+)$/m.exec(answerOf(call)) : null;
  const failed = call.status !== 'success' || (exit !== null && exit[1] !== '0');
  if (!failed && isRecord(display) && typeof display.fileDiff === 'string') {
    const lines = display.fileDiff.replace(/\n$/, '').split('\n');
    const from = lines.findIndex((l) => l.startsWith('@@'));
    if (from >= 0) {
      return {
        ...preview(
          lines
            .slice(from)
            .filter((l) => !l.startsWith('\\'))
            .join('\n'),
        ),
        format: 'diff',
      };
    }
  }
  let text = screenText(display).trim() === '' ? '' : screenText(display);
  if (text === '' && failed) text = answerOf(call).trim() || 'Failed';
  // A subagent's screen data is an object; its answer is what it has to show.
  if (text === '' && call.name === 'invoke_agent') text = answerOf(call).trim();
  if (text === '' && shell) text = '(no output)';
  return text === '' ? undefined : { ...preview(text), ...(failed ? { failed: true } : {}) };
}

/**
 * One row of the session log to wire entries; a header, an update and an unknown record give [].
 * @param {unknown} row
 * @param {string} prefix the session id
 * @param {string | undefined} [cwd]
 * @returns {WireEntry[]}
 */
export function mapEntry(row, prefix, cwd) {
  if (!isRecord(row) || typeof row.id !== 'string' || (row.type !== 'user' && row.type !== 'gemini')) return [];
  const id = `${prefix}:${safeId(row.id)}`;
  const at = toAt(row.timestamp);
  const make = (entryId, rest) => ({ id: capId(entryId), ...(at ? { at } : {}), ...rest });
  const text = textOf(row.content);
  if (row.type === 'user') {
    const own = text.trim() !== '' && !text.startsWith('<session_context>') && text.trim() !== BLOCK_REASON;
    return own ? [make(id, { kind: 'user', text })] : [];
  }
  const entries = text.trim() === '' ? [] : [make(id, { kind: 'agent', text: text.trim() })];
  for (const call of Array.isArray(row.toolCalls) ? row.toolCalls : []) {
    if (!isRecord(call) || !['success', 'error', 'cancelled'].includes(str(call.status))) continue;
    const callId = capId(safeId(call.id));
    if (callId === '') continue;
    const callEntry = `${id}:${callId}`;
    const result = resultOf(call);
    entries.push(
      make(callEntry, {
        kind: 'tool',
        tool: (str(call.displayName) || str(call.name)).slice(0, TOOL_MAX),
        ...callText(call, cwd),
        call: callId,
      }),
    );
    if (result) entries.push(make(`${callEntry}:r`, { kind: 'result', ...result, call: callId }));
  }
  return entries;
}

/**
 * A model answer's token counts as one agent-neutral usage record (disjoint buckets). `input` includes the cached
 * tokens and `output` leaves the thoughts out. No cost, and Gemini reports no cache writes.
 * @param {unknown} row
 * @param {string} prefix the session id
 */
export function mapUsage(row, prefix) {
  if (!isRecord(row) || row.type !== 'gemini' || typeof row.id !== 'string' || !isRecord(row.tokens)) return undefined;
  const model = str(row.model);
  if (!/^[A-Za-z0-9._:/@-]{1,128}$/.test(model)) return undefined;
  const count = (k) => {
    const v = row.tokens[k];
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0;
  };
  const cached = count('cached');
  const usage = {
    id: capId(`${prefix}:${safeId(row.id)}`),
    model,
    inputTokens: Math.max(0, count('input') - cached) + count('tool'),
    outputTokens: count('output') + count('thoughts'),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    cacheWriteLongTokens: 0,
    reasoningTokens: count('thoughts'),
  };
  const fits = [usage.inputTokens, usage.outputTokens, cached].every((n) => n <= TOKENS_MAX);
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

/** The session id of the header line, or else the file name. */
function sessionPrefix(path) {
  const buf = Buffer.alloc(HEADER_MAX_BYTES);
  const fd = openSync(path, 'r');
  let header;
  try {
    const text = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0));
    header = JSON.parse(text.slice(0, text.indexOf('\n')));
  } catch {
    header = undefined;
  } finally {
    closeSync(fd);
  }
  const id = isRecord(header) ? str(header.sessionId) : '';
  return safeId(id || basename(path, '.jsonl')).slice(-64);
}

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

/**
 * Hook entry point: records input.transcript_path (a string under $HOME) and sends; never throws.
 * @param {unknown} input
 * @param {NodeJS.ProcessEnv} [env]
 */
export function transcriptStep(input, env = process.env) {
  try {
    if (!isRecord(input) || typeof input.transcript_path !== 'string') return;
    const { home, stateDir, out } = dirs(env);
    const path = resolve(input.transcript_path);
    if (!path.startsWith(resolve(home) + sep)) return;
    sendNew({ paths: [path], stateDir, out, cwd: str(input.cwd) || undefined });
  } catch {
    // The transcript step never changes the hook's result.
  }
}

/** The newest session-*.jsonl under ~/.gemini/tmp/<project>/chats, or none. */
function newestSessionFile(home) {
  const list = (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  const root = join(home, '.gemini', 'tmp');
  let best;
  let bestTime = -1;
  for (const project of list(root)) {
    const chats = join(root, project, 'chats');
    for (const name of list(chats)) {
      if (!name.startsWith('session-') || !name.endsWith('.jsonl')) continue;
      const file = join(chats, name);
      const time = statSync(file).mtimeMs;
      if (time > bestTime) {
        best = file;
        bestTime = time;
      }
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
