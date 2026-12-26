#!/usr/bin/env node
// Claude Code transcript adapter: turns Claude's JSONL session log into `agentdesk: transcript <base64>` lines
// (docs/adr/0110-live-view-terminal-sse-transcript.md). Plain ESM, no imports outside `node:*`.
// The log text is untrusted: it is only parsed as JSON and forwarded as data, never a shell or a path.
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
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEXT_MAX_BYTES = 8000;
const BASE64_MAX = 12000;
const OTHER_TOOL_SUMMARY_MAX = 200;
// A result is a preview of what the CLI prints under the call, not a copy of the output.
const RESULT_MAX_BYTES = 4000;
const LOCK_STALE_MS = 30_000;
// The final flush runs after the last hook: it waits briefly for a hook holding the lock and reaps a lock left by a
// killed hook sooner, all well inside the entrypoint's 5 s timeout. Resends are safe: the store dedupes by entry id.
const FLUSH_WAIT_MS = 2500;
const FLUSH_STALE_MS = 2000;
const WAIT_STEP_MS = 50;
const PREFIX = 'agentdesk: transcript ';
const USAGE_PREFIX = 'agentdesk: usage ';
const USAGE_BASE64_MAX = 1000;
const STATE_VERSION = 2;

/** @typedef {{ id: string; at?: string; kind: 'user' | 'agent' | 'tool' | 'result' | 'notice'; text: string; tool?: string; truncated?: boolean; call?: string; parent?: string; failed?: boolean; format?: 'diff'; moreLines?: number }} WireEntry */

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @typedef {{ id: string; model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; cacheWriteLongTokens: number }} UsageWire */

/** @param {unknown} ts @returns {string | undefined} */
const toAt = (ts) => {
  if (typeof ts !== 'string') return undefined;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
};

/** @param {unknown} v @returns {string} */
const str = (v) => (typeof v === 'string' ? v : '');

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
 * The start of an output, in whole lines, and how many lines follow it. A first line that is too long on its own is
 * left to `wireLine`, which cuts inside it.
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
  if (kept === lines.length) return { text: lines.join('\n') };
  return { text: lines.slice(0, kept).join('\n'), truncated: true, moreLines: lines.length - kept };
}

/** @param {number} n @param {string} one @returns {string} */
const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** @param {number} ms @returns {string} 4000 -> "4s", 3723000 -> "1h 2m 3s" */
export function duration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return [...(h > 0 ? [`${h}h`] : []), ...(h > 0 || m > 0 ? [`${m}m`] : []), `${total % 60}s`].join(' ');
}

/** @param {string} path @param {unknown} cwd @returns {string} the path as the CLI prints it: relative inside the working directory */
function shownPath(path, cwd) {
  if (typeof cwd !== 'string' || !path.startsWith('/')) return path;
  const rel = relative(cwd, path);
  return rel === '' || rel.startsWith('..') ? path : rel;
}

/** Calls the CLI draws nothing for. */
const HIDDEN_TOOLS = new Set(['ToolSearch']);
/** Tools the CLI prints under another name. */
const TOOL_NAMES = new Map([
  ['Edit', 'Update'],
  ['MultiEdit', 'Update'],
  ['Task', 'Agent'],
  ['WebFetch', 'Fetch'],
  ['WebSearch', 'Web Search'],
  ['Grep', 'Search'],
  ['Glob', 'Search'],
  ['TaskStop', 'Stop Task'],
]);

/**
 * A tool call as the CLI prints it: its name and what goes in the parentheses.
 * @param {string} name
 * @param {Record<string, unknown>} input
 * @param {unknown} cwd
 * @returns {{ tool: string; text: string; truncated?: true }}
 */
function toolCall(name, input, cwd) {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  const tool = (mcp ? `${mcp[1]} - ${mcp[2]} (MCP)` : (TOOL_NAMES.get(name) ?? name)).slice(0, 64);
  switch (name) {
    case 'Bash':
      return { tool, text: str(input.command) };
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'Read':
      return { tool, text: shownPath(str(input.file_path), cwd) };
    case 'Agent':
    case 'Task':
      return { tool, text: str(input.description) };
    case 'Skill':
      return { tool, text: `/${str(input.skill)}` };
    case 'TaskStop':
      return { tool, text: '' };
    default: {
      const whole = Object.entries(input)
        .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
        .join(', ');
      return {
        tool,
        text: whole.slice(0, OTHER_TOOL_SUMMARY_MAX),
        ...(whole.length > OTHER_TOOL_SUMMARY_MAX ? { truncated: /** @type {const} */ (true) } : {}),
      };
    }
  }
}

