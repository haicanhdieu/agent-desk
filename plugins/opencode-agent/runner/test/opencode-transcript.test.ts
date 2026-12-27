import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { collectExports, entriesOf, mapEntry, mapUsage, rowsOf, sendExport, usageLine } from '../transcript.mjs';

const script = join(import.meta.dirname, '..', 'transcript.mjs');
const stubs = join(import.meta.dirname, 'stubs');
const fixtureFile = join(import.meta.dirname, 'fixtures', 'opencode-transcript', 'session.json');
const SESSION = 'ses_001';
const iso = (ms: number) => new Date(ms).toISOString();

interface Wire {
  id: string;
  at?: string;
  kind: string;
  text: string;
  tool?: string;
  truncated?: boolean;
  call?: string;
  parent?: string;
  failed?: boolean;
  format?: string;
  note?: string;
}

let home: string;
let stateDir: string;
let out: string;
let fixture: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'opencode-transcript-'));
  stateDir = join(home, '.agentdesk');
  out = join(home, 'out.log');
  fixture = await readFile(fixtureFile, 'utf8');
});

const decode = (line: string): Wire =>
  JSON.parse(Buffer.from(line.replace('agentdesk: transcript ', ''), 'base64').toString('utf8')) as Wire;
const sent = async (): Promise<Wire[]> => {
  if (!existsSync(out)) return [];
  const lines = (await readFile(out, 'utf8')).split('\n').filter(Boolean);
  // Every line is a transcript line or a usage line (asserted by usageSent); anything else is a stray.
  for (const l of lines) {
    expect(l.startsWith('agentdesk: transcript ') || l.startsWith('agentdesk: usage ')).toBe(true);
  }
  return lines.filter((l) => l.startsWith('agentdesk: transcript ')).map(decode);
};

interface UsageSent {
  id: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWriteLongTokens: number;
  reasoningTokens?: number;
}
const usageSent = async (): Promise<UsageSent[]> =>
  existsSync(out)
    ? (await readFile(out, 'utf8'))
        .split('\n')
        .filter((l) => l.startsWith('agentdesk: usage '))
        .map((l) => JSON.parse(Buffer.from(l.replace('agentdesk: usage ', ''), 'base64').toString('utf8')) as UsageSent)
    : [];

const assistant = (id: string, tokens: unknown, model: unknown = { id: 'org/model-b' }) => ({
  id,
  type: 'assistant',
  time: { created: 1, completed: 2 },
  content: [],
  model,
  tokens,
});

