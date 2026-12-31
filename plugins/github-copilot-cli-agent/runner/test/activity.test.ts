import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { COPILOT_CAPS, mapCopilotHook } from '../activity.mjs';

const hook = join(import.meta.dirname, '..', 'hook.mjs');
const fixtureFile = join(import.meta.dirname, 'fixtures', 'copilot-hooks', 'events.jsonl');

type Event = Record<string, unknown>;
type Op = Record<string, unknown>;

const events = async (): Promise<Event[]> =>
  (await readFile(fixtureFile, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Event);
const recorded = async (where: (e: Event) => boolean): Promise<Event> => {
  const found = (await events()).find(where);
  if (!found) throw new Error('no such recorded payload');
  return found;
};
// SubagentStart is the one payload without an event name.
const subStart = () => recorded((e) => e.hook_event_name === undefined && e.agentName !== undefined);
const subStop = () => recorded((e) => e.hook_event_name === 'SubagentStop');
const bgStart = () =>
  recorded((e) => e.hook_event_name === 'PostToolUse' && (e.tool_input as Event | undefined)?.mode === 'async');
const bgDone = () => recorded((e) => e.notification_type === 'shell_completed');

describe('copilot activity mapper', () => {
  it('declares subagents and background jobs reported, and tasks unsupported', () => {
    expect(COPILOT_CAPS).toEqual({ tasks: 'unsupported', subagents: 'reported', background: 'reported' });
  });

  it('a recorded subagent is running from its start and completed at its stop', async () => {
    const state = {};
    const [start] = mapCopilotHook(await subStart(), state) as Op[];
    expect(start).toMatchObject({
      kind: 'subagent',
      text: 'general-purpose',
      status: 'running',
      source: 'delegated',
      startedAt: '2026-12-30T10:49:33.909Z',
    });
    expect(mapCopilotHook(await subStop(), state)).toEqual([
      { ...start, status: 'completed', endedAt: '2026-12-30T10:49:34.036Z' },
    ]);
  });

  it('a recorded background command is running until its completion notice', async () => {
    const state = {};
    const [start] = mapCopilotHook(await bgStart(), state) as Op[];
    expect(start).toMatchObject({
      kind: 'background',
      text: 'Background shell',
      status: 'running',
      source: 'observed',
      startedAt: '2026-12-30T10:50:10.187Z',
    });
    expect(mapCopilotHook(await bgDone(), state)).toEqual([
      { ...start, status: 'completed', endedAt: new Date(1798627813242).toISOString() },
    ]);
  });

  it('a background command that did not succeed is failed', async () => {
    const state = {};
    mapCopilotHook(await bgStart(), state);
    const done = { ...(await bgDone()), message: 'Shell command "bg" (shellId: 0) has failed.' };
    expect(mapCopilotHook(done, state)).toMatchObject([{ status: 'failed' }]);
  });

  it('a replayed payload gives no second op', async () => {
    const state = {};
    const payloads = [await subStart(), await subStop(), await bgStart(), await bgDone()];
    for (const p of payloads) expect(mapCopilotHook(p, state)).toHaveLength(1);
    for (const p of payloads) expect(mapCopilotHook(p, state)).toEqual([]);
  });

  it('every other recorded payload gives no op', async () => {
    const own = [await subStart(), await subStop(), await bgStart(), await bgDone()].map((e) => JSON.stringify(e));
    for (const event of await events()) {
      if (!own.includes(JSON.stringify(event))) expect(mapCopilotHook(event, {})).toEqual([]);
    }
    for (const bad of [null, 1, [], {}]) expect(mapCopilotHook(bad, {})).toEqual([]);
  });

  it('a credential in a name, command or notice is in no op', async () => {
    const state = {};
    const secret = 'fake credential canary';
    const ops = [
      ...mapCopilotHook({ ...(await subStart()), agentName: secret }, state),
      ...mapCopilotHook({ ...(await subStop()), agent_name: secret, last_assistant_message: secret }, state),
      ...mapCopilotHook(
        { ...(await bgStart()), tool_input: { mode: 'async', command: secret, description: secret } },
        state,
      ),
      ...mapCopilotHook({ ...(await bgDone()), title: secret }, state),
    ];
    expect(ops).toHaveLength(4);
    expect(JSON.stringify(ops)).not.toContain('canary');
  });
});

describe('copilot hook activity lines', () => {
  let root: string;
  let out: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'copilot-activity-'));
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
    const start = await subStart();
    send(start);
    send(start);
    const sent = await activity();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.caps).toEqual(COPILOT_CAPS);
    expect(sent[0]?.ops).toMatchObject([{ kind: 'subagent', status: 'running' }]);
  });
});