/** @param {unknown} patch the log's `structuredPatch` @returns {{ hunks: string; added: number; removed: number }} */
function hunksOf(patch) {
  const out = [];
  let added = 0;
  let removed = 0;
  for (const h of Array.isArray(patch) ? patch : []) {
    if (!isRecord(h) || !Array.isArray(h.lines)) continue;
    const lines = h.lines.filter((l) => typeof l === 'string' && !l.startsWith('\\'));
    out.push(
      `@@ -${Number(h.oldStart)},${Number(h.oldLines)} +${Number(h.newStart)},${Number(h.newLines)} @@`,
      ...lines,
    );
    added += lines.filter((l) => l.startsWith('+')).length;
    removed += lines.filter((l) => l.startsWith('-')).length;
  }
  return { hunks: out.join('\n'), added, removed };
}

/** @param {string} content @returns {string[]} the lines of a file, without the empty one after a final line break */
const linesOf = (content) => content.replace(/\n$/, '').split('\n');

/**
 * What the CLI prints under a call, from the log's structured result (`toolUseResult`) when its shape is known, else from
 * the text the model got.
 * @param {Record<string, unknown>} block a `tool_result` block
 * @param {unknown} result the entry's `toolUseResult`
 * @returns {{ text: string; failed?: true; format?: 'diff'; truncated?: true; moreLines?: number } | undefined} undefined for a call that is not drawn
 */
function toolResult(block, result) {
  const content = plainOutput(typeof block.content === 'string' ? block.content : textOf(block.content));
  if (block.is_error === true) {
    const text = content.replace(/^<tool_use_error>|<\/tool_use_error>$/g, '').trim();
    return { ...preview(/^error\b/i.test(text) ? text : `Error: ${text}`), failed: true };
  }
  if (isRecord(result)) {
    if (Array.isArray(result.matches) && 'total_deferred_tools' in result) return undefined; // ToolSearch
    if (typeof result.display === 'string' && result.display !== '') return preview(plainOutput(result.display));
    if (result.status === 'async_launched') return { text: 'Backgrounded agent' };
    if (typeof result.agentId === 'string' && isCount(result.totalDurationMs)) {
      const parts = [
        count(isCount(result.totalToolUseCount) ? result.totalToolUseCount : 0, 'tool use'),
        ...(isCount(result.totalTokens) ? [`${result.totalTokens} tokens`] : []),
        duration(result.totalDurationMs),
      ];
      return { text: `Done (${parts.join(' · ')})` };
    }
    if (typeof result.backgroundTaskId === 'string') return { text: 'Running in the background' };
    if (typeof result.commandName === 'string') return { text: 'Loaded skill' };
    if (isRecord(result.file) && typeof result.file.content === 'string') {
      return { text: `Read ${count(linesOf(result.file.content).length, 'line')}` };
    }
    if (result.type === 'create' && typeof result.content === 'string') {
      const lines = linesOf(result.content);
      const head = `Wrote ${count(lines.length, 'line')}\n@@ -1,${lines.length} +1,${lines.length} @@`;
      return { ...preview([head, ...lines.map((l) => ` ${l}`)].join('\n')), format: 'diff' };
    }
    if (Array.isArray(result.structuredPatch)) {
      const { hunks, added, removed } = hunksOf(result.structuredPatch);
      const said = [
        ...(added > 0 ? [`added ${count(added, 'line')}`] : []),
        ...(removed > 0 ? [`removed ${count(removed, 'line')}`] : []),
      ].join(', ');
      const summary = said === '' ? 'No changes' : said.charAt(0).toUpperCase() + said.slice(1);
      return { ...preview(hunks === '' ? summary : `${summary}\n${hunks}`), format: 'diff' };
    }
    if (typeof result.stdout === 'string') {
      const text = plainOutput([result.stdout.trimEnd(), str(result.stderr)].filter((t) => t !== '').join('\n'));
      return text.trim() === '' ? { text: '(No output)' } : preview(text);
    }
  }
  const text = content.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  return text === '' ? { text: '(No output)' } : preview(text);
}

/** @param {unknown} blocks @returns {string} */
const textOf = (blocks) =>
  Array.isArray(blocks)
    ? blocks
        .filter((b) => isRecord(b) && b.type === 'text' && typeof b.text === 'string')
        .map((b) => /** @type {string} */ (/** @type {Record<string, unknown>} */ (b).text))
        .join('\n')
    : '';

