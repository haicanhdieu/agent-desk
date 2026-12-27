#!/usr/bin/env node
// Codex transcript adapter: turns Codex's JSONL session log (rollout-*.jsonl under $CODEX_HOME/sessions) into
// `agentdesk: transcript <base64>` lines (docs/adr/0110-live-view-terminal-sse-transcript.md). Plain ESM, no imports
// outside `node:*`. The log text is untrusted: it is only parsed as JSON and forwarded as data, never a shell or a path.
// Writes go only under AGENTDESK_STATE_DIR and to the status output.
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

const TEXT_MAX_BYTES = 8000;
const BASE64_MAX = 12000;
const OTHER_TOOL_SUMMARY_MAX = 200;
// A result is a preview of what the CLI prints under the call, not a copy of the output.
const RESULT_MAX_BYTES = 4000;
// The first line of a session file holds the CLI's instructions to the model too (about 20 KB).
const FIRST_LINE_MAX_BYTES = 1024 * 1024;
const LOCK_STALE_MS = 30_000;
// The final flush runs after the last hook: it waits briefly for a hook holding the lock and reaps a lock left by a
// killed hook sooner, all well inside the entrypoint's 5 s timeout. Resends are safe: the store dedupes by entry id.
const FLUSH_WAIT_MS = 2500;
const FLUSH_STALE_MS = 2000;
const WAIT_STEP_MS = 50;
const PREFIX = 'agentdesk: transcript ';
const STATE_VERSION = 1;

/** @typedef {{ id: string; at?: string; kind: 'user' | 'agent' | 'tool' | 'result' | 'notice'; text: string; tool?: string; truncated?: boolean; call?: string; parent?: string; failed?: boolean; format?: 'diff'; moreLines?: number; note?: string }} WireEntry */
/** What the first line of a session file says about it. `parent`: set for a subagent's file, whose entries hang under the call of that id. @typedef {{ id?: string; cwd?: string; parent?: string }} Session */

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {unknown} ts @returns {string | undefined} */
const toAt = (ts) => {
  if (typeof ts !== 'string') return undefined;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
};

/**
 * The id prefix of a session file: its session id (the uuid at the end of the file name), reduced to the characters an
 * entry id may hold.
 * @param {string} path
 * @returns {string}
 */
export const sessionPrefix = (path) => {
  const name = basename(path).replace(/\.jsonl$/, '');
  const uuid = /[0-9A-Za-z]{8}(?:-[0-9A-Za-z]{4}){3}-[0-9A-Za-z]{12}$/.exec(name);
  return (uuid ? uuid[0] : name).replace(/[^A-Za-z0-9._:-]/g, '-').slice(-64);
};

/** @param {unknown} blocks @param {string} type @returns {string} */
const textOf = (blocks, type) =>
  Array.isArray(blocks)
    ? blocks
        .filter(
          (b) =>
            isRecord(b) && typeof b.type === 'string' && b.type.toLowerCase() === type && typeof b.text === 'string',
        )
        .map((b) => /** @type {string} */ (/** @type {Record<string, unknown>} */ (b).text))
        .join('\n')
    : '';

/** @param {unknown} v @returns {string} */
const str = (v) => (typeof v === 'string' ? v : '');

/** @param {unknown} v @returns {v is number} */
const isCount = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** @param {unknown} v @returns {string | undefined} a call id reduced to the characters the wire takes */
const callId = (v) => (typeof v === 'string' && v !== '' ? v.replace(/[^A-Za-z0-9._:-]/g, '-').slice(-128) : undefined);

// Terminal control sequences: CSI (colours, cursor moves), OSC (titles, links) and the two-character escapes.
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;

/**
 * Output as a terminal would leave it: no control sequences, and of a line redrawn with carriage returns only the last
 * drawing.
 * @param {string} text
 * @returns {string}
 */
export const plainOutput = (text) =>
  text
    .replace(ANSI, '')
    .replace(/\r+\n/g, '\n')
    .split('\n')
    .map((line) => line.slice(line.lastIndexOf('\r') + 1))
    .join('\n');

/**
 * The start of an output, in whole lines, and how many lines follow it. A first line that is too long on its own is cut
 * inside, on a character boundary.
 * @param {string} text
 * @returns {{ text: string; truncated?: true; moreLines?: number }}
 */
