import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM module without types
import { mapClaudeHook } from '../activity.mjs';

type Op = { kind: string; id: string; text?: string; status: string; source?: string; seq?: number };
type Line = { v: number; caps?: Record<string, string>; ops: Op[] };

const fixtureDir = join(import.meta.dirname, 'fixtures');
const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(fixtureDir, `${name}.json`), 'utf8'));
const hook = join(import.meta.dirname, '..', 'hook.mjs');
const lineBuilder = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  '..',
  'images',
  'runner',
  'agents',
  'activity-line.mjs',
);
const T0 = Date.parse('2026-12-17T10:00:00.000Z');

describe('claude activity mapper', () => {
  const map = (name: string, state: Record<string, unknown> = {}, now = T0): Op[] =>
    mapClaudeHook(fixture(name), state, now) as Op[];

  it.each([
    ['SubagentStart', 'activity-subagent-start', { kind: 'subagent', id: 'agent-a1', text: 'general-purpose' }],
    ['PreToolUse Bash', 'activity-pre-bash', { kind: 'action', id: 'current', text: 'Bash: Install dependencies' }],
  ])('%s maps to one running op', (_name, file, expected) => {
    const ops = map(file);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ ...expected, status: 'running' });
  });

  it('SubagentStart takes its text from the Agent call that came just before', () => {
    const state = {};
    map('activity-pre-agent', state);
    const [op] = map('activity-subagent-start', state);
    expect(op).toMatchObject({ text: 'Audit the login flow', source: 'delegated', status: 'running' });
  });

  it('SubagentStop closes the same item with the same text and an end time', () => {
    const state = {};
    map('activity-pre-agent', state);
    map('activity-subagent-start', state);
    const [op] = map('activity-subagent-stop', state, T0 + 60_000);
    expect(op).toMatchObject({ kind: 'subagent', id: 'agent-a1', text: 'Audit the login flow', status: 'completed' });
    expect(op).toMatchObject({ endedAt: '2026-12-17T10:01:00.000Z' });
  });

  it('a SubagentStop with an empty type produces no op', () => {
    expect(map('activity-subagent-stop-empty-type')).toEqual([]);
  });

  it('TaskCreate alone produces no op, the first update to in_progress produces a running declared task', () => {
    const state = {};
    expect(map('activity-task-create', state)).toEqual([]);
    const [op] = map('activity-task-start', state);
    expect(op).toMatchObject({
      kind: 'task',
      id: '1',
      text: 'Write the parser',
      status: 'running',
      source: 'declared',
    });
  });

  it('TaskUpdate completed closes the declared task', () => {
    const state = {};
    map('activity-task-create', state);
    map('activity-task-start', state);
    const [op] = map('activity-task-done', state, T0 + 5000);
    expect(op).toMatchObject({ kind: 'task', id: '1', status: 'completed', text: 'Write the parser' });
  });

  it('the observed action row is throttled to one per 2 seconds', () => {
    const state = {};
    expect(map('activity-pre-bash', state, T0)).toHaveLength(1);
    expect(map('activity-pre-bash', state, T0 + 1999)).toEqual([]);
    expect(map('activity-pre-bash', state, T0 + 2000)).toHaveLength(1);
  });

  it('the action text is one line with no newline from the description', () => {
    const payload = { ...fixture('activity-pre-bash'), tool_input: { description: 'a\nb\tc' } };
    const [op] = mapClaudeHook(payload, {}, T0) as Op[];
    expect(op?.text).toBe('Bash: a b c');
  });

  it('the action text never carries the command or the url, which can hold a token', () => {
    const withCommand = {
      ...fixture('activity-pre-bash'),
      tool_input: { command: 'curl -H "Authorization: Bearer abc123SECRET" https://api.example.test' },
    };
    const withUrl = {
      ...fixture('activity-pre-bash'),
      tool_name: 'WebFetch',
      tool_input: { url: 'https://api.example.test/x?token=abc123SECRET' },
    };
    const [a] = mapClaudeHook(withCommand, {}, T0) as Op[];
    const [b] = mapClaudeHook(withUrl, {}, T0) as Op[];
    expect(a?.text).toBe('Bash');
    expect(b?.text).toBe('WebFetch');
    expect(JSON.stringify([a, b])).not.toContain('abc123SECRET');
  });

  it('Stop maps shell background entries only, with no command and no close op', () => {
    const ops = map('activity-stop-shell');
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: 'background', id: 'bash-1', status: 'running', text: 'Start a long build' });
    expect(JSON.stringify(ops)).not.toContain('SECRET');
    expect(JSON.stringify(ops)).not.toContain('command');
  });

  it('names a shell job with no description Background shell', () => {
    const bare = {
      ...fixture('activity-stop-shell'),
      background_tasks: [{ type: 'shell', id: 'b', status: 'running' }],
    };
    expect((mapClaudeHook(bare, {}, T0) as Op[])[0]?.text).toBe('Background shell');
  });

  it('closes a shell job that is gone from a later Stop, once', () => {
    const state = {};
    map('activity-stop-shell', state);
    const later = { ...fixture('activity-stop-shell'), background_tasks: [] };
    const ops = mapClaudeHook(later, state, T0 + 5000) as Op[];
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: 'background', id: 'bash-1', status: 'completed', text: 'Start a long build' });
    expect(mapClaudeHook(later, state, T0 + 9000)).toEqual([]);
  });

  it('a Stop with no background_tasks list closes nothing', () => {
    const state = {};
    map('activity-stop-shell', state);
    const { background_tasks: _gone, ...rest } = fixture('activity-stop-shell');
    expect(mapClaudeHook(rest, state, T0 + 5000)).toEqual([]);
  });

  it('a Stop with a running helper emits no close op for any kind', () => {
    const state = {};
    map('activity-subagent-start', state);
    map('activity-task-start', state);
    const ops = map('activity-stop-shell', state);
    expect(ops.filter((op) => op.status !== 'running')).toEqual([]);
    expect(ops.some((op) => op.kind === 'subagent' || op.kind === 'task')).toBe(false);
  });

  it.each([
    ['an unknown event', fixture('activity-unknown-event')],
    ['null', null],
    ['a string', 'x'],
    ['an array', []],
    ['a subagent id that is not safe', { hook_event_name: 'SubagentStart', agent_id: 'a b;rm', agent_type: 'x' }],
  ])('%s produces no op and does not throw', (_name, payload) => {
    expect(mapClaudeHook(payload, {}, T0)).toEqual([]);
  });
});