/** @param {string} text @param {string} name @returns {string | undefined} what the first `<name>` tag of the text holds */
function tag(text, name) {
  const from = text.indexOf(`<${name}>`);
  const to = text.indexOf(`</${name}>`, from);
  return from < 0 || to < 0 ? undefined : text.slice(from + name.length + 2, to);
}

/**
 * A `user` row of the log, or a message sent while the agent worked: what a person typed, or something Claude Code wrote
 * there itself (a finished background task, a slash command, a local command's output), as the CLI draws it.
 * @param {string} text
 * @returns {Pick<WireEntry, 'kind' | 'text' | 'truncated' | 'moreLines'>[]}
 */
function userText(text) {
  const start = text.trimStart();
  if (start === '') return [];
  if (start.startsWith('<task-notification>')) {
    const summary = tag(start, 'summary')?.trim();
    const ms = Number(tag(start, 'duration_ms'));
    if (!summary) return [];
    return [{ kind: 'notice', text: `● ${summary}${ms > 0 ? ` · ${duration(ms)}` : ''}` }];
  }
  if (/^<command-(?:name|message)>/.test(start)) {
    const name = tag(start, 'command-name')?.trim();
    if (name) return [{ kind: 'user', text: `${name} ${tag(start, 'command-args') ?? ''}`.trim() }];
  }
  if (start.startsWith('<bash-input>')) return [{ kind: 'user', text: `! ${tag(start, 'bash-input') ?? ''}` }];
  if (/^<(?:local-command|bash)-std(?:out|err)>/.test(start)) {
    const output = ['local-command-stdout', 'local-command-stderr', 'bash-stdout', 'bash-stderr']
      .map((name) => tag(start, name) ?? '')
      .filter((t) => t.trim() !== '')
      .join('\n');
    return output === '' ? [] : [{ kind: 'result', ...preview(plainOutput(output)) }];
  }
  if (/^\[Request interrupted by user[^\]]*\]$/.test(start.trim())) return [{ kind: 'notice', text: '⎿ Interrupted' }];
  return [{ kind: 'user', text }];
}

/**
 * Claude log entry (one parsed JSONL line) to wire entries; unknown shapes give [].
 * @param {unknown} entry
 * @param {string} [parent] the call that started the subagent whose log this is
 * @returns {WireEntry[]}
 */
export function mapEntry(entry, parent) {
  if (!isRecord(entry) || typeof entry.uuid !== 'string' || entry.uuid === '') return [];
  const uuid = entry.uuid;
  const at = toAt(entry.timestamp);
  /** @param {number} n @param {Omit<WireEntry, 'id' | 'at' | 'parent'>} rest @returns {WireEntry} */
  const make = (n, rest) => ({ id: `${uuid}:${n}`, ...(at ? { at } : {}), ...rest, ...(parent ? { parent } : {}) });
  const message = isRecord(entry.message) ? entry.message : undefined;
  const content = message?.content;

  if (entry.type === 'system') {
    if (entry.subtype === 'compact_boundary') return [make(0, { kind: 'notice', text: 'Conversation compacted' })];
    if (entry.subtype === 'turn_duration' && isCount(entry.durationMs)) {
      return [make(0, { kind: 'notice', text: `✻ Worked for ${duration(entry.durationMs)}` })];
    }
    return [];
  }
  if (entry.type === 'attachment') {
    // A message typed, or a task that finished, while the agent was working: it is only logged this way.
    const queued =
      isRecord(entry.attachment) && entry.attachment.type === 'queued_command' ? entry.attachment : undefined;
    if (!queued || queued.isMeta === true) return [];
    return userText(typeof queued.prompt === 'string' ? queued.prompt : textOf(queued.prompt)).map((e, n) =>
      make(n, e),
    );
  }
  if (entry.type === 'user') {
    if (entry.isMeta === true || entry.isCompactSummary === true) return [];
    /** @type {WireEntry[]} */
    const results = [];
    (Array.isArray(content) ? content : []).forEach((block, n) => {
      if (!isRecord(block) || block.type !== 'tool_result') return;
      const call = callId(block.tool_use_id);
      const result = toolResult(block, entry.toolUseResult);
      if (result) results.push(make(n, { kind: 'result', ...(call ? { call } : {}), ...result }));
    });
    if (results.length > 0) return results;
    return userText(typeof content === 'string' ? content : textOf(content)).map((e, n) => make(n, e));
  }
  if (entry.type === 'assistant') {
    if (!Array.isArray(content)) return [];
    if (entry.isApiErrorMessage === true) {
      const text = textOf(content);
      return text.trim() === '' ? [] : [make(0, { kind: 'notice', text })];
    }
    /** @type {WireEntry[]} */
    const result = [];
    content.forEach((block, n) => {
      if (!isRecord(block)) return;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        result.push(make(n, { kind: 'agent', text: block.text }));
      } else if (block.type === 'tool_use' && typeof block.name === 'string' && block.name !== '') {
        if (HIDDEN_TOOLS.has(block.name)) return;
        const call = callId(block.id);
        result.push(
          make(n, {
            kind: 'tool',
            ...toolCall(block.name, isRecord(block.input) ? block.input : {}, entry.cwd),
            ...(call ? { call } : {}),
          }),
        );
      }
    });
    return result;
  }
  return [];
}