export function preview(text) {
  const lines = text.trimEnd().split('\n');
  let bytes = 0;
  let kept = 0;
  for (const line of lines) {
    bytes += Buffer.byteLength(line) + 1;
    if (kept > 0 && bytes > RESULT_MAX_BYTES) break;
    kept += 1;
  }
  const [first = ''] = lines;
  if (Buffer.byteLength(first) > RESULT_MAX_BYTES) {
    const bytesOf = Buffer.from(first);
    let end = RESULT_MAX_BYTES;
    while (/** @type {number} */ (bytesOf[end] & 0xc0) === 0x80) end -= 1;
    const rest = lines.length - 1;
    return { text: bytesOf.toString('utf8', 0, end), truncated: true, ...(rest > 0 ? { moreLines: rest } : {}) };
  }
  if (kept === lines.length) return { text: lines.join('\n') };
  return { text: lines.slice(0, kept).join('\n'), truncated: true, moreLines: lines.length - kept };
}

/** @param {unknown} command an argv array or a string @returns {string} the command as the CLI prints it: without the shell that runs it */
const commandText = (command) => {
  if (!Array.isArray(command)) return str(command);
  const argv = command.filter((c) => typeof c === 'string');
  return argv.length === 3 && /^-\w*c$/.test(argv[1] ?? '') ? /** @type {string} */ (argv[2]) : argv.join(' ');
};

/** @param {unknown} d the log's `{ secs, nanos }` @returns {string | undefined} "12ms", "1.16s", "1m 02s" */
function elapsed(d) {
  if (!isRecord(d) || typeof d.secs !== 'number' || typeof d.nanos !== 'number') return undefined;
  const ms = d.secs * 1000 + Math.floor(d.nanos / 1e6);
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const secs = Math.floor(ms / 1000);
  return `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, '0')}s`;
}

