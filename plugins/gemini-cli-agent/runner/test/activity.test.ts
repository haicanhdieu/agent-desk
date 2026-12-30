import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { GEMINI_CAPS, mapGeminiHook } from '../activity.mjs';

const hook = join(import.meta.dirname, '..', 'hook.mjs');
const fixtureFile = join(import.meta.dirname, 'fixtures', 'gemini-hooks', 'events.jsonl');

type Event = Record<string, unknown>;
type Op = Record<string, unknown>;

const subagent = async (name: string): Promise<Event> => {
  const found = (await readFile(fixtureFile, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Event)
    .find((e) => e.hook_event_name === name && e.tool_name === 'invoke_agent');
  if (!found) throw new Error(`no recorded ${name}`);
  return found;
};

describe('gemini activity mapper', () => {
  it('declares subagents reported, and tasks and background jobs unsupported', () => {
    expect(GEMINI_CAPS).toEqual({ tasks: 'unsupported', subagents: 'reported', background: 'unsupported' });
  });

  it('a recorded subagent call is one running subagent, completed when it returns', async () => {
    const state = {};
    const before = await subagent('BeforeTool');
    const [start] = mapGeminiHook(before, state) as Op[];
    expect(start).toMatchObject({
      kind: 'subagent',
      text: 'generalist',
      status: 'running',
      source: 'delegated',
      startedAt: before.timestamp,
    });
    const after = await subagent('AfterTool');
    expect(mapGeminiHook(after, state)).toEqual([{ ...start, status: 'completed', endedAt: after.timestamp }]);
  });

  it('a subagent call that returns an error is failed', async () => {
    const state = {};
    mapGeminiHook(await subagent('BeforeTool'), state);
    const after = { ...(await subagent('AfterTool')), tool_response: { error: { message: 'boom' } } };
    expect(mapGeminiHook(after, state)).toMatchObject([{ status: 'failed' }]);
  });

  it('a replayed payload gives no second op', async () => {
    const state = {};
    const before = await subagent('BeforeTool');
    const after = await subagent('AfterTool');
    expect(mapGeminiHook(before, state)).toHaveLength(1);
    expect(mapGeminiHook(before, state)).toEqual([]);
    expect(mapGeminiHook(after, state)).toHaveLength(1);
    expect(mapGeminiHook(after, state)).toEqual([]);
    expect(mapGeminiHook(before, state)).toEqual([]);
  });

  it('a background command and every other payload give no op', async () => {
    for (const line of (await readFile(fixtureFile, 'utf8')).split('\n').filter(Boolean)) {
      const event = JSON.parse(line) as Event;
      if (event.tool_name !== 'invoke_agent') expect(mapGeminiHook(event, {})).toEqual([]);
    }
    for (const bad of [null, 1, [], {}]) expect(mapGeminiHook(bad, {})).toEqual([]);
  });

  it('a credential in a subagent name or prompt is in no op', async () => {
    const state = {};
    const tool_input = { agent_name: 'fake credential canary', prompt: 'fake-credential-canary-0000' };
    const ops = [
      ...mapGeminiHook({ ...(await subagent('BeforeTool')), tool_input }, state),
      ...mapGeminiHook({ ...(await subagent('AfterTool')), tool_input }, state),
    ];
    expect(ops).toHaveLength(2);
    expect(JSON.stringify(ops)).not.toContain('canary');
  });
});

describe('gemini hook activity lines', () => {
  let root: string;
  let out: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'gemini-activity-'));
    out = join(root, 'out.log');
  });

  const send = (event: Event) =>
    spawnSync(process.execPath, [hook], {
      input: JSON.stringify(event),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: root,
        AGENTDESK_STATE_DIR: join(root, 'state'),
        AGENTDESK_STATUS_OUT: out,
        AGENTDESK_RUN_DIR: join(root, 'run'),
      },
    });
  const activity = async () =>
    existsSync(out)
      ? (await readFile(out, 'utf8'))
          .split('\n')
          .filter((l) => l.startsWith('agentdesk: activity '))
          .map(
            (l) =>
              JSON.parse(Buffer.from(l.slice('agentdesk: activity '.length), 'base64').toString('utf8')) as {
                caps?: Record<string, string>;
                ops: Op[];
              },
          )
      : [];

  it('the first line carries the caps, and a replayed hook adds no line', async () => {
    const before = await subagent('BeforeTool');
    send(before);
    send(before);
    const sent = await activity();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.caps).toEqual(GEMINI_CAPS);
    expect(sent[0]?.ops).toMatchObject([{ kind: 'subagent', status: 'running' }]);
  });
});