/** @param {unknown} v @returns {v is number} */
const isCount = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/**
 * Claude assistant log entry to one agent-neutral usage record (disjoint buckets), or undefined when it has no usable
 * usage. Sidechain (subagent) entries count. Only the model id, the call id and integers are taken from the entry.
 * @param {unknown} entry
 * @returns {UsageWire | undefined}
 */
export function mapUsage(entry) {
  if (!isRecord(entry) || entry.type !== 'assistant') return undefined;
  const message = entry.message;
  if (!isRecord(message) || typeof message.id !== 'string' || message.id === '') return undefined;
  if (typeof message.model !== 'string' || message.model === '' || message.model === '<synthetic>') return undefined;
  const usage = message.usage;
  if (!isRecord(usage) || !isCount(usage.input_tokens) || !isCount(usage.output_tokens)) return undefined;
  const optional = (/** @type {unknown} */ v) => (isCount(v) ? v : 0);
  const split = isRecord(usage.cache_creation) ? usage.cache_creation : undefined;
  const requestId = typeof entry.requestId === 'string' && entry.requestId !== '' ? entry.requestId : undefined;
  return {
    id: requestId ? `${message.id}:${requestId}` : message.id,
    model: message.model,
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: optional(usage.cache_read_input_tokens),
    cacheWriteTokens: split ? optional(split.ephemeral_5m_input_tokens) : optional(usage.cache_creation_input_tokens),
    cacheWriteLongTokens: split ? optional(split.ephemeral_1h_input_tokens) : 0,
  };
}

/**
 * One protocol line: `agentdesk: usage <base64(JSON)>`; undefined when the body is over 1000 chars.
 * @param {UsageWire} u
 * @returns {string | undefined}
 */
export function usageLine(u) {
  const body = Buffer.from(
    JSON.stringify({
      id: u.id,
      model: u.model,
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cacheReadTokens: u.cacheReadTokens,
      cacheWriteTokens: u.cacheWriteTokens,
      cacheWriteLongTokens: u.cacheWriteLongTokens,
    }),
    'utf8',
  ).toString('base64');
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
  const join_ = (/** @type {number} */ n) => points.slice(0, n).join('');
  if (encode(join_(count)).length > BASE64_MAX) {
    // Quote- and newline-heavy text grows when JSON-encoded: find the longest prefix that fits.
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (encode(join_(mid)).length <= BASE64_MAX) lo = mid;
      else hi = mid - 1;
    }
    count = lo;
  }
  return { text: join_(count), truncated: count < points.length };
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

/** Most usage lines kept for a retry when the output stays unwritable. */
const MAX_PENDING_USAGE = 500;

/** @param {string} stateDir @returns {{ files: Record<string, { offset: number }>; pending: string[] }} */
function readState(stateDir) {
  try {
    const parsed = JSON.parse(readFileSync(stateFileOf(stateDir), 'utf8'));
    const files = isRecord(parsed) && isRecord(parsed.files) ? parsed.files : {};
    // A state file from before usage lines has no version: every tracked file restarts at offset 0 once.
    const restart = !isRecord(parsed) || parsed.version !== STATE_VERSION;
    /** @type {Record<string, { offset: number }>} */
    const result = {};
    for (const [path, v] of Object.entries(files)) {
      result[path] = {
        offset: !restart && isRecord(v) && typeof v.offset === 'number' && v.offset >= 0 ? v.offset : 0,
      };
    }
    const pending =
      !restart && Array.isArray(parsed.pendingUsage)
        ? parsed.pendingUsage.filter((l) => typeof l === 'string' && /^agentdesk: usage [A-Za-z0-9+/=]+$/.test(l))
        : [];
    return { files: result, pending };
  } catch {
    return { files: {}, pending: [] };
  }
}

/**
 * The session's subagent logs: Claude Code writes sidechain calls to <session>/subagents/agent-*.jsonl, not to the
 * main file.
 * @param {string} path the main session file
 * @returns {string[]}
 */