/** @param {number} ms @returns {string} how long a turn took: "<1s", "2s", "1m 05s", "1h 02m 03s" */
function workedFor(ms) {
  const secs = Math.floor(ms / 1000);
  if (secs < 1) return '<1s';
  const two = (/** @type {number} */ n) => String(n).padStart(2, '0');
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ${two(secs % 60)}s`;
  return `${Math.floor(secs / 3600)}h ${two(Math.floor((secs % 3600) / 60))}m ${two(secs % 60)}s`;
}

/** @param {string} path @param {string | undefined} cwd @returns {string} the path as the CLI prints it: relative inside the working directory */
function shownPath(path, cwd) {
  if (cwd === undefined || !path.startsWith('/')) return path;
  const rel = relative(cwd, path);
  return rel === '' || rel.startsWith('..') ? path : rel;
}

/** @param {unknown} change one file of a `FileChange` item @returns {{ verb: string; hunks: string; added: number; removed: number } | undefined} */
function fileChange(change) {
  if (!isRecord(change)) return undefined;
  if (change.type === 'update') {
    const lines = str(change.unified_diff).replace(/\n$/, '').split('\n');
    const from = lines.findIndex((l) => l.startsWith('@@'));
    const kept = from < 0 ? [] : lines.slice(from).filter((l) => !l.startsWith('\\'));
    return {
      verb: 'Edited',
      hunks: kept.join('\n'),
      added: kept.filter((l) => l.startsWith('+')).length,
      removed: kept.filter((l) => l.startsWith('-')).length,
    };
  }
  if (change.type !== 'add' && change.type !== 'delete') return undefined;
  const content = str(change.content).replace(/\n$/, '');
  const lines = content === '' ? [] : content.split('\n');
  const add = change.type === 'add';
  const mark = add ? '+' : '-';
  const header = add ? `@@ -0,0 +1,${lines.length} @@` : `@@ -1,${lines.length} +0,0 @@`;
  return {
    verb: add ? 'Added' : 'Deleted',
    hunks: lines.length === 0 ? '' : [header, ...lines.map((l) => mark + l)].join('\n'),
    added: add ? lines.length : 0,
    removed: add ? 0 : lines.length,
  };
}

/** @typedef {Omit<WireEntry, 'id' | 'at' | 'parent' | 'call'>} Drawn what one line of the CLI's transcript view holds */
/** @typedef {{ call?: string; tool: Drawn; result?: Drawn }} DrawnCall */

/** @param {Record<string, unknown>} item @param {string | undefined} cwd @returns {DrawnCall | undefined} */
function fileChangeCall(item, cwd) {
  const files = Object.entries(isRecord(item.changes) ? item.changes : {})
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([path, change]) => {
      const c = fileChange(change);
      const to = isRecord(change) ? str(change.move_path) : '';
      const shown = shownPath(path, cwd) + (to === '' ? '' : ` → ${shownPath(to, cwd)}`);
      return c ? [{ ...c, label: `${shown} (+${c.added} -${c.removed})` }] : [];
    });
  const [first] = files;
  if (!first) return undefined;
  const sum = (/** @type {'added' | 'removed'} */ k) => files.reduce((n, f) => n + f[k], 0);
  const one = files.length === 1;
  const diff = one ? first.hunks : files.map((f) => `└ ${f.label}${f.hunks === '' ? '' : `\n${f.hunks}`}`).join('\n\n');
  /** @type {Drawn | undefined} */
  const result =
    item.status === 'completed'
      ? diff === ''
        ? undefined
        : { kind: 'result', ...preview(diff), format: 'diff' }
      : {
          kind: 'result',
          ...preview(plainOutput(str(item.stderr) || str(item.stdout) || 'Not applied')),
          failed: true,
        };
  return {
    tool: {
      kind: 'tool',
      tool: `• ${one ? first.verb : 'Edited'}`,
      text: one ? first.label : `${files.length} files (+${sum('added')} -${sum('removed')})`,
    },
    ...(result ? { result } : {}),
  };
}

/** @param {string} text @returns {Pick<WireEntry, 'text' | 'truncated'>} */
const summary = (text) => ({
  text: text.slice(0, OTHER_TOOL_SUMMARY_MAX),
  ...(text.length > OTHER_TOOL_SUMMARY_MAX ? { truncated: true } : {}),
});

/**
 * A call as the CLI's transcript view draws it, or undefined for an item it draws nothing for.
 * @param {Record<string, unknown>} item
 * @param {string | undefined} cwd
 * @returns {DrawnCall | undefined}
 */
function drawnCall(item, cwd) {
  switch (item.type) {
    case 'CommandExecution': {
      const output = plainOutput(str(item.aggregated_output));
      const ok = item.exit_code === 0;
      const took = elapsed(item.duration);
      const mark = ok ? '✓' : `✗${isCount(item.exit_code) ? ` (${item.exit_code})` : ''}`;
      return {
        tool: { kind: 'tool', tool: '$', text: commandText(item.command) },
        result: {
          kind: 'result',
          ...preview(output.trim() === '' ? '(no output)' : output),
          ...(ok ? {} : { failed: true }),
          note: took === undefined ? mark : `${mark} • ${took}`,
        },
      };
    }
    case 'FileChange':
      return fileChangeCall(item, cwd);
    case 'SubAgentActivity':
      if (item.kind !== 'started') return undefined;
      return {
        // The subagent's own session file has this id: its entries name it as their parent.
        call: callId(item.agent_thread_id),
        tool: { kind: 'tool', tool: '• Started', text: `\`${str(item.agent_path)}\`` },
      };
    case 'McpToolCall': {
      const name = [str(item.server), str(item.tool)].filter((n) => n !== '').join('.');
      const failed = item.status === 'failed' || isRecord(item.error);
      const output = plainOutput(
        isRecord(item.error)
          ? str(item.error.message)
          : textOf(isRecord(item.result) ? item.result.content : undefined, 'text'),
      );
      return {
        tool: { kind: 'tool', tool: '• Called', ...summary(`${name}(${JSON.stringify(item.arguments ?? {})})`) },
        ...(output.trim() === ''
          ? {}
          : { result: { kind: 'result', ...preview(output), ...(failed ? { failed: true } : {}) } }),
      };
    }
    case 'WebSearch':
      return { tool: { kind: 'tool', tool: '• Searched the web', ...summary(str(item.query)) } };
    case 'ImageView':
      return { tool: { kind: 'tool', tool: '• Viewed Image', text: shownPath(str(item.path), cwd) } };
    default:
      return undefined;
  }
}

/**
 * Codex log row (one parsed JSONL line) to wire entries; unknown shapes give []. Everything comes from the event_msg
 * rows: `item_completed` is one finished item of the conversation, the way the CLI draws it. The response_item rows
 * repeat it in the model's own form (a command can be a script around the call) and also carry instructions, so they are
 * skipped.
 * @param {unknown} row
 * @param {string} prefix id prefix of the session file
 * @param {Session} [session]
 * @returns {WireEntry[]}
 */
