import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { collectExports, mapEntry, mapUsage, rowsOf, sendExport, usageLine } from '../transcript.mjs';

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
  it('turns the recorded session export into a user row, a tool row and an agent row', async () => {
    sendExport({ id: SESSION, text: fixture, stateDir, out });
    expect(await sent()).toEqual([
      { id: `${SESSION}:msg_002`, at: iso(1795608094577), kind: 'user', text: 'say hi using bash' },
      { id: `${SESSION}:msg_003:0`, at: iso(1795608094586), kind: 'tool', tool: 'bash', text: 'echo hi' },
      { id: `${SESSION}:msg_004`, at: iso(1795608094692), kind: 'agent', text: 'All done.' },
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
    expect(await sent()).toHaveLength(3);
    const whole = JSON.parse(fixture) as { messages: unknown[] };
    whole.messages.push({
      id: 'msg_006',
      time: { created: 1795608094800, completed: 1795608094900 },
      type: 'assistant',
      content: [{ type: 'text', text: 'More' }],
    });
    sendExport({ id: SESSION, text: JSON.stringify(whole), stateDir, out });
    expect((await sent()).map((e) => e.text)).toEqual(['say hi using bash', 'echo hi', 'All done.', 'More']);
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

  it('maps tool parts of an assistant message to tool rows, after its text; the input is in state.input', () => {
    const row = {
      id: 'msg_9',
      time: { created: 1795596309714, completed: 1795596309999 },
      type: 'assistant',
      content: [
        { type: 'text', text: 'running' },
        { type: 'tool', id: 'c1', name: 'shell', state: { status: 'completed', input: { command: 'echo hi' } } },
        { type: 'tool', id: 'c2', name: 'edit', state: { status: 'completed', input: { path: 'a.ts' } } },
        { type: 'tool', id: 'c3', name: 'read', state: { status: 'running' } },
      ],
    };
    expect(mapEntry(row, SESSION)).toEqual([
      { id: `${SESSION}:msg_9`, at: iso(1795596309714), kind: 'agent', text: 'running' },
      { id: `${SESSION}:msg_9:1`, at: iso(1795596309714), kind: 'tool', tool: 'shell', text: 'echo hi' },
      { id: `${SESSION}:msg_9:2`, at: iso(1795596309714), kind: 'tool', tool: 'edit', text: '{"path":"a.ts"}' },
      { id: `${SESSION}:msg_9:3`, at: iso(1795596309714), kind: 'tool', tool: 'read', text: '' },
    ]);
  });

  it('marks a tool summary truncated only when it was cut at 200 chars', () => {
    const tool = (input: unknown) =>
      mapEntry(
        {
          id: 'm',
          time: { created: 1, completed: 2 },
          type: 'assistant',
          content: [{ type: 'tool', id: 'c', name: 'shell', state: { status: 'completed', input } }],
        },
        SESSION,
      )[0];
    expect(tool({ command: 'a'.repeat(200) })?.truncated).toBeUndefined();
    expect(tool({ command: 'a'.repeat(201) })?.truncated).toBe(true);
    expect(tool({ command: 'a'.repeat(201) })?.text).toHaveLength(200);
    expect(tool({ q: 'a'.repeat(300) })?.truncated).toBe(true);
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
      expect(got.filter((g) => !g.usageOnly).length).toBeLessThan(8);
      expect(got.at(-1)).toEqual({ id: 'ses_c1', text: 'x', usageOnly: true });
      expect(stats.extraDone).toEqual(['ses_c1']);
    });

    it('exports extra (subagent) ids after the listed ones as usage only, rotating the start, and skips unsafe ids', () => {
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
      expect(got.map((g) => [g.id, g.usageOnly === true])).toEqual([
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
      expect((await sent()).map((e) => e.kind)).toEqual(['user', 'tool', 'agent']);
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

    it('counts the usage of a subagent session the list does not show, sends none of its transcript, and none twice', async () => {
      const dir = join(home, 'exports');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${SESSION}.json`), fixture);
      const child = {
        info: { id: 'ses_child' },
        messages: [
          { id: 'msg_u', type: 'user', time: { created: 1 }, text: 'secret subagent prompt' },
          {
            ...assistant('msg_c1', { input: 7, output: 3, reasoning: 0, cache: { read: 0, write: 0 } }),
            content: [{ type: 'text', text: 'secret subagent reply' }],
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
      expect((await sent()).map((e) => e.text)).toEqual(['say hi using bash', 'echo hi', 'All done.']);
      expect(flush(env).status).toBe(0);
      expect(await usageSent()).toHaveLength(2);
      expect(await sent()).toHaveLength(3);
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

    it('keeps usage ids when more than 5000 entry ids were sent', async () => {
      await mkdir(stateDir, { recursive: true });
      const old = Array.from({ length: 5000 }, (_, i) => `ses_x:old_${i}`);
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
      expect(state.sent.filter((id) => !id.startsWith('usage:'))).toHaveLength(5000);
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
