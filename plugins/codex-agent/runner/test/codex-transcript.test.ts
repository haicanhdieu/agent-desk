import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { mapEntry, sendNew, sessionOf, transcriptStep } from '../transcript.mjs';

const script = join(import.meta.dirname, '..', 'transcript.mjs');
const fixture = join(import.meta.dirname, 'fixtures', 'codex-transcript', 'session.jsonl');
const SESSION = '00000000-0000-7000-8000-000000000001';
const FILE = `rollout-2026-11-25T08-15-54-${SESSION}.jsonl`;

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
let session: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codex-transcript-'));
  stateDir = join(home, '.agentdesk');
  out = join(home, 'out.log');
  const dir = join(home, '.codex', 'sessions', '2026', '11', '25');
  await mkdir(dir, { recursive: true });
  session = join(dir, FILE);
  await writeFile(session, await readFile(fixture, 'utf8'));
});

const decode = (line: string): Wire =>
  JSON.parse(Buffer.from(line.replace('agentdesk: transcript ', ''), 'base64').toString('utf8')) as Wire;
const sent = async (): Promise<Wire[]> =>
  existsSync(out)
    ? (await readFile(out, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          expect(l.startsWith('agentdesk: transcript ')).toBe(true);
          return decode(l);
        })
    : [];

const row = (ordinal: number, type: string, payload: Record<string, unknown>) =>
  `${JSON.stringify({ timestamp: '2026-01-01T00:00:09.000Z', ordinal, type, payload })}\n`;