export function mapEntry(row, prefix, session = {}) {
  if (!isRecord(row) || !isRecord(row.payload) || !Number.isInteger(row.ordinal)) return [];
  if (row.type !== 'event_msg') return [];
  const payload = row.payload;
  // A subagent started with its parent's history has the parent's rows copied into its file.
  if (typeof payload.thread_id === 'string' && session.id !== undefined && payload.thread_id !== session.id) return [];
  const at = toAt(row.timestamp);
  const id = `${prefix}:${row.ordinal}`;
  /** @param {string} entryId @param {Omit<WireEntry, 'id' | 'at' | 'parent'>} rest @returns {WireEntry} */
  const make = (entryId, rest) => ({
    id: entryId,
    ...(at ? { at } : {}),
    ...rest,
    ...(session.parent ? { parent: session.parent } : {}),
  });

  if (payload.type === 'task_complete') {
    const error = isRecord(payload.error) ? str(payload.error.message).trim() : '';
    return [
      ...(error === '' ? [] : [make(`${id}:e`, { kind: 'notice', text: `■ ${error}` })]),
      ...(isCount(payload.duration_ms)
        ? [make(id, { kind: 'notice', text: `Worked for ${workedFor(payload.duration_ms)}` })]
        : []),
    ];
  }
  if (payload.type === 'turn_aborted') return [make(id, { kind: 'notice', text: '■ Conversation interrupted' })];
  if (payload.type !== 'item_completed' || !isRecord(payload.item)) return [];

  const item = payload.item;
  if (item.type === 'UserMessage' || item.type === 'AgentMessage') {
    const text = textOf(item.content, 'text');
    return text.trim() === '' ? [] : [make(id, { kind: item.type === 'UserMessage' ? 'user' : 'agent', text })];
  }
  if (item.type === 'SubAgentActivity' && item.kind === 'completed') {
    return [make(id, { kind: 'notice', text: `• Completed \`${str(item.agent_path)}\`` })];
  }
  if (item.type === 'CollabAgentToolCall' && item.tool === 'wait') {
    return [make(id, { kind: 'notice', text: '• Waited' })];
  }
  if (item.type === 'ContextCompaction') return [make(id, { kind: 'notice', text: '• Context compacted' })];
  const drawn = drawnCall(item, session.cwd);
  if (!drawn) return [];
  const call = drawn.call ?? callId(item.id);
  return [
    make(id, { ...drawn.tool, ...(call ? { call } : {}) }),
    ...(drawn.result ? [make(`${id}:r`, { ...drawn.result, ...(call ? { call } : {}) })] : []),
  ];
}

/** @param {unknown} row @returns {Session | undefined} what a session file's first line says about it */
export function sessionOf(row) {
  if (!isRecord(row) || row.type !== 'session_meta' || !isRecord(row.payload)) return undefined;
  const meta = row.payload;
  const id = callId(meta.id);
  const subagent = meta.thread_source === 'subagent' || typeof meta.parent_thread_id === 'string';
  return {
    ...(id ? { id } : {}),
    ...(typeof meta.cwd === 'string' ? { cwd: meta.cwd } : {}),
    ...(subagent && id ? { parent: id } : {}),
  };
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
    // Quote- and newline-heavy text grows when JSON-encoded: find the longest prefix that fits.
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

/**
 * One protocol line: `agentdesk: transcript <base64(JSON)>`.
 * @param {WireEntry} entry
 * @returns {string}
 */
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

/** @typedef {{ offset: number; session?: Session }} FileState */

/** @param {string} path @returns {Session | undefined} what the first line of a session file says about it */
function sessionAt(path) {
  const buf = Buffer.alloc(FIRST_LINE_MAX_BYTES);
  const fd = openSync(path, 'r');
  try {
    const text = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0));
    return sessionOf(JSON.parse(text.slice(0, text.indexOf('\n'))));
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** @param {string} stateDir @returns {Record<string, FileState>} */
function readState(stateDir) {
  try {
    const parsed = JSON.parse(readFileSync(stateFileOf(stateDir), 'utf8'));
    const files = isRecord(parsed) && parsed.version === STATE_VERSION && isRecord(parsed.files) ? parsed.files : {};
    /** @type {Record<string, FileState>} */
    const result = {};
    for (const [path, v] of Object.entries(files)) {
      const session = isRecord(v) && isRecord(v.session) ? /** @type {Session} */ (v.session) : undefined;
      result[path] = {
        offset: isRecord(v) && typeof v.offset === 'number' && v.offset >= 0 ? v.offset : 0,
        ...(session ? { session } : {}),
      };
    }
    return result;
  } catch {
    return {};
  }
}

/** @param {number} ms */
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * @param {string} lock
 * @param {number} waitMs how long to keep trying while a fresh lock is held
 * @param {number} staleMs age after which a lock is taken over
 * @returns {boolean} true when the lock is held by the caller
 */
function acquire(lock, waitMs, staleMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (tryAcquire(lock, staleMs)) return true;
    if (Date.now() >= deadline) return false;
    sleep(WAIT_STEP_MS);
  }
}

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

/**
 * Reads the complete new lines of one file from `offset`.
 * @param {string} path
 * @param {number} offset
 * @returns {{ lines: string[]; offset: number }}
 */