describe('opencode transcript adapter', () => {
  // The fixture is a real `opencode session export <id>` (CLI 2.4.1, scrubbed): { info, messages }, a user message, an
  // assistant message with a tool part (state.input), an assistant text message and an idle marker.
  it('turns the recorded session export into the prompt, the command with its output, the reply and the line under it', async () => {
    sendExport({ id: SESSION, text: fixture, stateDir, out });
    expect(await sent()).toEqual([
      { id: `${SESSION}:msg_002`, at: iso(1795608094577), kind: 'user', text: 'say hi using bash' },
      {
        id: `${SESSION}:msg_003:0`,
        at: iso(1795608094586),
        kind: 'tool',
        tool: '$',
        text: 'echo hi',
        call: 'msg_003:0',
      },
      { id: `${SESSION}:msg_003:0:r`, at: iso(1795608094586), kind: 'result', text: 'hi', call: 'msg_003:0' },
      { id: `${SESSION}:msg_004:0`, at: iso(1795608094692), kind: 'agent', text: 'All done.' },
      { id: `${SESSION}:msg_004:f`, at: iso(1795608094692), kind: 'notice', text: 'Build · org/model-a · 119ms' },
    ]);
  });

  it('reads the rows of the whole-JSON export, and nothing from other shapes', () => {
    const whole = JSON.parse(fixture) as { info: unknown; messages: unknown[] };
    expect(rowsOf(fixture)).toEqual(whole.messages);
    expect(rowsOf('not json')).toEqual([]);
    expect(rowsOf('{"info":{}}')).toEqual([]);
    expect(rowsOf('[1]')).toEqual([]);
  });

  it('never resends, and sends a message that appeared since', async () => {
    sendExport({ id: SESSION, text: fixture, stateDir, out });
    sendExport({ id: SESSION, text: fixture, stateDir, out });
    expect(await sent()).toHaveLength(5);
    const whole = JSON.parse(fixture) as { messages: unknown[] };
    whole.messages.push({
      id: 'msg_006',
      time: { created: 1795608094800, completed: 1795608094900 },
      type: 'assistant',
      content: [{ type: 'text', text: 'More' }],
    });
    sendExport({ id: SESSION, text: JSON.stringify(whole), stateDir, out });
    expect((await sent()).map((e) => e.text)).toEqual([
      'say hi using bash',
      'echo hi',
      'hi',
      'All done.',
      'Build · org/model-a · 119ms',
      'More',
    ]);
  });

  it('after a resume, sends nothing again that an earlier version of the adapter sent', async () => {
    const text = (id: string, said: string) => ({
      id,
      time: { created: 1, completed: 2 },
      type: 'assistant',
      content: [{ type: 'text', text: said }],
    });
    const call = (id: string) => ({
      ...text(id, ''),
      content: [
        {
          type: 'tool',
          name: 'shell',
          state: { status: 'completed', input: { command: 'ls' }, content: [{ type: 'text', text: 'a' }] },
        },
      ],
    });
    const skill = { id: 'm2', time: { created: 1 }, type: 'skill', name: 'pdf' };
    const messages = [text('m1', 'one'), skill, text('m3', 'two'), call('m4')];
    await mkdir(stateDir, { recursive: true });
    // The earlier version: a reply under the id of its message, a call without a result, no line for a skill.
    const ids = [`${SESSION}:m1`, `${SESSION}:m3`, `${SESSION}:m4:0`];
    await writeFile(join(stateDir, 'transcript.json'), JSON.stringify({ version: 1, sent: ids }));
    const send = (rows: unknown[]) =>
      sendExport({ id: SESSION, text: JSON.stringify({ info: { id: SESSION }, messages: rows }), stateDir, out });
    send(messages);
    expect(await sent()).toEqual([]);
    send([...messages, text('m5', 'three'), call('m6')]);
    expect((await sent()).map((e) => e.id)).toEqual(['m5:0', 'm6:0', 'm6:0:r'].map((id) => `${SESSION}:${id}`));
  });

  it('waits for an assistant message to complete, and skips idle, empty text and unknown shapes', () => {
    const t = { created: 1795596309714 };
    expect(mapEntry({ id: 'm', time: t, type: 'assistant', content: [{ type: 'text', text: 'x' }] }, SESSION)).toEqual(
      [],
    );
    for (const row of [
      { id: 'm', time: t, type: 'idle', outcome: 'succeeded' },
      { id: 'm', time: t, type: 'user', text: '  ', files: [] },
      { id: 'm', time: { ...t, completed: 1 }, type: 'assistant', content: [{ type: 'reasoning', text: 'secret' }] },
      { time: t, type: 'user', text: 'no id' },
      { id: 'm', type: 'other' },
      null,
      'x',
    ]) {
      expect(mapEntry(row, SESSION)).toEqual([]);
    }
  });

  describe('usage', () => {
    const tokens = { input: 100, output: 40, reasoning: 10, cache: { read: 30, write: 5 } };

    it('maps a completed assistant message to disjoint buckets with reasoning inside output', () => {
      expect(mapUsage(assistant('msg_9', tokens), SESSION)).toEqual({
        id: `${SESSION}:msg_9`,
        model: 'org/model-b',
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 30,
        cacheWriteTokens: 5,
        cacheWriteLongTokens: 0,
        reasoningTokens: 10,
      });
    });

    it('gives nothing for a message that is not completed, has no model, or has zero, missing or invalid tokens', () => {
      const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
      expect(mapUsage({ ...assistant('a', tokens), time: { created: 1 } }, SESSION)).toBeUndefined();
      expect(mapUsage(assistant('a', tokens, null), SESSION)).toBeUndefined();
      expect(mapUsage(assistant('a', tokens, { id: '' }), SESSION)).toBeUndefined();
      expect(mapUsage(assistant('a', zero), SESSION)).toBeUndefined();
      expect(mapUsage(assistant('a', undefined), SESSION)).toBeUndefined();
      expect(mapUsage(assistant('a', { ...tokens, input: -1 }), SESSION)).toBeUndefined();
      expect(mapUsage(assistant('a', { ...tokens, output: 1.5 }), SESSION)).toBeUndefined();
      expect(mapUsage({ type: 'user', id: 'u', text: 'x' }, SESSION)).toBeUndefined();
      expect(mapUsage('x', SESSION)).toBeUndefined();
    });

    it('defaults missing optional buckets to 0', () => {
      expect(mapUsage(assistant('a', { input: 5, output: 3 }), SESSION)).toMatchObject({
        inputTokens: 5,
        outputTokens: 3,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      });
    });

    it('prints one usage line per assistant call with tokens, and none twice over repeated flushes', async () => {
      sendExport({ id: SESSION, text: fixture, stateDir, out });
      sendExport({ id: SESSION, text: fixture, stateDir, out });
      expect(await usageSent()).toEqual([
        {
          id: `${SESSION}:msg_004`,
          model: 'org/model-a',
          inputTokens: 5,
          outputTokens: 3,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cacheWriteLongTokens: 0,
          reasoningTokens: 0,
        },
      ]);
    });

    it('keeps several models as separate calls and sends a call that appeared since', async () => {
      const whole = JSON.parse(fixture) as { messages: unknown[] };
      sendExport({ id: SESSION, text: fixture, stateDir, out });
      whole.messages.push(assistant('msg_007', tokens));
      sendExport({ id: SESSION, text: JSON.stringify(whole), stateDir, out });
      const lines = await usageSent();
      expect(lines.map((l) => [l.id, l.model])).toEqual([
        [`${SESSION}:msg_004`, 'org/model-a'],
        [`${SESSION}:msg_007`, 'org/model-b'],
      ]);
    });

    it('gives nothing for a model id the usage contract rejects, and keeps a normal one', () => {
      expect(mapUsage(assistant('a', tokens, { id: 'My Model (beta)' }), SESSION)).toBeUndefined();
      expect(mapUsage(assistant('a', tokens, { id: 'm'.repeat(129) }), SESSION)).toBeUndefined();
      expect(mapUsage(assistant('a', tokens, { id: 'm'.repeat(128) }), SESSION)).toMatchObject({
        model: 'm'.repeat(128),
      });
      expect(mapUsage(assistant('a', tokens, { id: 'org/model-c@1.2:x_y' }), SESSION)).toMatchObject({
        model: 'org/model-c@1.2:x_y',
      });
    });

    it('gives nothing for a row id, or a token bucket, the usage contract rejects', () => {
      expect(mapUsage(assistant('bad id', tokens), SESSION)).toBeUndefined();
      expect(mapUsage(assistant('m'.repeat(128), tokens), SESSION)).toBeUndefined();
      expect(mapUsage(assistant('a', { ...tokens, input: 100_000_001 }), SESSION)).toBeUndefined();
      expect(mapUsage(assistant('a', { ...tokens, cache: { read: 100_000_001, write: 0 } }), SESSION)).toBeUndefined();
      expect(mapUsage(assistant('a', { ...tokens, output: 100_000_000, reasoning: 1 }), SESSION)).toBeUndefined();
      expect(mapUsage(assistant('a', { ...tokens, input: 100_000_000 }), SESSION)).toMatchObject({
        inputTokens: 100_000_000,
      });
    });

    it('counts a message with completed null as completed, and sends a call once it completes', async () => {
      expect(mapUsage({ ...assistant('a', tokens), time: { created: 1, completed: null } }, SESSION)).toBeDefined();
      const running = { ...assistant('msg_r', tokens), time: { created: 1 } };
      const done = assistant('msg_r', tokens);
      const body = (m: unknown) => JSON.stringify({ info: { id: SESSION }, messages: [m] });
      sendExport({ id: SESSION, text: body(running), stateDir, out });
      expect(await usageSent()).toEqual([]);
      sendExport({ id: SESSION, text: body(done), stateDir, out });
      sendExport({ id: SESSION, text: body(done), stateDir, out });
      expect((await usageSent()).map((l) => l.id)).toEqual([`${SESSION}:msg_r`]);
    });

    it('prints nothing for a body over 1000 chars', () => {
      const u = mapUsage(assistant('a', tokens), SESSION);
      expect(u && usageLine({ ...u, model: 'm'.repeat(2000) })).toBeUndefined();
    });
  });

  describe('what the terminal shows', () => {
    const part = (name: string, input: unknown, state: Record<string, unknown> = {}) => ({
      type: 'tool',
      id: 'c1',
      name,
      state: { status: 'completed', input, ...state },
    });
    const message = (content: unknown[], rest = {}) => ({
      id: 'm',
      time: { created: 1000, completed: 2661 },
      type: 'assistant',
      content,
      ...rest,
    });
    const drawn = (row: unknown) =>
      mapEntry(row, SESSION, { cwd: '/work', turnStart: 2000 }).map(({ id: _id, at: _at, ...rest }) => rest);
    const tool = (...args: Parameters<typeof part>) =>
      drawn(message([part(...args)])).map(({ call: _call, ...rest }) => rest);
    const text = (...lines: string[]) => lines.map((t) => ({ type: 'text', text: t }));

    it('keeps the order of text and calls, and links a result to its call', () => {
      const row = message([
        part('shell', { command: 'echo hi' }, { content: text('hi\n'), metadata: { exit: 0 } }),
        { type: 'text', text: 'It works.' },
      ]);
      expect(mapEntry(row, SESSION).map(({ at: _at, ...rest }) => rest)).toEqual([
        { id: `${SESSION}:m:0`, kind: 'tool', tool: '$', text: 'echo hi', call: 'm:0' },
        { id: `${SESSION}:m:0:r`, kind: 'result', text: 'hi', call: 'm:0' },
        { id: `${SESSION}:m:1`, kind: 'agent', text: 'It works.' },
      ]);
    });

    it('draws a command with its output, exit code or that it runs in the background', () => {
      expect(
        tool('shell', { command: 'ls x' }, { content: text('no such file\n', 'Exit code: 2'), metadata: { exit: 2 } }),
      ).toEqual([
        { kind: 'tool', tool: '$', text: 'ls x' },
        { kind: 'result', text: 'no such file', failed: true, note: 'Exit code: 2' },
      ]);
      expect(tool('shell', { command: 'true' }, { content: [] })[1]).toEqual({ kind: 'result', text: '(no output)' });
      expect(
        tool('shell', { command: 'dev' }, { content: text('started'), metadata: { status: 'running' } })[1],
      ).toEqual({ kind: 'result', text: 'started', note: 'Background' });
      expect(tool('shell', { command: 'x' }, { status: 'error', error: { message: 'denied' } })[1]).toEqual({
        kind: 'result',
        text: 'denied',
        failed: true,
      });
    });

    it('cuts a long output to whole lines and says how many follow', () => {
      const lines = Array.from({ length: 1000 }, (_, i) => `line ${i}`);
      const r = tool('shell', { command: 'x' }, { content: text(lines.join('\n')) })[1]!;
      const kept = r.text.split('\n');
      expect(Buffer.byteLength(r.text)).toBeLessThanOrEqual(4000);
      expect(r).toMatchObject({ truncated: true, moreLines: 1000 - kept.length });
    });

    it('cuts a first line that is too long on its own at 4,000 bytes, between characters', () => {
      const cut = (output: string) => {
        const { kind: _kind, ...rest } = tool('shell', { command: 'x' }, { content: text(output) })[1]!;
        return rest;
      };
      const long = `a${'é'.repeat(3000)}\nb\nc`;
      expect(cut(long)).toEqual({ text: `a${'é'.repeat(1999)}`, truncated: true, moreLines: 2 });
      expect(cut('x'.repeat(4001))).toEqual({ text: 'x'.repeat(4000), truncated: true });
      expect(cut('x'.repeat(4000))).toEqual({ text: 'x'.repeat(4000) });
    });

    it('draws what was read or searched as one line, without its output', () => {
      const output = { content: text('SECRET FILE TEXT') };
      const line = (...args: Parameters<typeof part>) => {
        const all = tool(args[0], args[1], { ...output, ...args[2] });
        expect(all).toHaveLength(1);
        return `${all[0]!.tool} ${all[0]!.text}`;
      };
      expect(line('read', { path: '/work/src/a.ts' })).toBe('→ Read src/a.ts');
      expect(line('read', { path: 'a.ts', offset: 10, limit: 5 })).toBe('→ Read a.ts:10-14');
      expect(line('read', { path: 'a.ts', offset: 10 })).toBe('→ Read a.ts:10-');
      expect(line('list', { path: 'src' })).toBe('→ List src');
      expect(line('glob', { pattern: '*.ts' }, { metadata: { count: 1 } })).toBe('✱ Glob "*.ts" (1 match)');
      expect(line('grep', { pattern: 'foo', path: 'src' }, { metadata: { matches: 3 } })).toBe(
        '✱ Grep "foo" in src (3 matches)',
      );
      expect(line('webfetch', { url: 'https://example.com' })).toBe('% WebFetch https://example.com');
      expect(line('websearch', { query: 'bom' })).toBe('◈ Web Search "bom"');
      expect(line('skill', { id: 'pdf' })).toBe('→ Skill "pdf"');
      expect(line('wiki_search', { q: 'a' })).toBe('⚙ wiki_search {"q":"a"}');
      expect(tool('wiki_search', { q: 'a'.repeat(300) })[0]).toMatchObject({ truncated: true });
    });

    it('draws edits, written files and patches as numbered diffs', () => {
      const patch = 'Index: a.ts\n===\n--- a.ts\n+++ a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n\\ No newline at end of file\n';
      const diff = '@@ -1,1 +1,1 @@\n-a\n+b';
      expect(tool('edit', { path: 'a.ts' }, { metadata: { files: [{ file: 'a.ts', patch }] } })).toEqual([
        { kind: 'tool', tool: '← Edit', text: 'a.ts' },
        { kind: 'result', text: diff, format: 'diff' },
      ]);
      expect(tool('write', { path: 'b.ts', content: 'one\ntwo' })).toEqual([
        { kind: 'tool', tool: '# Wrote', text: 'b.ts' },
        { kind: 'result', text: '@@ -1,2 +1,2 @@\n one\n two', format: 'diff' },
      ]);
      const files = [
        { file: '/work/a.ts', patch, status: 'modified' },
        { file: 'new.ts', from: 'old.ts', patch: '', status: 'moved' },
      ];
      const patched = drawn(message([part('patch', { patchText: 'x' }, { metadata: { files } })]));
      expect(patched).toEqual([
        { kind: 'tool', tool: '← Patched', text: 'a.ts', call: 'm:0.0' },
        { kind: 'result', text: diff, format: 'diff', call: 'm:0.0' },
        { kind: 'tool', tool: '# Moved', text: 'old.ts → new.ts', call: 'm:0.1' },
      ]);
      expect(tool('patch', { patchText: 'x' })).toEqual([{ kind: 'tool', tool: '← Patch', text: '' }]);
    });

    it('draws todos, questions and a script', () => {
      const todos = [
        { content: 'Fix', status: 'completed' },
        { content: 'Test', status: 'in_progress' },
        { content: 'Ship', status: 'pending' },
      ];
      expect(tool('todowrite', { todos })).toEqual([
        { kind: 'tool', tool: '# Todos', text: '' },
        { kind: 'result', text: '[✓] Fix\n[•] Test\n[ ] Ship' },
      ]);
      expect(tool('todowrite', { todos: [] })).toEqual([{ kind: 'tool', tool: '⚙ Cleared todos', text: '' }]);
      const questions = [{ question: 'Which name?' }, { question: 'And when?' }];
      expect(tool('question', { questions }, { metadata: { answers: [['A', 'B'], []] } })[1]).toEqual({
        kind: 'result',
        text: 'Which name?\nA, B\n\nAnd when?\n(no answer)',
      });
      expect(tool('question', { questions })).toEqual([{ kind: 'tool', tool: '→ Asked', text: '2 questions' }]);
      const toolCalls = [
        { tool: 'read', input: { path: 'a' }, status: 'completed' },
        { tool: 'shell', status: 'error' },
      ];
      expect(tool('execute', {}, { metadata: { toolCalls, error: true }, content: text('boom') })).toEqual([
        { kind: 'tool', tool: '✗ execute', text: '' },
        { kind: 'result', text: '› read {"path":"a"}\n✗ shell {}\n↳ boom', failed: true },
      ]);
    });

    it("cuts a script call's long input at 200 characters, never inside a string", () => {
      const line = (input: unknown) => {
        const toolCalls = [
          { tool: 'shell', input, status: 'completed' },
          { tool: 'read', input: { path: 'b' }, status: 'completed' },
        ];
        const r = tool('execute', {}, { metadata: { toolCalls } })[1]!;
        expect(r).not.toHaveProperty('truncated');
        const [first, ...later] = r.text.split('\n');
        expect(later).toEqual(['› read {"path":"b"}']);
        return first;
      };
      const long = 'made-up-token-value'.repeat(20);
      expect(line({ a: 'short', token: long })).toBe('› shell {"a":"short","token":…');
      // An escaped quote does not end the string, and a key is a string too.
      expect(line({ token: `"${long}` })).toBe('› shell {"token":…');
      expect(line({ [long]: 1 })).toBe('› shell {…');
      // A cut between strings keeps the 200 characters.
      const list = Array.from({ length: 150 }, () => 1);
      expect(line(list)).toBe(`› shell ${JSON.stringify(list).slice(0, 200)}…`);
      // 200 characters fit whole.
      const fits = 'x'.repeat(192);
      expect(line({ a: fits })).toBe(`› shell {"a":"${fits}"}`);
    });

    it('links a subagent call to its session', () => {
      const call = (input: Record<string, unknown>) =>
        drawn(message([part('subagent', input, { metadata: { sessionID: 'ses_child' } })]));
      expect(call({ agent: 'code-review', description: 'Find callers' })).toEqual([
        { kind: 'tool', tool: 'Code-Review Subagent —', text: 'Find callers', call: 'ses_child' },
      ]);
      expect(call({ sessionID: 'ses_child', description: 'Look again' })).toEqual([
        { kind: 'tool', tool: '↳ Continue subagent —', text: 'Look again', call: 'm:0' },
      ]);
    });

    it('draws what the CLI told the agent as a notice, never as typed by a person', () => {
      const said = (metadata: unknown, description?: string) =>
        drawn({ id: 'y', type: 'synthetic', time: { created: 1 }, text: 'SECRET', metadata, description });
      const sub = { source: 'subagent', agent: 'General' };
      expect(said({ ...sub, state: 'completed' }, 'Find callers')).toEqual([
        { kind: 'notice', text: '↳ General finished · Find callers' },
      ]);
      expect(said({ ...sub, state: 'error' }, 'Find callers')).toEqual([
        { kind: 'notice', text: '! General failed · Find callers' },
      ]);
      expect(said({ source: 'shell', state: 'cancelled' }, 'pnpm dev')).toEqual([
        { kind: 'notice', text: '! Shell cancelled · pnpm dev' },
      ]);
      expect(said({}, 'Instructions updated')).toEqual([{ kind: 'notice', text: '◈ Instructions updated' }]);
      expect(said({})).toEqual([]);
    });

    it('draws the end of a turn, an error, a compaction, a skill and a command a person ran', () => {
      const last = { agent: 'build', finish: 'stop', model: { id: 'org/model-a' } };
      expect(drawn(message(text('Done.'), last)).at(-1)).toEqual({
        kind: 'notice',
        text: 'Build · org/model-a · 661ms',
      });
      expect(drawn(message(text('More'), { ...last, finish: 'tool-calls' }))).toHaveLength(1);
      expect(drawn(message([], { error: { message: 'no credit' } }))).toEqual([
        { kind: 'notice', text: 'Error: no credit' },
      ]);
      const time = { created: 1 };
      expect(drawn({ id: 'k', type: 'compaction', status: 'completed', time })).toEqual([
        { kind: 'notice', text: 'Compaction' },
      ]);
      expect(drawn({ id: 'k', type: 'skill', name: 'pdf', time })).toEqual([{ kind: 'notice', text: '→ Skill pdf' }]);
      expect(drawn({ id: 'k', type: 'shell', status: 'exited', command: 'ls', output: { output: 'a.ts' } })).toEqual([
        { kind: 'tool', tool: '$', text: 'ls', call: 'k' },
        { kind: 'result', text: 'a.ts', call: 'k' },
      ]);
      expect(drawn({ id: 'k', type: 'shell', status: 'running', command: 'ls' })).toEqual([]);
    });

    it('reads the directory, the parent and the turn start from the export itself', () => {
      const doc = {
        info: { id: 'ses_child', parentID: SESSION, location: { directory: '/work' } },
        messages: [
          {
            id: 'u',
            type: 'user',
            time: { created: 1000 },
            text: 'You are a subagent spawned by another session.\nFind callers',
          },
          message([part('read', { path: '/work/a.ts' }), ...text('Two.')], {
            time: { created: 1100, completed: 66_000 },
          }),
          message(text('Bye'), { id: 'n', time: { created: 1, completed: 66_000 }, finish: 'stop', agent: 'general' }),
        ],
      };
      expect(entriesOf(JSON.stringify(doc), 'ses_child').map((e) => [e.text, e.parent])).toEqual([
        ['Find callers', 'ses_child'],
        ['a.ts', 'ses_child'],
        ['Two.', 'ses_child'],
        ['Bye', 'ses_child'],
        ['General · 1m 5s', 'ses_child'],
      ]);
    });
  });

  it('cuts a long text to 8000 bytes and marks it truncated', async () => {
    const row = JSON.stringify({
      info: {},
      messages: [{ id: 'big', time: { created: 1 }, type: 'user', text: 'é'.repeat(6000), files: [] }],
    });
    sendExport({ id: SESSION, text: row, stateDir, out });
    const last = (await sent()).at(-1)!;
    expect(Buffer.byteLength(last.text)).toBeLessThanOrEqual(8000);
    expect(last.truncated).toBe(true);
  });

  it('reduces the session id and skips an export that is not JSON', async () => {
    sendExport({ id: 'ses/../x y', text: `not json`, stateDir, out });
    expect(existsSync(out)).toBe(false);
    sendExport({ id: 'ses/../x y', text: fixture, stateDir, out });
    expect((await sent())[0]!.id).toBe('ses-..-x-y:msg_002');
  });

  describe('collectExports', () => {
    const sessions = JSON.stringify([{ id: 'ses_a' }, { id: 'ses_b' }]);

    it('gives each CLI call the time left of the budget and stops when it is spent', () => {
      const timeouts: number[] = [];
      const run = (args: string[], timeoutMs: number) => {
        timeouts.push(timeoutMs);
        if (args[1] === 'list') return sessions;
        const end = Date.now() + 80;
        while (Date.now() < end) {
          // Spend the budget.
        }
        return args.at(-1) ?? '';
      };
      expect(collectExports({ run, budgetMs: 50 })).toEqual([{ id: 'ses_a', text: 'ses_a' }]);
      expect(timeouts).toHaveLength(2);
      expect(timeouts.every((t) => t >= 1 && t <= 50)).toBe(true);
    });

    it('reads the real list shape (an array of sessions with ids) and skips an export that fails', () => {
      const run = (args: string[]) => {
        if (args[1] === 'list') return sessions;
        if (args.at(-1) === 'ses_a') throw new Error('gone');
        return 'x';
      };
      expect(collectExports({ run, budgetMs: 5000 })).toEqual([{ id: 'ses_b', text: 'x' }]);
    });

    it('keeps half of the budget for the extra (subagent) ids when the listed sessions would spend it all', () => {
      const many = JSON.stringify(Array.from({ length: 8 }, (_, i) => ({ id: `ses_l${i}` })));
      const run = (args: string[]) => {
        if (args[1] === 'list') return many;
        const end = Date.now() + 40;
        while (Date.now() < end) {
          // Each export takes 40 ms: the 8 listed ones alone would need 320 ms.
        }
        return 'x';
      };
      const stats = { extraTried: 0, extraDone: [] as string[] };
      const got = collectExports({ run, budgetMs: 200, extraIds: ['ses_c1'], stats });
      expect(got.filter((g) => !g.child).length).toBeLessThan(8);
      expect(got.at(-1)).toEqual({ id: 'ses_c1', text: 'x', child: true });
      expect(stats.extraDone).toEqual(['ses_c1']);
    });

    it('exports extra (subagent) ids after the listed ones as children, rotating the start, and skips unsafe ids', () => {
      const calls: string[] = [];
      const run = (args: string[]) => {
        if (args[1] === 'list') return sessions;
        calls.push(args.at(-1) ?? '');
        return 'x';
      };
      const stats = { extraTried: 0 };
      const got = collectExports({
        run,
        budgetMs: 5000,
        extraIds: ['ses_a', 'ses_c1', '--help', 'ses_c2'],
        extraStart: 1,
        stats,
      });
      expect(got.map((g) => [g.id, g.child === true])).toEqual([
        ['ses_a', false],
        ['ses_b', false],
        ['ses_c2', true],
        ['ses_c1', true],
      ]);
      expect(stats.extraTried).toBe(2);
    });
  });

  describe('flush', () => {
    const flush = (extra: Record<string, string> = {}) =>
      spawnSync(process.execPath, [script, 'flush'], {
        encoding: 'utf8',
        env: {
          PATH: `${stubs}:${process.env.PATH}`,
          HOME: home,
          AGENTDESK_STATE_DIR: stateDir,
          AGENTDESK_STATUS_OUT: out,
          STUB_LOG: join(home, 'stub.log'),
          ...extra,
        },
      });

    it('lists the sessions, exports each through the CLI and sends the new rows', async () => {
      await writeFile(join(home, 'stub.log'), '');
      await writeFile(join(home, 'export.json'), fixture);
      const r = flush({
        STUB_OPENCODE_SESSIONS: JSON.stringify([
          { id: SESSION, updated: 2, created: 1, projectId: 'project_001', directory: '/workspace' },
        ]),
        STUB_OPENCODE_EXPORT_FILE: join(home, 'export.json'),
      });
      expect(r.status).toBe(0);
      expect((await sent()).map((e) => e.kind)).toEqual(['user', 'tool', 'result', 'agent', 'notice']);
      const calls = (await readFile(join(home, 'stub.log'), 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { argv: string[] });
      expect(calls.map((c) => c.argv.slice(0, 3))).toEqual([
        ['session', 'list', '--standalone'],
        ['session', 'export', '--standalone'],
      ]);
      expect(calls[0]!.argv).toEqual(['session', 'list', '--standalone', '--format', 'json']);
      expect(calls[1]!.argv).toContain(SESSION);
    });

    it('prints a usage line once on the first flush and none on a second flush of the same export', async () => {
      await writeFile(join(home, 'stub.log'), '');
      await writeFile(join(home, 'export.json'), fixture);
      const env = {
        STUB_OPENCODE_SESSIONS: JSON.stringify([
          { id: SESSION, updated: 2, created: 1, projectId: 'project_001', directory: '/workspace' },
        ]),
        STUB_OPENCODE_EXPORT_FILE: join(home, 'export.json'),
      };
      expect(flush(env).status).toBe(0);
      expect((await usageSent()).map((l) => l.id)).toEqual([`${SESSION}:msg_004`]);
      expect(flush(env).status).toBe(0);
      expect((await usageSent()).map((l) => l.id)).toEqual([`${SESSION}:msg_004`]);
    });

    it('counts the usage of a subagent session the list does not show, sends its transcript under its call, and neither twice', async () => {
      const dir = join(home, 'exports');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${SESSION}.json`), fixture);
      const child = {
        info: { id: 'ses_child' },
        messages: [
          { id: 'msg_u', type: 'user', time: { created: 1 }, text: 'find the callers' },
          {
            ...assistant('msg_c1', { input: 7, output: 3, reasoning: 0, cache: { read: 0, write: 0 } }),
            content: [{ type: 'text', text: 'two callers' }],
          },
        ],
      };
      await writeFile(join(dir, 'ses_child.json'), JSON.stringify(child));
      await mkdir(stateDir, { recursive: true });
      await writeFile(
        join(stateDir, 'sessions.json'),
        JSON.stringify({ version: 1, ids: [SESSION, 'ses_child', '--help'] }),
      );
      const env = {
        STUB_LOG: join(home, 'stub.log'),
        STUB_OPENCODE_SESSIONS: JSON.stringify([{ id: SESSION }]),
        STUB_OPENCODE_EXPORT_DIR: dir,
      };
      await writeFile(join(home, 'stub.log'), '');
      expect(flush(env).status).toBe(0);
      expect((await usageSent()).map((l) => l.id)).toEqual([`${SESSION}:msg_004`, 'ses_child:msg_c1']);
      expect((await sent()).filter((e) => e.parent).map((e) => [e.text, e.parent])).toEqual([
        ['find the callers', 'ses_child'],
        ['two callers', 'ses_child'],
      ]);
      const total = (await sent()).length;
      expect(flush(env).status).toBe(0);
      expect(await usageSent()).toHaveLength(2);
      expect(await sent()).toHaveLength(total);
    });

    it('exports a finished subagent session once more, then never again', async () => {
      const dir = join(home, 'exports');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${SESSION}.json`), fixture);
      await writeFile(join(dir, 'ses_child.json'), JSON.stringify({ info: { id: 'ses_child' }, messages: [] }));
      await mkdir(stateDir, { recursive: true });
      await writeFile(
        join(stateDir, 'sessions.json'),
        JSON.stringify({ version: 1, ids: ['ses_child', 'ses_live'], done: ['ses_child'] }),
      );
      await writeFile(join(dir, 'ses_live.json'), JSON.stringify({ info: { id: 'ses_live' }, messages: [] }));
      const env = {
        STUB_LOG: join(home, 'stub.log'),
        STUB_OPENCODE_SESSIONS: JSON.stringify([{ id: SESSION }]),
        STUB_OPENCODE_EXPORT_DIR: dir,
      };
      const exported = async () =>
        (await readFile(join(home, 'stub.log'), 'utf8'))
          .split('\n')
          .filter(Boolean)
          .map((l) => (JSON.parse(l) as { argv: string[] }).argv)
          .filter((a) => a[1] === 'export')
          .map((a) => a.at(-1));
      await writeFile(join(home, 'stub.log'), '');
      expect(flush(env).status).toBe(0);
      expect(await exported()).toEqual([SESSION, 'ses_child', 'ses_live']);
      await writeFile(join(home, 'stub.log'), '');
      expect(flush(env).status).toBe(0);
      expect(await exported()).toEqual([SESSION, 'ses_live']);
    });

    it('exports a drained subagent session again once it runs again, and drains nothing while the lock is held', async () => {
      const dir = join(home, 'exports');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${SESSION}.json`), fixture);
      await writeFile(join(dir, 'ses_child.json'), JSON.stringify({ info: { id: 'ses_child' }, messages: [] }));
      await mkdir(stateDir, { recursive: true });
      const sessionsFile = join(stateDir, 'sessions.json');
      const env = {
        STUB_LOG: join(home, 'stub.log'),
        STUB_OPENCODE_SESSIONS: JSON.stringify([{ id: SESSION }]),
        STUB_OPENCODE_EXPORT_DIR: dir,
      };
      const exported = async () =>
        (await readFile(join(home, 'stub.log'), 'utf8'))
          .split('\n')
          .filter(Boolean)
          .map((l) => (JSON.parse(l) as { argv: string[] }).argv)
          .filter((a) => a[1] === 'export')
          .map((a) => a.at(-1));
      const drainedIds = async () =>
        existsSync(join(stateDir, 'sessions-cursor.json'))
          ? (JSON.parse(await readFile(join(stateDir, 'sessions-cursor.json'), 'utf8')) as { drained: string[] })
              .drained
          : [];
      // R2-2: a lock that is held (fresh) means the usage was not sent: nothing is drained, the child is exported again.
      await writeFile(sessionsFile, JSON.stringify({ version: 1, ids: ['ses_child'], done: ['ses_child'] }));
      await writeFile(join(stateDir, 'transcript.lock'), String(process.pid));
      await writeFile(join(home, 'stub.log'), '');
      expect(flush(env).status).toBe(0);
      expect(await drainedIds()).toEqual([]);
      await rm(join(stateDir, 'transcript.lock'), { force: true });
      // R2-1: drained by a flush, then running again (done cleared): the next flush exports it.
      await writeFile(join(home, 'stub.log'), '');
      expect(flush(env).status).toBe(0);
      expect(await exported()).toContain('ses_child');
      expect(await drainedIds()).toEqual(['ses_child']);
      await writeFile(join(home, 'stub.log'), '');
      expect(flush(env).status).toBe(0);
      expect(await exported()).not.toContain('ses_child');
      await writeFile(sessionsFile, JSON.stringify({ version: 1, ids: ['ses_child'], done: [] }));
      await writeFile(join(home, 'stub.log'), '');
      expect(flush(env).status).toBe(0);
      expect(await exported()).toContain('ses_child');
    });

    it('keeps usage ids when more than 20,000 entry ids were sent', async () => {
      await mkdir(stateDir, { recursive: true });
      const old = Array.from({ length: 20_000 }, (_, i) => `ses_x:old_${i}`);
      await writeFile(
        join(stateDir, 'transcript.json'),
        JSON.stringify({ version: 1, sent: ['usage:keep_me', ...old] }),
      );
      await writeFile(join(home, 'stub.log'), '');
      await writeFile(join(home, 'export.json'), fixture);
      const r = flush({
        STUB_OPENCODE_SESSIONS: JSON.stringify([{ id: SESSION }]),
        STUB_OPENCODE_EXPORT_FILE: join(home, 'export.json'),
      });
      expect(r.status).toBe(0);
      const state = JSON.parse(await readFile(join(stateDir, 'transcript.json'), 'utf8')) as { sent: string[] };
      expect(state.sent).toContain('usage:keep_me');
      expect(state.sent.filter((id) => !id.startsWith('usage:'))).toHaveLength(20_000);
    });

    it('skips a session id that is not a plain id (it would reach argv)', async () => {
      await writeFile(join(home, 'stub.log'), '');
      flush({ STUB_OPENCODE_SESSIONS: JSON.stringify([{ id: '--help' }, { id: 'a b' }, { id: 5 }]) });
      const calls = (await readFile(join(home, 'stub.log'), 'utf8')).split('\n').filter(Boolean);
      expect(calls).toHaveLength(1);
    });

    it('prints nothing and exits 0 when the CLI answers with junk or is missing', async () => {
      await writeFile(join(home, 'stub.log'), '');
      expect(flush({ STUB_OPENCODE_SESSIONS: 'junk' }).status).toBe(0);
      const none = spawnSync(process.execPath, [script, 'flush'], {
        encoding: 'utf8',
        env: { PATH: '/nonexistent', HOME: home, AGENTDESK_STATE_DIR: stateDir, AGENTDESK_STATUS_OUT: out },
      });
      expect(none.status).toBe(0);
      expect(existsSync(out)).toBe(false);
    });
  });
});
