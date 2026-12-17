import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { CODEX_CAPS, mapCodexHook } from '../activity.mjs';

const hook = join(import.meta.dirname, '..', 'hook.mjs');
const fixtureFile = join(import.meta.dirname, 'fixtures', 'activity-0.172.0', 'events.jsonl');

type Payload = Record<string, unknown>;
type Op = Record<string, unknown>;

const events = async (): Promise<Payload[]> =>
  (await readFile(fixtureFile, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Payload);

const pick = async (name: string, tool?: string): Promise<Payload> => {
  const found = (await events()).find((e) => e.hook_event_name === name && (!tool || e.tool_name === tool));
  if (!found) throw new Error(`fixture has no ${name} ${tool ?? ''}`);
  return found;
};

const freshState = () => ({ now: () => Date.parse('2026-01-01T00:00:00Z') });

describe('codex activity mapper (0.172.0 payloads)', () => {
  it('SubagentStart is an unnamed running subagent op', async () => {
    const ops = mapCodexHook(await pick('SubagentStart'), freshState()) as Op[];
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: 'subagent', status: 'running', source: 'delegated' });
    expect(ops[0]).not.toHaveProperty('text');
    expect(ops[0]?.startedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('SubagentStop closes that subagent as completed', async () => {
    const state = freshState();
    const [start] = mapCodexHook(await pick('SubagentStart'), state) as Op[];
    const [stop] = mapCodexHook(await pick('SubagentStop'), state) as Op[];
    expect(stop).toMatchObject({ kind: 'subagent', id: start?.id, status: 'completed' });
    expect(stop?.endedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('create_goal and update_goal give one focus op with id current, source declared, and never a task op', async () => {
    const state = freshState();
    const created = mapCodexHook(await pick('PostToolUse', 'create_goal'), state) as Op[];
    const updated = mapCodexHook(await pick('PostToolUse', 'update_goal'), state) as Op[];
    expect(created).toEqual([
      { kind: 'focus', id: 'current', text: 'Fix the flaky login test', status: 'running', source: 'declared' },
    ]);
    expect(updated).toEqual([
      {
        kind: 'focus',
        id: 'current',
        text: 'Fix the flaky login test and its retry helper',
        status: 'running',
        source: 'declared',
      },
    ]);
    expect([...created, ...updated].some((o) => o.kind === 'task')).toBe(false);
  });

  it('a plan payload and a background payload yield no op and are counted as dropped', async () => {
    const state = freshState() as Record<string, unknown>;
    expect(mapCodexHook(await pick('PostToolUse', 'update_plan'), state)).toEqual([]);
    expect(mapCodexHook(await pick('PostToolUse', 'background_job'), state)).toEqual([]);
    expect(state.dropped).toBe(2);
  });

  it('Stop closes nothing, even with a running subagent and a goal', async () => {
    const state = freshState();
    mapCodexHook(await pick('SubagentStart'), state);
    mapCodexHook(await pick('PostToolUse', 'create_goal'), state);
    expect(mapCodexHook(await pick('Stop'), state)).toEqual([]);
  });

  it('malformed payloads give no op and do not throw', () => {
    for (const bad of [
      null,
      'x',
      7,
      [],
      {},
      { hook_event_name: 5 },
      { hook_event_name: 'PostToolUse', tool_name: 'create_goal' },
    ]) {
      expect(mapCodexHook(bad, freshState())).toEqual([]);
    }
  });

  it('declares tasks and background unsupported and subagents reported', () => {
    expect(CODEX_CAPS).toEqual({ tasks: 'unsupported', subagents: 'reported', background: 'unsupported' });
  });
});

describe('codex hook.mjs activity lines', () => {
  let root: string;
  let out: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'codex-activity-'));
    out = join(root, 'out.log');
  });

  const feed = (input: string) =>
    spawnSync(process.execPath, [hook], {
      input,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: root,
        AGENTDESK_STATE_DIR: join(root, 'state'),
        AGENTDESK_STATUS_OUT: out,
        AGENTDESK_RUN_DIR: join(root, 'run'),
      },
    });

  type WireLine = { v: number; caps?: Record<string, string>; ops: Op[] };
  const activityLines = async (): Promise<WireLine[]> => {
    if (!existsSync(out)) return [];
    return (await readFile(out, 'utf8'))
      .split('\n')
      .filter((l) => l.startsWith('agentdesk: activity '))
      .map(
        (l) => JSON.parse(Buffer.from(l.slice('agentdesk: activity '.length), 'base64').toString('utf8')) as WireLine,
      );
  };

  it('the first activity line carries the Codex caps and the goal focus op', async () => {
    expect(feed(JSON.stringify(await pick('PostToolUse', 'create_goal'))).status).toBe(0);
    const [line] = await activityLines();
    expect(line?.caps).toEqual(CODEX_CAPS);
    expect(line?.ops).toHaveLength(1);
    expect(line?.ops[0]).toMatchObject({ kind: 'focus', id: 'current', source: 'declared' });
  });

  it('Stop prints no activity line', async () => {
    feed(JSON.stringify(await pick('SubagentStart')));
    const before = (await activityLines()).length;
    feed(JSON.stringify(await pick('Stop')));
    expect(await activityLines()).toHaveLength(before);
  });

  it('a plan payload prints no activity line', async () => {
    feed(JSON.stringify(await pick('PostToolUse', 'update_plan')));
    expect(await activityLines()).toEqual([]);
  });

  it('malformed input exits 0 and prints nothing', async () => {
    const r = feed('{not json');
    expect(r.status).toBe(0);
    expect(await activityLines()).toEqual([]);
  });
});