describe('claude activity through the hook', () => {
  let root: string;
  let stateDir: string;
  let out: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'claude-activity-'));
    stateDir = join(root, 'state');
    out = join(root, 'out.log');
  });
  const send = (input: string) =>
    spawnSync(process.execPath, [hook], {
      input,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: root,
        AGENTDESK_STATE_DIR: stateDir,
        AGENTDESK_STATUS_OUT: out,
        AGENTDESK_RUN_DIR: join(root, 'run'),
        AGENTDESK_ACTIVITY_LINE: lineBuilder,
      },
    });
  const sendFixture = (name: string) => send(JSON.stringify(fixture(name)));
  const activityLines = (): Line[] =>
    (existsSync(out) ? readFileSync(out, 'utf8') : '')
      .split('\n')
      .filter((l) => l.startsWith('agentdesk: activity '))
      .map((l) => JSON.parse(Buffer.from(l.slice('agentdesk: activity '.length), 'base64').toString('utf8')) as Line);

  it('the first line carries caps with all three kinds reported, later lines do not', () => {
    sendFixture('activity-subagent-start');
    sendFixture('activity-task-start');
    const [first, second] = activityLines();
    expect(first?.caps).toEqual({ tasks: 'reported', subagents: 'reported', background: 'reported' });
    expect(second?.caps).toBeUndefined();
  });

  it('a malformed payload exits 0 and writes no activity line', () => {
    for (const bad of ['not json', '[]', '"x"', '']) {
      expect(send(bad).status).toBe(0);
    }
    expect(activityLines()).toEqual([]);
  });

  it('a replayed event keeps its seq', () => {
    sendFixture('activity-subagent-start');
    sendFixture('activity-subagent-start');
    const seqs = activityLines().flatMap((l) => l.ops.map((o) => o.seq));
    expect(seqs).toHaveLength(2);
    expect(seqs[1]).toBe(seqs[0]);
  });

  it('Stop with a running helper emits status only, and no close op', () => {
    sendFixture('activity-subagent-start');
    sendFixture('activity-stop-shell');
    const ops = activityLines().flatMap((l) => l.ops);
    expect(ops.filter((o) => o.status !== 'running')).toEqual([]);
    expect(readFileSync(out, 'utf8')).toContain('agentdesk: state waiting background');
  });

  it('a missing line builder never changes the status output or the exit code', () => {
    const res = spawnSync(process.execPath, [hook], {
      input: JSON.stringify(fixture('activity-stop-shell')),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: root,
        AGENTDESK_STATE_DIR: stateDir,
        AGENTDESK_STATUS_OUT: out,
        AGENTDESK_RUN_DIR: join(root, 'run'),
        AGENTDESK_ACTIVITY_LINE: join(root, 'missing.mjs'),
      },
    });
    expect(res.status).toBe(0);
    expect(readFileSync(out, 'utf8')).toContain('agentdesk: state waiting background');
  });
});
