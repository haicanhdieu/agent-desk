import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, realpath, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { duration, fitText, mapEntry, plainOutput, sendNew, transcriptStep, wireLine } from '../transcript.mjs';

const script = join(import.meta.dirname, '..', 'transcript.mjs');
const fixtures = join(import.meta.dirname, 'fixtures', 'claude-transcript');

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
  moreLines?: number;
}

let home: string;
let stateDir: string;
let out: string;

beforeEach(async () => {
  // realpath: on macOS tmpdir() is under the /var symlink, but the runner encodes the real cwd into the project dir name.
  home = await realpath(await mkdtemp(join(tmpdir(), 'claude-transcript-')));
  stateDir = join(home, '.agentdesk');
  out = join(home, 'out.log');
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

const copyFixture = async (name: string, to = join(home, `${name}`)) => {
  await writeFile(to, await readFile(join(fixtures, name), 'utf8'));
  return to;
};

const at = (n: number) => `2026-11-19T10:00:${String(n).padStart(2, '0')}.000Z`;

describe('claude transcript adapter', () => {
  it('maps the fixture session to the expected wire entries', async () => {
    const path = await copyFixture('session.jsonl');
    sendNew({ paths: [path], stateDir, out });
    expect(await sent()).toEqual([
      { id: 'u1:0', at: at(1), kind: 'user', text: 'Fix the failing tests' },
      { id: 'a3:1', at: at(3), kind: 'agent', text: 'I will run the tests.' },
      { id: 'a3:2', at: at(3), kind: 'tool', tool: 'Bash', text: 'dotnet test', call: 't1' },
      { id: 'u4:0', at: at(4), kind: 'result', text: 'Passed! 12 tests', call: 't1' },
      { id: 'a5:0', at: at(5), kind: 'tool', tool: 'Update', text: 'src/a.ts', call: 't2' },
      { id: 'a5:1', at: at(5), kind: 'tool', tool: 'Write', text: 'src/b.ts', call: 't3' },
      { id: 'a5:2', at: at(5), kind: 'tool', tool: 'Read', text: 'src/c.ts', call: 't4' },
      { id: 'a5:3', at: at(5), kind: 'tool', tool: 'Search', text: 'pattern: "foo"', call: 't5' },
      { id: 'u6:0', at: at(6), kind: 'user', text: 'Also update the docs' },
      { id: 's7:0', at: at(7), kind: 'notice', text: 'Conversation compacted' },
      { id: 'a9:0', at: at(9), kind: 'notice', text: 'API Error: 401 invalid credential' },
      { id: 'a11:0', at: at(11), kind: 'agent', text: 'Done.' },
    ]);
  });

  it('skips thinking, meta, summary and unknown shapes', async () => {
    const path = await copyFixture('session.jsonl');
    sendNew({ paths: [path], stateDir, out });
    const text = await readFile(out, 'utf8');
    const all = text
      .split('\n')
      .filter(Boolean)
      .map((l) => Buffer.from(l.replace('agentdesk: transcript ', ''), 'base64').toString('utf8'))
      .join('\n');
    for (const hidden of ['SECRET-THINKING-TEXT', 'Caveat', 'SECRET-SUMMARY', 'SECRET-SYSTEM', 'weird']) {
      expect(all).not.toContain(hidden);
    }
    expect(mapEntry({ weird: 'shape', uuid: 'x' })).toEqual([]);
    expect(mapEntry(null)).toEqual([]);
    expect(mapEntry({ type: 'assistant', uuid: 'x', message: { content: 'not an array' } })).toEqual([]);
  });

  it("an other tool's summary is the first 200 chars of its arguments", () => {
    const input = (n: number) => ({ q: 'a'.repeat(n - 'q: ""'.length) });
    const run = (n: number) =>
      mapEntry({
        type: 'assistant',
        uuid: 'a1',
        message: { content: [{ type: 'tool_use', name: 'Other', input: input(n) }] },
      });
    expect(run(200)[0]?.text).toBe(`q: "${input(200).q}"`);
    expect(run(200)[0]?.text).toHaveLength(200);
    expect(run(201)[0]?.text).toBe(`q: "${input(201).q}`);
  });

  it('marks an other tool summary truncated only when it was cut at 200 chars', () => {
    const input = (n: number) => ({ q: 'a'.repeat(n - 'q: ""'.length) });
    const run = (n: number) =>
      mapEntry({
        type: 'assistant',
        uuid: 'a1',
        message: { content: [{ type: 'tool_use', name: 'Other', input: input(n) }] },
      });
    expect(run(200)[0]?.truncated).toBeUndefined();
    expect(run(201)[0]?.truncated).toBe(true);
  });

  it('cuts at 8000 bytes with truncated', () => {
    const encode = (t: string) => Buffer.from(JSON.stringify({ text: t })).toString('base64');
    expect(fitText('a'.repeat(8000), encode)).toEqual({ text: 'a'.repeat(8000), truncated: false });
    const cut = fitText('a'.repeat(8001), encode);
    expect(cut.truncated).toBe(true);
    expect(Buffer.byteLength(cut.text)).toBeLessThanOrEqual(8000);
    const line = wireLine({ id: 'a', kind: 'agent', text: 'a'.repeat(8001) });
    expect(decode(line).truncated).toBe(true);
    expect(decode(wireLine({ id: 'a', kind: 'agent', text: 'a'.repeat(8000) })).truncated).toBeUndefined();
  });

  it('cuts on a code point boundary', () => {
    const encode = (t: string) => Buffer.from(JSON.stringify({ text: t })).toString('base64');
    expect(fitText('a'.repeat(7999) + '😀', encode)).toEqual({ text: 'a'.repeat(7999), truncated: true });
    const entry = decode(wireLine({ id: 'a', kind: 'agent', text: 'a'.repeat(7999) + '😀' }));
    expect(entry.text).toBe('a'.repeat(7999));
    expect(entry.truncated).toBe(true);
  });

  it.each([
    ['quotes', '"'.repeat(8000)],
    ['newlines', '\n'.repeat(8000)],
  ])('the encoded line of a quote-heavy 8,000-byte message stays within 12,000 base64 chars (%s)', (_n, text) => {
    const line = wireLine({ id: 'a1:0', at: at(1), kind: 'agent', text });
    const body = line.replace('agentdesk: transcript ', '');
    expect(body.length).toBeLessThanOrEqual(12000);
    const entry = decode(line);
    expect(entry.truncated).toBe(true);
    expect(entry.text.length).toBeGreaterThan(0);
    expect(entry.text).toBe(text.slice(0, entry.text.length));
  });

  it('keeps offsets across two runs (resume)', async () => {
    const path = await copyFixture('session.jsonl');
    sendNew({ paths: [path], stateDir, out });
    const first = (await sent()).length;
    expect(sendNew({ paths: [path], stateDir, out })).toBe(0);
    await appendFile(
      path,
      `${JSON.stringify({ type: 'user', uuid: 'n1', message: { content: 'more' } })}\n${JSON.stringify({ type: 'assistant', uuid: 'n2', message: { content: [{ type: 'text', text: 'ok' }] } })}\n`,
    );
    expect(sendNew({ paths: [path], stateDir, out })).toBe(2);
    const all = await sent();
    expect(all).toHaveLength(first + 2);
    expect(all.slice(-2).map((e) => e.id)).toEqual(['n1:0', 'n2:0']);
  });

  it('does not send a partial last line until it is complete', async () => {
    const path = join(home, 'p.jsonl');
    const line = JSON.stringify({ type: 'user', uuid: 'p1', message: { content: 'hi' } });
    await writeFile(path, line.slice(0, 10));
    expect(sendNew({ paths: [path], stateDir, out })).toBe(0);
    await writeFile(path, `${line}\n`);
    expect(sendNew({ paths: [path], stateDir, out })).toBe(1);
  });

  it('the lock stops a concurrent send from sending an entry twice', async () => {
    const path = await copyFixture('session.jsonl');
    await mkdir(stateDir, { recursive: true });
    const lock = join(stateDir, 'transcript.lock');
    await writeFile(lock, 'held');
    expect(sendNew({ paths: [path], stateDir, out })).toBe(0);
    expect(await sent()).toEqual([]);
    const old = new Date(Date.now() - 10 * 60_000);
    await utimes(lock, old, old);
    expect(sendNew({ paths: [path], stateDir, out })).toBeGreaterThan(0);
    expect(existsSync(lock)).toBe(false);
  });

  it('a send with waitMs waits for a lock that is released and then sends', async () => {
    const path = await copyFixture('session.jsonl');
    await mkdir(stateDir, { recursive: true });
    const lock = join(stateDir, 'transcript.lock');
    await writeFile(lock, 'held');
    const release = `setTimeout(() => require('node:fs').unlinkSync(${JSON.stringify(lock)}), 200)`;
    const child = spawn(process.execPath, ['-e', release], { stdio: 'ignore' });
    try {
      expect(sendNew({ paths: [path], stateDir, out, waitMs: 2000 })).toBeGreaterThan(0);
    } finally {
      child.kill();
    }
  });

  it('a send with waitMs gives up after the wait when the lock stays fresh', async () => {
    const path = await copyFixture('session.jsonl');
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, 'transcript.lock'), 'held');
    const started = Date.now();
    expect(sendNew({ paths: [path], stateDir, out, waitMs: 300 })).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  });

  it('flush takes over a lock left by a killed hook after a few seconds', async () => {
    const repo = join(home, 'work', 'my.repo');
    await mkdir(repo, { recursive: true });
    const projectDir = join(home, '.claude', 'projects', repo.replace(/[^A-Za-z0-9]/g, '-'));
    await mkdir(projectDir, { recursive: true });
    await copyFixture('session.jsonl', join(projectDir, 's.jsonl'));
    await mkdir(stateDir, { recursive: true });
    const lock = join(stateDir, 'transcript.lock');
    await writeFile(lock, 'held');
    const old = new Date(Date.now() - 4000);
    await utimes(lock, old, old);
    const r = spawnSync(process.execPath, [script, 'flush'], {
      cwd: repo,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home, AGENTDESK_STATUS_OUT: out },
    });
    expect(r.status).toBe(0);
    expect((await sent()).map((e) => e.id)).toContain('u1:0');
  });

  it('flush sends recorded paths plus the newest session file and exits 0 within 5 s', async () => {
    const repo = join(home, 'work', 'my.repo');
    await mkdir(repo, { recursive: true });
    const projectDir = join(home, '.claude', 'projects', repo.replace(/[^A-Za-z0-9]/g, '-'));
    await mkdir(projectDir, { recursive: true });
    const recorded = await copyFixture('session.jsonl', join(projectDir, 'old.jsonl'));
    const newest = await copyFixture('continue.jsonl', join(projectDir, 'new.jsonl'));
    const past = new Date(Date.now() - 60_000);
    await utimes(recorded, past, past);
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, 'transcript.json'), JSON.stringify({ files: { [recorded]: { offset: 0 } } }));
    const started = Date.now();
    const r = spawnSync(process.execPath, [script, 'flush'], {
      cwd: repo,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home, AGENTDESK_STATUS_OUT: out },
    });
    expect(r.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
    const ids = (await sent()).map((e) => e.id);
    expect(ids).toContain('u1:0');
    expect(ids).toContain('c1:0');
    expect(existsSync(newest)).toBe(true);
  });

  it('transcriptStep ignores a transcript_path outside HOME and never throws on bad input', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'outside-'));
    const outsideFile = await copyFixture('session.jsonl', join(outside, 's.jsonl'));
    const env = { HOME: home, AGENTDESK_STATE_DIR: stateDir, AGENTDESK_STATUS_OUT: out };
    transcriptStep({ transcript_path: outsideFile }, env);
    expect(await sent()).toEqual([]);
    expect(() => transcriptStep(null, env)).not.toThrow();
    expect(() => transcriptStep({ transcript_path: 42 }, env)).not.toThrow();
    expect(() => transcriptStep({ transcript_path: home }, env)).not.toThrow();
    const inside = await copyFixture('continue.jsonl');
    transcriptStep({ transcript_path: inside }, env);
    expect((await sent()).map((e) => e.id)).toEqual(['c1:0', 'c2:0']);
    expect(JSON.parse(await readFile(join(stateDir, 'transcript.json'), 'utf8'))).toMatchObject({
      files: { [inside]: { offset: expect.any(Number) as number } },
    });
  });

  describe('what the terminal shows', () => {
    const CWD = '/work/shop';
    const call = (name: string, input: unknown) =>
      mapEntry({
        type: 'assistant',
        uuid: 'a',
        cwd: CWD,
        message: { content: [{ type: 'tool_use', id: 't1', name, input }] },
      }).map(({ id: _id, call: _call, kind: _kind, ...rest }) => rest);
    const result = (toolUseResult: unknown, block: Record<string, unknown> = {}) =>
      mapEntry({
        type: 'user',
        uuid: 'u',
        toolUseResult,
        message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'model text', ...block }] },
      }).map(({ id: _id, call: _call, kind: _kind, ...rest }) => rest);
    const typed = (content: unknown) =>
      mapEntry({ type: 'user', uuid: 'u', message: { content } }).map(({ id: _id, ...rest }) => rest);

    it('names a call and its argument as the CLI does', () => {
      expect(call('Edit', { file_path: `${CWD}/src/a.ts` })).toEqual([{ tool: 'Update', text: 'src/a.ts' }]);
      expect(call('Read', { file_path: '/etc/hosts' })).toEqual([{ tool: 'Read', text: '/etc/hosts' }]);
      expect(call('Agent', { description: 'Find callers', prompt: 'long' })).toEqual([
        { tool: 'Agent', text: 'Find callers' },
      ]);
      expect(call('Skill', { skill: 'pdf' })).toEqual([{ tool: 'Skill', text: '/pdf' }]);
      expect(call('TaskStop', { task_id: 'x' })).toEqual([{ tool: 'Stop Task', text: '' }]);
      expect(call('WebFetch', { url: 'https://example.com', prompt: 'Sum up' })).toEqual([
        { tool: 'Fetch', text: 'url: "https://example.com", prompt: "Sum up"' },
      ]);
      expect(call('mcp__wiki__search', { q: 'a' })).toEqual([{ tool: 'wiki - search (MCP)', text: 'q: "a"' }]);
      expect(call('ToolSearch', { query: 'x' })).toEqual([]);
    });

    it('draws command output, empty output, background work and a failure', () => {
      expect(result({ stdout: '\u001b[32mok\u001b[0m\n', stderr: 'warn' })).toEqual([{ text: 'ok\nwarn' }]);
      expect(result({ stdout: '', stderr: '' })).toEqual([{ text: '(No output)' }]);
      expect(result({ stdout: '', stderr: '', backgroundTaskId: 'b1' })).toEqual([
        { text: 'Running in the background' },
      ]);
      expect(
        result('Error: Exit code 2\nno such file', { is_error: true, content: 'Exit code 2\nno such file' }),
      ).toEqual([{ text: 'Error: Exit code 2\nno such file', failed: true }]);
      expect(
        result(undefined, { is_error: true, content: '<tool_use_error>File not read yet</tool_use_error>' }),
      ).toEqual([{ text: 'Error: File not read yet', failed: true }]);
      expect(result(undefined, { content: [{ type: 'text', text: 'plain' }] })).toEqual([{ text: 'plain' }]);
      expect(result(undefined, { content: '<system-reminder>hidden</system-reminder>' })).toEqual([
        { text: '(No output)' },
      ]);
      expect(result({ matches: ['Read'], total_deferred_tools: 3 })).toEqual([]);
    });

    it('draws what was read, written and changed', () => {
      expect(result({ type: 'text', file: { content: 'a\nb\n' } })).toEqual([{ text: 'Read 2 lines' }]);
      expect(result({ type: 'create', content: 'one\ntwo\n' })).toEqual([
        { text: 'Wrote 2 lines\n@@ -1,2 +1,2 @@\n one\n two', format: 'diff' },
      ]);
      const patch = [
        { oldStart: 4, oldLines: 2, newStart: 4, newLines: 3, lines: [' a', '-b', '+c', '+d', '\\ No newline'] },
      ];
      expect(result({ structuredPatch: patch })).toEqual([
        { text: 'Added 2 lines, removed 1 line\n@@ -4,2 +4,3 @@\n a\n-b\n+c\n+d', format: 'diff' },
      ]);
      expect(result({ structuredPatch: [] })).toEqual([{ text: 'No changes', format: 'diff' }]);
    });

    it('never sends what a file tool gave the model, whatever its result looks like', () => {
      const cells = [{ cell_type: 'code', source: 'SECRET', outputs: ['SECRET'] }, { source: 'SECRET' }];
      expect(result({ type: 'notebook', file: { filePath: 'a.ipynb', cells } })).toEqual([{ text: 'Read 2 cells' }]);
      expect(result({ type: 'image', file: { base64: 'SECRET' } })).toEqual([{ text: 'Read image' }]);
      expect(result({ type: 'pdf', file: { base64: 'SECRET' } })).toEqual([{ text: 'Read PDF' }]);
      expect(result({ type: 'parts', file: { count: 2 } })).toEqual([{ text: 'Read file' }]);
      // No structured result at all: only the call says that a file was read.
      const after = (name: string, toolUseResult?: unknown) => {
        const calls = new Map<string, string>();
        mapEntry(
          { type: 'assistant', uuid: 'a', message: { content: [{ type: 'tool_use', id: 't1', name, input: {} }] } },
          undefined,
          calls,
        );
        const block = { type: 'tool_result', tool_use_id: 't1', content: '1→SECRET' };
        const got = mapEntry(
          { type: 'user', uuid: 'u', toolUseResult, message: { content: [block] } },
          undefined,
          calls,
        );
        expect(calls.size).toBe(0);
        return got.map((e) => e.text);
      };
      expect(after('Read')).toEqual(['Read file']);
      expect(after('Read', { display: '1→SECRET' })).toEqual(['Read file']);
      expect(after('Read', { stdout: '1→SECRET' })).toEqual(['Read file']);
      expect(after('Edit')).toEqual(['Updated file']);
      expect(after('Write')).toEqual(['Wrote file']);
      expect(after('NotebookEdit', { new_source: 'SECRET' })).toEqual(['Updated cell']);
      expect(after('Bash')).toEqual(['1→SECRET']);
    });

    it('keeps notes to the model out of results, failed ones too', () => {
      const content = 'gone<system-reminder>be careful</system-reminder>';
      expect(result(undefined, { content })).toEqual([{ text: 'gone' }]);
      expect(result('Error', { content, is_error: true })).toEqual([{ text: 'Error: gone', failed: true }]);
    });

    it('draws a skill, a started subagent and a finished one', () => {
      expect(result({ commandName: 'pdf', success: true })).toEqual([{ text: 'Loaded skill' }]);
      expect(result({ status: 'async_launched', agentId: 'x' })).toEqual([{ text: 'Backgrounded agent' }]);
      expect(result({ agentId: 'x', totalDurationMs: 65_000, totalToolUseCount: 1, totalTokens: 900 })).toEqual([
        { text: 'Done (1 tool use · 900 tokens · 1m 5s)' },
      ]);
      expect(result({ display: 'Shown as is' })).toEqual([{ text: 'Shown as is' }]);
    });

    it('cuts a long output to whole lines and says how many follow', () => {
      const lines = Array.from({ length: 1000 }, (_, i) => `line ${i}`);
      const [r] = result({ stdout: lines.join('\n'), stderr: '' });
      const kept = r!.text.split('\n');
      expect(Buffer.byteLength(r!.text)).toBeLessThanOrEqual(4000);
      expect(kept).toEqual(lines.slice(0, kept.length));
      expect(r).toMatchObject({ truncated: true, moreLines: 1000 - kept.length });
    });

    it('cuts a first line that is too long on its own at 4,000 bytes, between characters', () => {
      expect(result({ stdout: `a${'é'.repeat(3000)}\nb\nc` })).toEqual([
        { text: `a${'é'.repeat(1999)}`, truncated: true, moreLines: 2 },
      ]);
      expect(result({ stdout: 'x'.repeat(4001) })).toEqual([{ text: 'x'.repeat(4000), truncated: true }]);
      expect(result({ stdout: 'x'.repeat(4000) })).toEqual([{ text: 'x'.repeat(4000) }]);
    });

    it('never shows what Claude Code wrote itself as typed by a person', () => {
      const note = (extra = '') =>
        `<task-notification>\n<task-id>x</task-id>\n<summary>Agent "Find callers" finished</summary>\n<result>long</result>${extra}</task-notification>`;
      expect(typed(note('<usage><duration_ms>4200</duration_ms></usage>'))).toEqual([
        { kind: 'notice', text: '● Agent "Find callers" finished · 4s' },
      ]);
      expect(typed(note())).toEqual([{ kind: 'notice', text: '● Agent "Find callers" finished' }]);
      expect(typed('<task-notification></task-notification>')).toEqual([]);
      expect(
        typed(
          '<command-message>pdf</command-message>\n<command-name>/pdf</command-name>\n<command-args>a.pdf</command-args>',
        ),
      ).toEqual([{ kind: 'user', text: '/pdf a.pdf' }]);
      expect(typed('<bash-input>ls</bash-input>')).toEqual([{ kind: 'user', text: '! ls' }]);
      expect(typed('<bash-stdout>a.ts</bash-stdout><bash-stderr></bash-stderr>')).toEqual([
        { kind: 'result', text: 'a.ts' },
      ]);
      expect(typed('<local-command-stdout></local-command-stdout>')).toEqual([]);
      expect(typed('[Request interrupted by user for tool use]')).toEqual([{ kind: 'notice', text: '⎿ Interrupted' }]);
    });

    it('keeps a message typed while the agent was working, and how long a turn took', () => {
      const queued = (attachment: unknown) => mapEntry({ type: 'attachment', uuid: 'q', attachment });
      expect(queued({ type: 'queued_command', prompt: 'Also fix the docs' })).toEqual([
        { id: 'q:0', kind: 'user', text: 'Also fix the docs' },
      ]);
      expect(queued({ type: 'queued_command', prompt: [{ type: 'text', text: 'And tests' }] })).toEqual([
        { id: 'q:0', kind: 'user', text: 'And tests' },
      ]);
      expect(queued({ type: 'queued_command', prompt: 'hidden', isMeta: true })).toEqual([]);
      expect(queued({ type: 'todo_reminder' })).toEqual([]);
      expect(mapEntry({ type: 'system', subtype: 'turn_duration', uuid: 's', durationMs: 4100 })).toEqual([
        { id: 's:0', kind: 'notice', text: '✻ Worked for 4s' },
      ]);
    });

    it('prints a duration and strips terminal control sequences', () => {
      expect([900, 59_999, 61_000, 3_723_000].map(duration)).toEqual(['0s', '59s', '1m 1s', '1h 2m 3s']);
      expect(plainOutput('a\r\n10%\r100%\n\u001b]0;title\u0007b')).toBe('a\n100%\nb');
    });
  });

  it("sends a subagent's own log under the call that started it, and not without one", async () => {
    const path = await copyFixture('continue.jsonl');
    const dir = join(home, 'continue', 'subagents');
    await mkdir(dir, { recursive: true });
    const log = (uuid: string, text: string) =>
      `${JSON.stringify({ type: 'assistant', uuid, isSidechain: true, message: { content: [{ type: 'text', text }] } })}\n`;
    await writeFile(join(dir, 'agent-1.jsonl'), log('s1', 'Two callers'));
    await writeFile(join(dir, 'agent-1.meta.json'), JSON.stringify({ toolUseId: 'toolu_1' }));
    await writeFile(join(dir, 'agent-2.jsonl'), log('s2', 'no call known'));
    sendNew({ paths: [path], stateDir, out });
    expect((await sent()).filter((e) => e.id.startsWith('s'))).toEqual([
      { id: 's1:0', kind: 'agent', text: 'Two callers', parent: 'toolu_1' },
    ]);
  });

  it("keeps a subagent's entries until the file that names its call is whole", async () => {
    const path = await copyFixture('continue.jsonl');
    const dir = join(home, 'continue', 'subagents');
    await mkdir(dir, { recursive: true });
    const log = (uuid: string) =>
      `${JSON.stringify({ type: 'assistant', uuid, message: { content: [{ type: 'text', text: uuid }] } })}\n`;
    await writeFile(join(dir, 'agent-1.jsonl'), log('s1'));
    sendNew({ paths: [path], stateDir, out });
    await writeFile(join(dir, 'agent-1.meta.json'), '{"toolUse');
    await appendFile(join(dir, 'agent-1.jsonl'), log('s2'));
    sendNew({ paths: [path], stateDir, out });
    const ofSubagent = async () => (await sent()).filter((e) => e.parent).map((e) => e.id);
    expect(await ofSubagent()).toEqual([]);
    await writeFile(join(dir, 'agent-1.meta.json'), JSON.stringify({ toolUseId: 'toolu_1' }));
    sendNew({ paths: [path], stateDir, out });
    sendNew({ paths: [path], stateDir, out });
    expect(await ofSubagent()).toEqual(['s1:0', 's2:0']);
  });

  it('remembers across calls that a result belongs to a file read', async () => {
    const path = join(home, 's.jsonl');
    const line = (type: string, uuid: string, block: unknown) =>
      `${JSON.stringify({ type, uuid, message: { content: [block] } })}\n`;
    await writeFile(path, line('assistant', 'a', { type: 'tool_use', id: 't1', name: 'Read', input: {} }));
    sendNew({ paths: [path], stateDir, out });
    await appendFile(path, line('user', 'b', { type: 'tool_result', tool_use_id: 't1', content: 'SECRET' }));
    sendNew({ paths: [path], stateDir, out });
    expect((await sent()).map((e) => e.text)).toEqual(['', 'Read file']);
    expect(await readFile(join(stateDir, 'transcript.json'), 'utf8')).not.toContain('fileCalls');
  });
});