function readNew(path, offset) {
  const size = statSync(path).size;
  const from = offset > size ? 0 : offset; // a replaced, shorter file starts over
  const length = size - from;
  if (length === 0) return { lines: [], offset: from };
  const buf = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buf, 0, length, from);
  } finally {
    closeSync(fd);
  }
  const end = buf.lastIndexOf(0x0a);
  if (end < 0) return { lines: [], offset: from };
  return { lines: buf.subarray(0, end).toString('utf8').split('\n'), offset: from + end + 1 };
}

/**
 * Sends entries appended since the saved offset of each path; holds the lock; returns the number of lines written.
 * @param {{ paths: string[]; stateDir: string; out: string; waitMs?: number; staleMs?: number }} args
 * @returns {number}
 */
export function sendNew({ paths, stateDir, out, waitMs = 0, staleMs = LOCK_STALE_MS }) {
  mkdirSync(stateDir, { recursive: true });
  const lock = join(stateDir, 'transcript.lock');
  if (!acquire(lock, waitMs, staleMs)) return 0;
  try {
    const files = readState(stateDir);
    for (const p of paths) files[p] ??= { offset: 0 };
    let written = 0;
    for (const [path, state] of Object.entries(files)) {
      try {
        const { lines, offset } = readNew(path, state.offset);
        const prefix = sessionPrefix(path);
        // A state file from before sessions were kept has read past the first line already.
        let session = state.session ?? (state.offset > 0 && lines.length > 0 ? sessionAt(path) : undefined);
        /** @type {string[]} */
        const wire = [];
        for (const line of lines) {
          let row;
          try {
            row = JSON.parse(line);
          } catch {
            continue;
          }
          // Only the first: a file that starts with its parent's history repeats the parent's line.
          session ??= sessionOf(row);
          for (const e of mapEntry(row, prefix, session)) wire.push(wireLine(e));
        }
        if (wire.length > 0) appendFileSync(out, `${wire.join('\n')}\n`);
        written += wire.length;
        state.offset = offset;
        if (session) state.session = session;
      } catch {
        // A missing or unreadable file, or an unwritable output: its offset stays, so the next call retries.
      }
    }
    const tmp = `${stateFileOf(stateDir)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: STATE_VERSION, files }));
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

/** @param {NodeJS.ProcessEnv} env */
const dirs = (env) => {
  const home = env.HOME || '/home/runner';
  return {
    home,
    codexHome: env.CODEX_HOME || join(home, '.codex'),
    stateDir: env.AGENTDESK_STATE_DIR || join(home, '.agentdesk'),
    out: env.AGENTDESK_STATUS_OUT || '/proc/1/fd/1',
  };
};

/**
 * Hook entry point: records input.transcript_path, and a subagent's own input.agent_transcript_path (strings under
 * $HOME), and sends; never throws.
 * @param {unknown} input
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {void}
 */
export function transcriptStep(input, env = process.env) {
  try {
    if (!isRecord(input)) return;
    const { home, stateDir, out } = dirs(env);
    const paths = [input.transcript_path, input.agent_transcript_path]
      .flatMap((p) => (typeof p === 'string' ? [resolve(p)] : []))
      .filter((p) => p.startsWith(resolve(home) + sep));
    if (paths.length > 0) sendNew({ paths, stateDir, out });
  } catch {
    // The transcript step never changes the hook's result.
  }
}

/** The newest rollout-*.jsonl under $CODEX_HOME/sessions (year/month/day folders), or none. @param {string} codexHome @returns {string[]} */
function newestSessionFile(codexHome) {
  /** @type {string | undefined} */
  let best;
  let bestTime = -1;
  /** @param {string} dir @param {number} depth */
  const walk = (dir, depth) => {
    let names;
    try {
      names = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of names) {
      const full = join(dir, entry.name);
      if (entry.isDirectory() && depth < 4) walk(full, depth + 1);
      else if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) {
        const mtime = statSync(full).mtimeMs;
        if (mtime > bestTime) {
          best = full;
          bestTime = mtime;
        }
      }
    }
  };
  walk(join(codexHome, 'sessions'), 0);
  return best ? [best] : [];
}

/** `flush`: sends every recorded path plus the newest session file. Never throws. */
function flush() {
  try {
    const { codexHome, stateDir, out } = dirs(process.env);
    sendNew({ paths: newestSessionFile(codexHome), stateDir, out, waitMs: FLUSH_WAIT_MS, staleMs: FLUSH_STALE_MS });
  } catch {
    // Best effort.
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'flush') flush();
  process.exit(0);
}
