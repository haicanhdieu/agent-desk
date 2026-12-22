import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { CODEX_CAPS, mapCodexHook } from '../activity.mjs';

const hook = join(import.meta.dirname, '..', 'hook.mjs');

type Payload = Record<string, unknown>;
type Op = Record<string, unknown>;

// Hook inputs shaped for Codex 0.172.0 (the pin when written; runner.json has the current one). Hand-built from the documented hook input, not
// recorded from a live CLI; scrubbed placeholder ids. Re-capture by hand with an installed CLI when the pin changes.
const base = {
  session_id: '00000000-0000-7000-8000-000000000008',
  turn_id: '00000000-0000-7000-8000-000000000009',
  cwd: '/workspace',
  model: 'gpt-test-1',
  permission_mode: 'bypassPermissions',
};
const tool = (tool_name: string, tool_input: Payload): Payload => ({
  ...base,
  hook_event_name: 'PostToolUse',
  tool_name,
  tool_use_id: `call_${tool_name}`,
  tool_input,
  tool_response: '{}',
});
const recordedEvents: Payload[] = [
  { ...base, hook_event_name: 'SubagentStart', agent_id: 'agent-0001', agent_type: 'default' },
  { ...base, hook_event_name: 'SubagentStart', agent_id: 'agent-0002', agent_type: 'default' },
  { ...base, hook_event_name: 'SubagentStop', agent_id: 'agent-0001', agent_type: 'default' },
  tool('create_goal', { objective: 'Fix the flaky login test' }),
  tool('update_goal', { objective: 'Fix the flaky login test and its retry helper' }),
  tool('update_plan', { plan: [{ step: 'Read the test', status: 'in_progress' }] }),
  tool('background_job', { command: 'npm test' }),
  { ...base, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'Done' },
];

const pick = async (name: string, toolName?: string): Promise<Payload> => {
  const found = recordedEvents.find((e) => e.hook_event_name === name && (!toolName || e.tool_name === toolName));
  if (!found) throw new Error(`fixture has no ${name} ${toolName ?? ''}`);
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

  it('reads the goal objective from tool_response.goal when tool_input has none (JSON string or object)', () => {
    const response = { goal: { objective: 'Ship the retry helper', status: 'active' } };
    const asString = { ...tool('create_goal', {}), tool_response: JSON.stringify(response) };
    const asObject = { ...tool('create_goal', {}), tool_response: response };
    const expected = [
      { kind: 'focus', id: 'current', text: 'Ship the retry helper', status: 'running', source: 'declared' },
    ];
    expect(mapCodexHook(asString, freshState())).toEqual(expected);
    expect(mapCodexHook(asObject, freshState())).toEqual(expected);
  });

  it('a completed goal sends a non-running focus op, with or without an objective', () => {
    const done = (response: unknown, input: Payload = {}) => ({
      ...tool('update_goal', input),
      tool_response: response,
    });
    const withText = mapCodexHook(
      done(JSON.stringify({ goal: { objective: 'Ship the retry helper', status: 'complete' } })),
      freshState(),
    ) as Op[];
    expect(withText).toEqual([
      {
        kind: 'focus',
        id: 'current',
        text: 'Ship the retry helper',
        status: 'completed',
        source: 'declared',
        endedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    // update_goal {status:"complete"} carries no text anywhere: the running focus must still end.
    const noText = mapCodexHook(done({ goal: { status: 'complete' } }, { status: 'complete' }), freshState()) as Op[];
    expect(noText).toEqual([
      { kind: 'focus', id: 'current', status: 'completed', source: 'declared', endedAt: '2026-01-01T00:00:00.000Z' },
    ]);
  });

  it('a goal status that is an inherited object key is not an ended goal', () => {
    for (const status of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const ops = mapCodexHook(
        { ...tool('update_goal', {}), tool_response: { goal: { objective: 'Ship it', status } } },
        freshState(),
      ) as Op[];
      expect(ops.filter((o) => o.status !== 'running')).toEqual([]);
      for (const o of ops) expect(typeof o.status).toBe('string');
    }
  });

  it('a goal response that is not JSON or has no goal changes nothing', () => {
    for (const response of ['not json', '[]', '{"goal":5}', null, 7]) {
      expect(mapCodexHook({ ...tool('update_goal', {}), tool_response: response }, freshState())).toEqual([]);
    }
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
    const lines = await activityLines();
    // The plan is unsupported for Codex: no line carries an op. The first hook of a run still
    // sends the capabilities (a caps-only line).
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => l.ops.length === 0)).toBe(true);
    expect(lines[0]?.caps).toBeDefined();
  });

  it('malformed input exits 0 and prints nothing', async () => {
    const r = feed('{not json');
    expect(r.status).toBe(0);
    expect(await activityLines()).toEqual([]);
  });
});

describe('codex managed-config.toml subagent hooks', () => {
  const hookCommand = 'command = "node /usr/local/lib/agentdesk/agents/codex/hook.mjs"';
  const section = async (event: string): Promise<string> => {
    const text = await readFile(join(import.meta.dirname, '..', 'managed-config.toml'), 'utf8');
    const blocks = text.split(/\n(?=\[\[hooks\.\w+\]\])/);
    return blocks.find((b) => b.startsWith(`[[hooks.${event}]]`)) ?? '';
  };

  it.each(['SubagentStart', 'SubagentStop'])(
    '%s runs the same hook command as Stop, with no matcher',
    async (event) => {
      const block = await section(event);
      expect(block).toContain(`[[hooks.${event}.hooks]]`);
      expect(block).toContain(hookCommand);
      expect(block).not.toContain('matcher');
      expect(await section('Stop')).toContain(hookCommand);
    },
  );
});