function subagentFiles(path) {
  try {
    const dir = join(path.replace(/\.jsonl$/, ''), 'subagents');
    return readdirSync(dir)
      .filter((n) => n.startsWith('agent-') && n.endsWith('.jsonl'))
      .map((n) => join(dir, n));
  } catch {
    return [];
  }
}

/**
 * The call that started the subagent of a log, from the `.meta.json` Claude Code writes next to it. Without one the
 * thread has no place in the conversation, so its entries are not sent.
 * @param {string} path a subagent log
 * @returns {string | undefined}
 */
function subagentCall(path) {
  try {
    const meta = JSON.parse(readFileSync(path.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
    return isRecord(meta) ? callId(meta.toolUseId) : undefined;
  } catch {
    return undefined;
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
    const { files, pending } = readState(stateDir);
    for (const p of paths) for (const q of [p, ...subagentFiles(p)]) files[q] ??= { offset: 0 };
    /** @type {Map<string, UsageWire>} */
    const usage = new Map();
    let written = 0;
    for (const [path, state] of Object.entries(files)) {
      try {
        const { lines, offset } = readNew(path, state.offset);
        const isSubagent = basename(dirname(path)) === 'subagents';
        const parent = isSubagent && lines.length > 0 ? subagentCall(path) : undefined;
        /** @type {string[]} */
        const wire = [];
        for (const line of lines) {
          let entry;
          try {
            entry = JSON.parse(line);
          } catch {
            continue;
          }
          if (!isSubagent || parent) {
            for (const e of mapEntry(entry, parent)) wire.push(wireLine(e));
          }
          const u = mapUsage(entry);
          // One line per id per pass: the row with the larger output wins (a streaming placeholder never beats the
          // final row, whatever the order); on a tie the later row wins.
          const seen = u ? usage.get(u.id) : undefined;
          if (u && (!seen || u.outputTokens >= seen.outputTokens)) usage.set(u.id, u);
        }
        if (wire.length > 0) appendFileSync(out, `${wire.join('\n')}\n`);
        written += wire.length;
        state.offset = offset;
      } catch {
        // A missing or unreadable file, or an unwritable output: its offset stays, so the next call retries.
      }
    }
    const usageLines = [...pending];
    for (const u of usage.values()) {
      const l = usageLine(u);
      if (l) usageLines.push(l);
    }
    /** @type {string[]} */
    let unsent = [];
    if (usageLines.length > 0) {
      try {
        appendFileSync(out, `${usageLines.join('\n')}\n`);
        written += usageLines.length;
      } catch {
        // An unwritable output: those rows' offsets have moved on, so keep their lines in the state file and
        // send them on the next pass (the store dedupes by id).
        unsent = usageLines.slice(-MAX_PENDING_USAGE);
      }
    }
    const tmp = `${stateFileOf(stateDir)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: STATE_VERSION, files, pendingUsage: unsent }));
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
    stateDir: env.AGENTDESK_STATE_DIR || join(home, '.agentdesk'),
    out: env.AGENTDESK_STATUS_OUT || '/proc/1/fd/1',
  };
};

/**
 * Hook entry point: records input.transcript_path (a string under $HOME) and sends; never throws.
 * @param {unknown} input
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {void}
 */
export function transcriptStep(input, env = process.env) {
  try {
    if (!isRecord(input) || typeof input.transcript_path !== 'string') return;
    const { home, stateDir, out } = dirs(env);
    const path = resolve(input.transcript_path);
    if (!path.startsWith(resolve(home) + sep)) return;
    sendNew({ paths: [path], stateDir, out });
  } catch {
    // The transcript step never changes the hook's result.
  }
}

/** The newest *.jsonl of this repo directory's Claude project dir, or none. @param {string} home @returns {string[]} */
function newestSessionFile(home) {
  try {
    const dir = join(home, '.claude', 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
    let best;
    let bestTime = -1;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      const mtime = statSync(join(dir, name)).mtimeMs;
      if (mtime > bestTime) {
        best = join(dir, name);
        bestTime = mtime;
      }
    }
    return best ? [best] : [];
  } catch {
    return [];
  }
}

/** `flush`: sends every recorded path plus the newest session file. Never throws. */
function flush() {
  try {
    const { home, stateDir, out } = dirs(process.env);
    sendNew({ paths: newestSessionFile(home), stateDir, out, waitMs: FLUSH_WAIT_MS, staleMs: FLUSH_STALE_MS });
  } catch {
    // Best effort.
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'flush') flush();
  process.exit(0);
}
