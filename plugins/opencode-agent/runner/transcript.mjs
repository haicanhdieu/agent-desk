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
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEXT_MAX_BYTES = 8000;
const BASE64_MAX = 12000;
const TOOL_SUMMARY_MAX = 200;
// A result is a preview of what the CLI prints under the call, not a copy of the output.
const RESULT_MAX_BYTES = 4000;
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
// Child (subagent) sessions the plugin saw by event: the CLI's list has top-level sessions only.
const MAX_EXTRA_SESSIONS = 200;
// The detached flush the plugin starts (AGENTDESK_FLUSH_BUDGET_MS) has no entrypoint limit, so it may spend longer on many sessions.
const LIVE_BUDGET_MAX_MS = 60_000;
/** @returns {number} */
const liveBudget = () => {
  const n = Number(process.env.AGENTDESK_FLUSH_BUDGET_MS);
  return Number.isFinite(n) && n > CLI_BUDGET_MS ? Math.min(n, LIVE_BUDGET_MAX_MS) : CLI_BUDGET_MS;
};
// Entry ids and usage ids are capped apart: a long run of entries must not push usage ids out (they would be re-sent).
const MAX_SENT_IDS = 20_000;
const PREFIX = 'agentdesk: transcript ';
const USAGE_PREFIX = 'agentdesk: usage ';
const USAGE_BASE64_MAX = 1000;
// Usage ids share the `sent` list with entry ids; this keeps the two kinds apart.
const USAGE_SENT = 'usage:';
const STATE_VERSION = 1;
const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** @typedef {{ id: string; at?: string; kind: 'user' | 'agent' | 'tool' | 'result' | 'notice'; text: string; tool?: string; truncated?: boolean; call?: string; parent?: string; failed?: boolean; format?: 'diff'; moreLines?: number; note?: string }} WireEntry */

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {unknown} ms @returns {string | undefined} */
const toAt = (ms) => (typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined);

/** @param {string} id @returns {string} an entry id prefix: the characters an entry id may hold */
export const sessionPrefix = (id) => id.replace(/[^A-Za-z0-9._:-]/g, '-').slice(-64);

/**
 * The rows of one export: the messages of the whole-JSON `{ info, messages }` document the CLI prints (verified against
 * CLI 2.6.7). Anything else gives [].
 * @param {string} text
 * @returns {unknown[]}
 */
export const rowsOf = (text) => documentOf(text).messages;

/** @param {string} text @returns {{ info: Record<string, unknown>; messages: unknown[] }} */
function documentOf(text) {
  try {
    const whole = JSON.parse(text);
    if (isRecord(whole) && Array.isArray(whole.messages)) {
      return { info: isRecord(whole.info) ? whole.info : {}, messages: whole.messages };
    }
  } catch {
    // Not JSON.
  }
  return { info: {}, messages: [] };
}

/** @param {unknown} v @returns {string} */
const str = (v) => (typeof v === 'string' ? v : '');

/** @param {unknown} v @returns {Record<string, unknown>} */
const rec = (v) => (isRecord(v) ? v : {});

/** @param {unknown} v @returns {Record<string, unknown>[]} */
const records = (v) => (Array.isArray(v) ? v.filter(isRecord) : []);

/** @param {string} name @returns {string} an agent's name as the CLI prints it: "general" -> "General" */
const titled = (name) => name.replace(/(^|[\s_-])([a-z])/g, (_, gap, c) => gap + c.toUpperCase());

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