describe('codex transcript adapter', () => {
  it('turns the recorded session into one prompt, one reply and the time it took (no duplicates from response_item)', async () => {
    sendNew({ paths: [session], stateDir, out });
    expect(await sent()).toEqual([
      { id: `${SESSION}:5`, at: '2026-01-01T00:00:05.000Z', kind: 'user', text: 'say hi' },
      { id: `${SESSION}:6`, at: '2026-01-01T00:00:06.000Z', kind: 'agent', text: 'Hello from mock' },
      { id: `${SESSION}:10`, at: '2026-01-01T00:00:09.000Z', kind: 'notice', text: 'Worked for 6s' },
    ]);
  });

  describe('what the terminal shows', () => {
    const CWD = '/work/shop';
    const event = (payload: Record<string, unknown>) =>
      mapEntry(JSON.parse(row(9, 'event_msg', payload)), 's', { id: 's', cwd: CWD }).map(
        ({ id: _id, at: _at, ...rest }) => rest,
      );
    const item = (value: Record<string, unknown>) => event({ type: 'item_completed', thread_id: 's', item: value });
    const command = (value: Record<string, unknown>) =>
      item({
        type: 'CommandExecution',
        id: 'exec-1',
        command: ['/bin/sh', '-lc', 'pnpm test'],
        aggregated_output: 'ok\n',
        exit_code: 0,
        duration: { secs: 0, nanos: 12_400_000 },
        ...value,
      });

    it('draws a command with its output, exit code and time', () => {
      expect(command({})).toEqual([
        { kind: 'tool', tool: '$', text: 'pnpm test', call: 'exec-1' },
        { kind: 'result', text: 'ok', note: '✓ • 12ms', call: 'exec-1' },
      ]);
      expect(
        command({
          command: ['git', 'status', '-s', '-b'],
          aggregated_output: '\u001b[31mbad\u001b[0m',
          exit_code: 2,
          duration: { secs: 1, nanos: 160_000_000 },
        }),
      ).toEqual([
        { kind: 'tool', tool: '$', text: 'git status -s -b', call: 'exec-1' },
        { kind: 'result', text: 'bad', failed: true, note: '✗ (2) • 1.16s', call: 'exec-1' },
      ]);
      expect(command({ aggregated_output: '', duration: { secs: 62, nanos: 0 } })[1]).toMatchObject({
        text: '(no output)',
        note: '✓ • 1m 02s',
      });
      expect(command({ command: 'ls', exit_code: null, duration: null })).toMatchObject([
        { text: 'ls' },
        { failed: true, note: '✗' },
      ]);
    });

    it('cuts a long output to whole lines and says how many follow', () => {
      const lines = Array.from({ length: 1000 }, (_, i) => `line ${i}`);
      const r = command({ aggregated_output: lines.join('\n') })[1]!;
      const kept = r.text.split('\n');
      expect(Buffer.byteLength(r.text)).toBeLessThanOrEqual(4000);
      expect(kept).toEqual(lines.slice(0, kept.length));
      expect(r).toMatchObject({ truncated: true, moreLines: 1000 - kept.length });
    });

    it('cuts a first line that is too long on its own at 4,000 bytes, between characters', () => {
      const cut = (output: string) => {
        const { kind: _kind, note: _note, call: _call, ...rest } = command({ aggregated_output: output })[1]!;
        return rest;
      };
      const long = `a${'é'.repeat(3000)}\nb\nc`;
      expect(cut(long)).toEqual({ text: `a${'é'.repeat(1999)}`, truncated: true, moreLines: 2 });
      expect(cut('x'.repeat(4001))).toEqual({ text: 'x'.repeat(4000), truncated: true });
      expect(cut('x'.repeat(4000))).toEqual({ text: 'x'.repeat(4000) });
    });

    it('draws changed files with line counts and a diff', () => {
      const update = { type: 'update', unified_diff: '@@ -1,2 +1,2 @@\n a\n-b\n+c\n', move_path: null };
      const change = (changes: Record<string, unknown>, rest = {}) =>
        item({ type: 'FileChange', id: 'f1', changes, status: 'completed', stdout: '', stderr: '', ...rest });
      expect(change({ [`${CWD}/a.ts`]: update })).toEqual([
        { kind: 'tool', tool: '• Edited', text: 'a.ts (+1 -1)', call: 'f1' },
        { kind: 'result', text: '@@ -1,2 +1,2 @@\n a\n-b\n+c', format: 'diff', call: 'f1' },
      ]);
      expect(change({ [`${CWD}/new.ts`]: { type: 'add', content: 'x\n' } })).toEqual([
        { kind: 'tool', tool: '• Added', text: 'new.ts (+1 -0)', call: 'f1' },
        { kind: 'result', text: '@@ -0,0 +1,1 @@\n+x', format: 'diff', call: 'f1' },
      ]);
      expect(
        change({
          [`${CWD}/b.ts`]: { type: 'delete', content: 'x\ny\n' },
          [`${CWD}/a.ts`]: { ...update, move_path: `${CWD}/z.ts` },
        }),
      ).toEqual([
        { kind: 'tool', tool: '• Edited', text: '2 files (+1 -3)', call: 'f1' },
        {
          kind: 'result',
          text: '└ a.ts → z.ts (+1 -1)\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n\n└ b.ts (+0 -2)\n@@ -1,2 +0,0 @@\n-x\n-y',
          format: 'diff',
          call: 'f1',
        },
      ]);
      expect(change({ [`${CWD}/a.ts`]: update }, { status: 'failed', stderr: 'patch rejected' })[1]).toEqual({
        kind: 'result',
        text: 'patch rejected',
        failed: true,
        call: 'f1',
      });
      expect(change({})).toEqual([]);
    });

    it('draws a subagent that started and completed, and a wait for one', () => {
      const activity = (kind: string) =>
        item({ type: 'SubAgentActivity', id: 'c1', kind, agent_thread_id: 'child-1', agent_path: '/root/find' });
      expect(activity('started')).toEqual([{ kind: 'tool', tool: '• Started', text: '`/root/find`', call: 'child-1' }]);
      expect(activity('completed')).toEqual([{ kind: 'notice', text: '• Completed `/root/find`' }]);
      expect(activity('other')).toEqual([]);
      expect(item({ type: 'CollabAgentToolCall', id: 'c2', tool: 'wait' })).toEqual([
        { kind: 'notice', text: '• Waited' },
      ]);
    });

    it('draws the other calls', () => {
      const mcp = { type: 'McpToolCall', id: 'm1', server: 'wiki', tool: 'search', arguments: { q: 'a' } };
      expect(item({ ...mcp, status: 'completed', result: { content: [{ type: 'text', text: 'found' }] } })).toEqual([
        { kind: 'tool', tool: '• Called', text: 'wiki.search({"q":"a"})', call: 'm1' },
        { kind: 'result', text: 'found', call: 'm1' },
      ]);
      expect(item({ ...mcp, status: 'failed', error: { message: 'no access' } })[1]).toEqual({
        kind: 'result',
        text: 'no access',
        failed: true,
        call: 'm1',
      });
      expect(item({ ...mcp, arguments: { q: 'a'.repeat(300) } })[0]).toMatchObject({ truncated: true });
      expect(item({ type: 'WebSearch', id: 'w1', query: 'excel bom' })).toEqual([
        { kind: 'tool', tool: '• Searched the web', text: 'excel bom', call: 'w1' },
      ]);
      expect(item({ type: 'ImageView', id: 'i1', path: `${CWD}/shot.png` })).toEqual([
        { kind: 'tool', tool: '• Viewed Image', text: 'shot.png', call: 'i1' },
      ]);
      expect(item({ type: 'ContextCompaction', id: 'x' })).toEqual([{ kind: 'notice', text: '• Context compacted' }]);
      expect(item({ type: 'Reasoning', id: 'r', summary_text: ['secret'] })).toEqual([]);
    });

    it('draws the end of a turn: how long it took, why it failed, or that it was interrupted', () => {
      const took = (ms: number) => event({ type: 'task_complete', duration_ms: ms })[0]?.text;
      expect([449, 2100, 65_000, 3_723_000].map(took)).toEqual([
        'Worked for <1s',
        'Worked for 2s',
        'Worked for 1m 05s',
        'Worked for 1h 02m 03s',
      ]);
      expect(event({ type: 'task_complete', duration_ms: 10, error: { message: '401 Unauthorized' } })).toEqual([
        { kind: 'notice', text: '■ 401 Unauthorized' },
        { kind: 'notice', text: 'Worked for <1s' },
      ]);
      expect(event({ type: 'turn_aborted' })).toEqual([{ kind: 'notice', text: '■ Conversation interrupted' }]);
    });
  });

  it("sends a subagent's session under the call that started it, without the history copied from its parent", async () => {
    const child = '00000000-0000-7000-8000-00000000000c';
    const path = join(home, `rollout-2026-11-25T08-16-00-${child}.jsonl`);
    const said = (ordinal: number, thread: string, text: string) =>
      row(ordinal, 'event_msg', {
        type: 'item_completed',
        thread_id: thread,
        item: { type: 'AgentMessage', content: [{ type: 'Text', text }] },
      });
    const meta = (id: string, rest = {}) => row(0, 'session_meta', { id, cwd: '/work', ...rest });
    await writeFile(
      path,
      meta(child, { parent_thread_id: SESSION, thread_source: 'subagent' }) +
        meta(SESSION) +
        said(1, SESSION, 'from the parent') +
        said(2, child, 'Two callers'),
    );
    sendNew({ paths: [path], stateDir, out });
    // The parent is remembered: a later read no longer sees the first line.
    await appendFile(path, said(3, child, 'All done'));
    sendNew({ paths: [path], stateDir, out });
    expect((await sent()).map(({ id, text, parent }) => ({ id, text, parent }))).toEqual([
      { id: `${child}:2`, text: 'Two callers', parent: child },
      { id: `${child}:3`, text: 'All done', parent: child },
    ]);
    expect(sessionOf(JSON.parse(meta(SESSION)))).toEqual({ id: SESSION, cwd: '/work' });
    expect(sessionOf({ type: 'other' })).toBeUndefined();
  });

  it("reads a file's first line again when the saved state is from before sessions were kept", async () => {
    const child = '00000000-0000-7000-8000-00000000000c';
    const path = join(home, `rollout-2026-11-25T08-16-00-${child}.jsonl`);
    const first = row(0, 'session_meta', { id: child, cwd: '/work', parent_thread_id: SESSION });
    const item = { type: 'AgentMessage', content: [{ type: 'Text', text: 'Resumed' }] };
    await writeFile(path, first + row(1, 'event_msg', { type: 'item_completed', thread_id: child, item }));
    await mkdir(stateDir, { recursive: true });
    const state = { version: 1, files: { [path]: { offset: Buffer.byteLength(first) } } };
    await writeFile(join(stateDir, 'transcript.json'), JSON.stringify(state));
    sendNew({ paths: [], stateDir, out });
    expect(await sent()).toMatchObject([{ text: 'Resumed', parent: child }]);
  });

  it('skips meta, reasoning, developer messages and unknown shapes', () => {
    const p = SESSION;
    for (const [type, payload] of [
      ['session_meta', { id: 'x' }],
      ['turn_context', {}],
      ['response_item', { type: 'reasoning', summary: [] }],
      ['response_item', { type: 'custom_tool_call', name: 'exec', input: 'await tools.exec_command()' }],
      [
        'response_item',
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'secret rules' }] },
      ],
      ['event_msg', { type: 'token_count' }],
      [
        'event_msg',
        { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text: '  ' }] } },
      ],
    ] as const) {
      expect(mapEntry(JSON.parse(row(3, type, payload)), p)).toEqual([]);
    }
    expect(mapEntry(null, p)).toEqual([]);
    expect(mapEntry({ type: 'event_msg', payload: {} }, p)).toEqual([]);
  });

  it('sends only new complete lines on the next call and never resends', async () => {
    sendNew({ paths: [session], stateDir, out });
    sendNew({ paths: [session], stateDir, out });
    expect(await sent()).toHaveLength(3);
    await appendFile(
      session,
      row(20, 'event_msg', {
        type: 'item_completed',
        item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'More' }] },
      }),
    );
    await appendFile(session, '{"partial":');
    sendNew({ paths: [session], stateDir, out });
    expect((await sent()).map((e) => e.text)).toEqual(['say hi', 'Hello from mock', 'Worked for 6s', 'More']);
  });

  it('cuts a long text to 8000 bytes and marks it truncated', async () => {
    await appendFile(
      session,
      row(30, 'event_msg', {
        type: 'item_completed',
        item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'é'.repeat(6000) }] },
      }),
    );
    sendNew({ paths: [session], stateDir, out });
    const last = (await sent()).at(-1)!;
    expect(Buffer.byteLength(last.text)).toBeLessThanOrEqual(8000);
    expect(last.truncated).toBe(true);
  });

  it('transcriptStep takes the path from a hook input under HOME and ignores one outside', async () => {
    const env = { HOME: home, AGENTDESK_STATE_DIR: stateDir, AGENTDESK_STATUS_OUT: out };
    transcriptStep({ transcript_path: '/etc/passwd' }, env);
    transcriptStep({ nothing: true }, env);
    expect(await sent()).toEqual([]);
    transcriptStep({ transcript_path: session }, env);
    expect(await sent()).toHaveLength(3);
  });

  it("transcriptStep also takes a subagent's own path from the hook that says it stopped", async () => {
    const env = { HOME: home, AGENTDESK_STATE_DIR: stateDir, AGENTDESK_STATUS_OUT: out };
    const child = join(home, 'rollout-2026-11-25T08-16-00-00000000-0000-7000-8000-00000000000c.jsonl');
    const item = { type: 'AgentMessage', content: [{ type: 'Text', text: 'From the subagent' }] };
    await writeFile(child, row(1, 'event_msg', { type: 'item_completed', item }));
    transcriptStep({ transcript_path: session, agent_transcript_path: '/etc/passwd' }, env);
    expect(await sent()).toHaveLength(3);
    transcriptStep({ transcript_path: session, agent_transcript_path: child }, env);
    expect((await sent()).at(-1)?.text).toBe('From the subagent');
  });

  it('flush sends the newest session file under CODEX_HOME and exits 0', async () => {
    const r = spawnSync(process.execPath, [script, 'flush'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home, AGENTDESK_STATE_DIR: stateDir, AGENTDESK_STATUS_OUT: out },
    });
    expect(r.status).toBe(0);
    expect((await sent()).map((e) => e.kind)).toEqual(['user', 'agent', 'notice']);
  });

  it('flush honours CODEX_HOME', async () => {
    const other = join(home, 'elsewhere');
    await mkdir(join(other, 'sessions', '2026'), { recursive: true });
    await writeFile(
      join(other, 'sessions', '2026', FILE),
      row(1, 'event_msg', {
        type: 'item_completed',
        item: { type: 'UserMessage', content: [{ type: 'text', text: 'from other home' }] },
      }),
    );
    spawnSync(process.execPath, [script, 'flush'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CODEX_HOME: other,
        AGENTDESK_STATE_DIR: stateDir,
        AGENTDESK_STATUS_OUT: out,
      },
    });
    expect((await sent()).map((e) => e.text)).toEqual(['from other home']);
  });

  it('flush with no session file prints nothing and exits 0', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'codex-empty-'));
    const r = spawnSync(process.execPath, [script, 'flush'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: empty,
        AGENTDESK_STATE_DIR: join(empty, 's'),
        AGENTDESK_STATUS_OUT: join(empty, 'o'),
      },
    });
    expect(r.status).toBe(0);
    expect(existsSync(join(empty, 'o'))).toBe(false);
  });
});