/** @param {number} ms @returns {string} "661ms", "1.2s", "2m 5s", "1h 2m" */
function duration(ms) {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`;
  return `${Math.floor(ms / 3_600_000)}h ${Math.floor((ms % 3_600_000) / 60_000)}m`;
}

/** @param {unknown} patch @returns {string} a unified diff from its first hunk on, without the file header */
function hunksOf(patch) {
  const lines = str(patch).replace(/\n$/, '').split('\n');
  const from = lines.findIndex((l) => l.startsWith('@@'));
  return from < 0
    ? ''
    : lines
        .slice(from)
        .filter((l) => !l.startsWith('\\'))
        .join('\n');
}

/** @param {string} text @returns {Pick<WireEntry, 'text' | 'truncated'>} */
const summary = (text) => ({
  text: text.slice(0, TOOL_SUMMARY_MAX),
  ...(text.length > TOOL_SUMMARY_MAX ? { truncated: true } : {}),
});

/** @typedef {Omit<WireEntry, 'id' | 'at' | 'parent' | 'call'>} Drawn what one block of the CLI's session view holds */
/** @typedef {{ call?: string; tool: Drawn; result?: Drawn }} DrawnCall */

/** What the CLI prints before each todo. */
const TODO_MARKS = new Map([
  ['completed', '✓'],
  ['in_progress', '•'],
]);

/**
 * A call's input on its line of a script's calls: whole, or cut at 200 characters. A cut never ends inside a JSON
 * string: the entry does not say it was cut, so the worker would not trim the start of a secret left there.
 * @param {unknown} input
 * @returns {string}
 */
function callInput(input) {
  const json = JSON.stringify(input ?? {});
  if (json.length <= TOOL_SUMMARY_MAX) return json;
  let open = -1;
  for (let i = 0; i < TOOL_SUMMARY_MAX; i += 1) {
    if (open >= 0 && json[i] === '\\') i += 1;
    else if (json[i] === '"') open = open < 0 ? i : -1;
  }
  return `${json.slice(0, open < 0 ? TOOL_SUMMARY_MAX : open)}…`;
}

/**
 * A tool part as the CLI's session view draws it: a block with the output under it for a shell command, an edit, a
 * written file and the todos, one line for everything else (what was read or searched is not printed there).
 * @param {Record<string, unknown>} part { type: 'tool', id, name, state: { status, input, content, metadata, error } }
 * @param {(path: string) => string} shown
 * @returns {DrawnCall[]} more than one for a patch of several files
 */
function drawnCalls(part, shown) {
  const name = str(part.name);
  const state = rec(part.state);
  const input = rec(state.input);
  const metadata = rec(state.metadata);
  const output = records(state.content)
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    // A note to the model that a call was corrected: the CLI does not print it.
    .map((c) => str(c.text).replace(/^<tool-repair>[\s\S]*?<\/tool-repair>\n?/, ''))
    .filter((t, _i, all) => t !== '' || all.length === 1);
  const done = state.status === 'completed';
  const path = shown(str(input.path) || str(input.filePath));
  /** @type {Drawn | undefined} */
  const failure =
    state.status === 'error'
      ? {
          kind: 'result',
          ...preview(plainOutput(str(rec(state.error).message) || str(state.error) || 'The tool call failed')),
          failed: true,
        }
      : undefined;
  /** @param {string} tool @param {string} text @param {Drawn} [result] @returns {DrawnCall[]} */
  const draw = (tool, text, result = undefined) => {
    const under = failure ?? result;
    return [{ tool: { kind: 'tool', tool: tool.slice(0, 64), text }, ...(under ? { result: under } : {}) }];
  };
  const where = str(input.path) === '' ? '' : ` in ${path}`;
  /** @param {unknown} n */
  const matches = (n) => (isCount(n) ? ` (${n} ${n === 1 ? 'match' : 'matches'})` : '');

  switch (name) {
    case 'shell':
    case 'bash': {
      const last = output.at(-1)?.trim() ?? '';
      const exit = output.length > 1 && /^Exit code: -?\d+$/.test(last) ? last : undefined;
      const text = plainOutput((exit ? output.slice(0, -1) : output).join('\n'));
      const failed = isCount(metadata.exit) && metadata.exit !== 0;
      const note = exit ?? (metadata.status === 'running' ? 'Background' : undefined);
      const shownOutput = text.trim() === '' ? '(no output)' : text;
      return draw(
        '$',
        `${str(input.workdir) === '' ? '' : `cd ${shown(str(input.workdir))} && `}${str(input.command)}`,
        done
          ? { kind: 'result', ...preview(shownOutput), ...(failed ? { failed: true } : {}), ...(note ? { note } : {}) }
          : undefined,
      );
    }
    case 'read': {
      const from = isCount(input.offset) && input.offset > 0 ? input.offset : 1;
      const range =
        input.offset === undefined && input.limit === undefined
          ? ''
          : `:${from}-${isCount(input.limit) ? from + input.limit - 1 : ''}`;
      return draw('→ Read', `${path}${range}`);
    }
    case 'list':
      return draw('→ List', path);
    case 'glob':
      return draw('✱ Glob', `"${str(input.pattern)}"${where}${matches(metadata.count)}`);
    case 'grep':
      return draw('✱ Grep', `"${str(input.pattern)}"${where}${matches(metadata.matches)}`);
    case 'webfetch':
      return draw('% WebFetch', str(input.url));
    case 'websearch':
      return draw('◈ Web Search', `"${str(input.query)}"`);
    case 'skill':
      return draw('→ Skill', `"${str(metadata.name) || str(input.id) || str(input.name)}"`);
    case 'subagent':
    case 'task': {
      const child = str(metadata.sessionID) || str(metadata.sessionId);
      const again = str(input.sessionID) !== '';
      const label = again
        ? '↳ Continue subagent —'
        : `${titled(str(input.agent) || str(input.subagent_type) || 'general')} Subagent —`;
      const [drawn] = draw(label, str(input.description) || 'Subagent');
      // The child session's entries name it as their parent. Only the call that started it opens its thread.
      return drawn ? [{ ...drawn, ...(child !== '' && !again ? { call: sessionPrefix(child) } : {}) }] : [];
    }
    case 'edit': {
      const hunks = hunksOf(records(metadata.files)[0]?.patch ?? metadata.diff);
      return draw('← Edit', path, hunks === '' ? undefined : { kind: 'result', ...preview(hunks), format: 'diff' });
    }
    case 'write': {
      const lines = str(input.content).split('\n');
      const body = [`@@ -1,${lines.length} +1,${lines.length} @@`, ...lines.map((l) => ` ${l}`)].join('\n');
      return draw('# Wrote', path, done ? { kind: 'result', ...preview(body), format: 'diff' } : undefined);
    }
    case 'patch':
    case 'apply_patch': {
      const verbs = new Map([
        ['added', '# Created'],
        ['deleted', '# Deleted'],
        ['moved', '# Moved'],
      ]);
      const files = records(metadata.files);
      if (files.length === 0) return draw('← Patch', '');
      return files.flatMap((f) => {
        const hunks = hunksOf(f.patch);
        const to = shown(str(f.file));
        return draw(
          verbs.get(str(f.status)) ?? '← Patched',
          str(f.from) === '' ? to : `${shown(str(f.from))} → ${to}`,
          hunks === '' ? undefined : { kind: 'result', ...preview(hunks), format: 'diff' },
        );
      });
    }
    case 'todowrite': {
      const todos = records(Array.isArray(metadata.todos) ? metadata.todos : input.todos);
      const text = todos.map((t) => `[${TODO_MARKS.get(str(t.status)) ?? ' '}] ${str(t.content)}`).join('\n');
      return text === '' ? draw('⚙ Cleared todos', '') : draw('# Todos', '', { kind: 'result', ...preview(text) });
    }
    case 'question': {
      const questions = records(input.questions);
      const answers = Array.isArray(metadata.answers) ? metadata.answers : undefined;
      if (!answers) return draw('→ Asked', `${questions.length} question${questions.length === 1 ? '' : 's'}`);
      const text = questions
        .map((q, i) => {
          const given = Array.isArray(answers[i])
            ? answers[i].filter((/** @type {unknown} */ a) => typeof a === 'string')
            : [];
          return `${str(q.question)}\n${given.length === 0 ? '(no answer)' : given.join(', ')}`;
        })
        .join('\n\n');
      return draw('# Questions', '', text === '' ? undefined : { kind: 'result', ...preview(text) });
    }
    case 'execute': {
      const failed = metadata.error === true;
      const calls = records(metadata.toolCalls).map(
        (c) => `${c.status === 'error' ? '✗' : '›'} ${str(c.tool)} ${callInput(c.input)}`,
      );
      const lines = [...calls, ...(failed ? [`↳ ${plainOutput(output.join('\n')).trim()}`] : [])].join('\n');
      return draw(
        failed || failure ? '✗ execute' : '✓ execute',
        '',
        lines === '' ? undefined : { kind: 'result', ...preview(lines), ...(failed ? { failed: true } : {}) },
      );
    }
    default: {
      const args = Object.keys(input).length === 0 ? '' : JSON.stringify(input);
      const [drawn] = draw(`⚙ ${name}`, '');
      return drawn ? [{ ...drawn, tool: { ...drawn.tool, ...summary(args) } }] : [];
    }
  }
}

/** What the rows before one say about it. @typedef {{ parent?: string; cwd?: string; turnStart?: number }} Thread */

/**
 * One export row to wire entries; unknown shapes give []. An assistant message is sent once it has completed. Reasoning
 * and idle markers are skipped.
 * @param {unknown} row
 * @param {string} sessionId
 * @param {Thread} [thread]
 * @returns {WireEntry[]}
 */
export function mapEntry(row, sessionId, thread = {}) {
  if (!isRecord(row) || typeof row.id !== 'string' || row.id === '') return [];
  const prefix = sessionPrefix(sessionId);
  const time = rec(row.time);
  const at = toAt(time.created);
  /** @param {string} suffix @param {Omit<WireEntry, 'id' | 'at' | 'parent'>} rest @returns {WireEntry} */
  const make = (suffix, rest) => ({
    id: `${prefix}:${row.id}${suffix}`,
    ...(at ? { at } : {}),
    ...rest,
    ...(thread.parent ? { parent: thread.parent } : {}),
  });
  /** @param {string} path @returns {string} the path as the CLI prints it: relative inside the session's directory */
  const shown = (path) => {
    if (thread.cwd === undefined || !path.startsWith('/')) return path;
    const rel = relative(thread.cwd, path);
    return rel === '' || rel.startsWith('..') ? path : rel;
  };
  /** @param {DrawnCall} drawn @param {string} suffix @returns {WireEntry[]} */
  const drawnEntries = (drawn, suffix) => {
    // Not the model's own call id: some models start counting again in every message.
    const call = drawn.call ?? `${row.id}${suffix}`.replace(/[^A-Za-z0-9._:-]/g, '-').slice(-128);
    return [
      make(suffix, { ...drawn.tool, call }),
      ...(drawn.result ? [make(`${suffix}:r`, { ...drawn.result, call })] : []),
    ];
  };

  switch (row.type) {
    case 'user': {
      // The first line of a subagent's task is written by the CLI, not by the agent that started it.
      const text = thread.parent
        ? str(row.text).replace(/^You are a subagent spawned by another session\.\n/, '')
        : str(row.text);
      return text.trim() === '' ? [] : [make('', { kind: 'user', text })];
    }
    case 'synthetic': {
      // Something the CLI told the agent: a background job that ended has its own line, the rest a description.
      const metadata = rec(row.metadata);
      const description = str(row.description).replace(/\s+/g, ' ').trim();
      const jobs = new Map([
        ['subagent', titled(str(metadata.agent) || 'Subagent')],
        ['shell', 'Shell'],
        ['codemode', 'Script'],
      ]);
      const job = jobs.get(str(metadata.source));
      if (!job) return description === '' ? [] : [make('', { kind: 'notice', text: `◈ ${description}` })];
      const ended =
        new Map([
          ['completed', 'finished'],
          ['error', 'failed'],
        ]).get(str(metadata.state)) ??
        (str(metadata.state) || 'finished');
      const mark = metadata.state === 'completed' ? '↳' : '!';
      return [
        make('', { kind: 'notice', text: `${mark} ${job} ${ended}${description === '' ? '' : ` · ${description}`}` }),
      ];
    }
    case 'skill':
      return str(row.name) === '' ? [] : [make('', { kind: 'notice', text: `→ Skill ${str(row.name)}` })];
    case 'compaction':
      return row.status === 'completed' ? [make('', { kind: 'notice', text: 'Compaction' })] : [];
    case 'shell': {
      // A command a person ran with `!`.
      if (row.status === 'running') return [];
      const text = plainOutput(str(rec(row.output).output));
      return drawnEntries(
        {
          tool: { kind: 'tool', tool: '$', text: str(row.command) },
          ...(text.trim() === '' ? {} : { result: { kind: 'result', ...preview(text) } }),
        },
        '',
      );
    }
    case 'assistant':
      break;
    default:
      return [];
  }

  if (time.completed === undefined || !Array.isArray(row.content)) return [];
  const parts = row.content.filter(isRecord);
  const entries = parts.flatMap((p, i) => {
    if (p.type === 'text')
      return str(p.text).trim() === '' ? [] : [make(`:${i}`, { kind: 'agent', text: str(p.text) })];
    if (p.type !== 'tool' || str(p.name) === '') return [];
    const drawn = drawnCalls(p, shown);
    return drawn.flatMap((d, n) => drawnEntries(d, drawn.length === 1 ? `:${i}` : `:${i}.${n}`));
  });
  const error = str(rec(row.error).message).trim();
  if (error !== '') entries.push(make(':e', { kind: 'notice', text: `Error: ${error}` }));
  // The line under a turn's last message: which agent and model, and how long since the prompt.
  if (
    entries.length > 0 &&
    str(row.finish) !== '' &&
    row.finish !== 'tool-calls' &&
    !parts.some((p) => p.type === 'tool')
  ) {
    const model = str(rec(row.model).id);
    const took =
      thread.turnStart !== undefined && typeof time.completed === 'number'
        ? duration(time.completed - thread.turnStart)
        : '';
    const footer = [titled(str(row.agent)), model, took].filter((t) => t !== '').join(' · ');
    if (footer !== '') entries.push(make(':f', { kind: 'notice', text: footer }));
  }
  return entries;
}

/**
 * The wire entries of each message of a whole export, oldest first.
 * @param {string} text
 * @param {string} sessionId
 * @param {boolean} child the export is a subagent's session
 * @returns {{ row: unknown; entries: WireEntry[] }[]}
 */
function messagesOf(text, sessionId, child) {
  const { info, messages } = documentOf(text);
  const cwd = str(rec(info.location).directory) || str(info.directory);
  /** @type {Thread} */
  const thread = {
    ...(child || str(info.parentID) !== '' ? { parent: sessionPrefix(sessionId) } : {}),
    ...(cwd === '' ? {} : { cwd }),
  };
  return messages.map((row) => {
    if (isRecord(row) && row.type === 'user' && typeof rec(row.time).created === 'number') {
      thread.turnStart = /** @type {number} */ (rec(row.time).created);
    }
    return { row, entries: mapEntry(row, sessionId, thread) };
  });
}

/**
 * The wire entries of a whole export, oldest first.
 * @param {string} text
 * @param {string} sessionId
 * @param {boolean} [child] the export is a subagent's session
 * @returns {WireEntry[]}
 */
export const entriesOf = (text, sessionId, child = false) =>
  messagesOf(text, sessionId, child).flatMap((m) => m.entries);

/**
 * How many messages of a session an earlier version of this adapter sent. It gave a reply's text the id of the message
 * alone, which no entry of a reply has now, so without this a resumed run would send them all again.
 * @param {{ row: unknown }[]} messages
 * @param {string} sessionId
 * @param {Set<string>} known the ids already sent
 * @returns {number}
 */
const sentBefore = (messages, sessionId, known) =>
  messages
    .map(
      ({ row }) => isRecord(row) && row.type === 'assistant' && known.has(`${sessionPrefix(sessionId)}:${str(row.id)}`),
    )
    .lastIndexOf(true) + 1;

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
 * An export marked `child` is a subagent's session: its entries go out under the call that started it.
 * `outcome.locked` is set when the lock was held, so the exports were handled and not dropped.
 * @param {{ exports: { id: string; text: string; child?: boolean }[]; stateDir: string; out: string; waitMs?: number; staleMs?: number; outcome?: { locked: boolean } }} args
 * @returns {number}
 */
export function sendAll({ exports, stateDir, out, waitMs = 0, staleMs = LOCK_STALE_MS, outcome }) {
  mkdirSync(stateDir, { recursive: true });
  const lock = join(stateDir, 'transcript.lock');
  if (!acquire(lock, waitMs, staleMs)) return 0;
  if (outcome) outcome.locked = true;
  try {
    const sent = readSent(stateDir);
    const before = new Set(sent);
    const known = new Set(sent);
    /** @type {string[]} */
    const wire = [];
    /** @type {string[]} */
    const fresh = [];
    for (const { id, text, child } of exports) {
      const messages = messagesOf(text, id, child === true);
      for (const entry of messages.slice(sentBefore(messages, id, known)).flatMap((m) => m.entries)) {
        // A result goes out with its call: one whose call was sent alone is from an earlier version too.
        if (known.has(entry.id) || (entry.id.endsWith(':r') && before.has(entry.id.slice(0, -2)))) continue;
        known.add(entry.id);
        fresh.push(entry.id);
        wire.push(wireLine(entry));
      }
      for (const row of rowsOf(text)) {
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
 * sessions the list does not show (subagents): exported after the listed ones, marked `child`, starting at
 * `extraStart` so a short budget does not starve the same ones every flush; `stats.extraTried` counts the attempts and
 * `stats.extraDone` lists the ids exported. With extras, the listed sessions get at most half of the budget, so many
 * listed sessions cannot use it all.
 * @param {{ run: (args: string[], timeoutMs: number) => string; budgetMs: number; extraIds?: string[]; extraStart?: number; stats?: { extraTried: number; extraDone?: string[] } }} args
 * @returns {{ id: string; text: string; child?: boolean }[]}
 */
export function collectExports({ run, budgetMs, extraIds = [], extraStart = 0, stats }) {
  const started = Date.now();
  const deadline = started + budgetMs;
  const left = () => Math.max(1, deadline - Date.now());
  /** @type {{ id: string; text: string; child?: boolean }[]} */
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
      exports.push({ id, text: run(['session', 'export', '--standalone', id], left()), child: true });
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
