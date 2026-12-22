import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { OPENCODE_CAPS, mapOpenCodeEvent } from '../activity.mjs';
import { consume } from '../hook.mjs';

type Event = { type: string; data: Record<string, unknown> };
type Op = Record<string, unknown>;

// Events shaped for OpenCode 2.4.4 (the pin when written; runner.json has the current one). Hand-written from the event shapes in
// events.jsonl and background-jobs.jsonl and the todowrite tool input, not recorded from a live CLI; scrubbed
// placeholder ids. Re-capture by hand with an installed CLI when the pin changes.
const fixture = async (name: string): Promise<Event[]> =>
  JSON.parse(await readFile(join(import.meta.dirname, 'fixtures', name), 'utf8')) as Event[];

const T0 = Date.parse('2026-01-01T00:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const freshState = (clock = { at: T0 }) => ({ now: () => clock.at, clock });
const mapAll = (events: Event[], state: ReturnType<typeof freshState>): Op[][] =>
  events.map((e) => mapOpenCodeEvent(e, state) as Op[]);

describe('opencode activity mapper (2.4.4 events)', () => {
  it('declares tasks, subagents and background as reported', () => {
    expect(OPENCODE_CAPS).toEqual({ tasks: 'reported', subagents: 'reported', background: 'reported' });
  });

  it('todowrite becomes declared task ops and reports a later status change under the same id', async () => {
    const state = freshState();
    const [, first, , second] = mapAll(await fixture('activity-todowrite.json'), state);
    // The pending todo has no status in the contract, so it is reported once it starts.
    expect(first).toEqual([
      {
        kind: 'task',
        id: 'todo-8693357f',
        text: 'Read the failing test',
        status: 'completed',
        source: 'declared',
        startedAt: iso(T0),
        endedAt: iso(T0),
      },
      {
        kind: 'task',
        id: 'todo-e09b4f90',
        text: 'Fix the retry helper',
        status: 'running',
        source: 'declared',
        startedAt: iso(T0),
      },
    ]);
    // Only what changed goes out; the todo that was already running keeps its start time.
    expect(second?.map((o) => [o.id, o.status])).toEqual([
      ['todo-e09b4f90', 'completed'],
      ['todo-3d1f01f8', 'running'],
    ]);
    expect(second?.[0]).toMatchObject({ startedAt: iso(T0), endedAt: iso(T0) });
  });

  it('a second todowrite list in the same process is tracked on its own, not under the first list ids', async () => {
    const state = freshState();
    const [, first] = mapAll(await fixture('activity-todowrite.json'), state);
    const listB = (todos: unknown[]): Event => ({
      type: 'session.tool.called',
      data: { sessionID: 'ses_001', id: 'call_b', name: 'todowrite', input: { todos } },
    });
    state.clock.at = T0 + 60_000;
    const started = mapOpenCodeEvent(
      listB([{ content: 'Write the release notes', status: 'in_progress', priority: 'low' }]),
      state,
    ) as Op[];
    // The first list's item 1 is completed; the new list's first item must still be reported as running.
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      text: 'Write the release notes',
      status: 'running',
      startedAt: iso(T0 + 60_000),
    });
    expect(first?.map((o) => o.id)).not.toContain(started[0]?.id);
    state.clock.at = T0 + 90_000;
    const ended = mapOpenCodeEvent(
      listB([{ content: 'Write the release notes', status: 'completed', priority: 'low' }]),
      state,
    ) as Op[];
    // The completion carries its own start, not the first list's.
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({
      id: started[0]?.id,
      status: 'completed',
      startedAt: iso(T0 + 60_000),
      endedAt: iso(T0 + 90_000),
    });
  });

  it('the same text in a later list of the same session is a new item, not the finished one', () => {
    const state = freshState();
    const list = (status: string): Event => ({
      type: 'session.tool.called',
      data: {
        sessionID: 'ses_001',
        id: 'call_x',
        name: 'todowrite',
        input: { todos: [{ content: 'Run tests', status, priority: 'low' }] },
      },
    });
    const [firstRun] = [mapOpenCodeEvent(list('in_progress'), state) as Op[]];
    state.clock.at = T0 + 30_000;
    const [done] = [mapOpenCodeEvent(list('completed'), state) as Op[]];
    expect(done?.[0]).toMatchObject({ id: firstRun[0]?.id, status: 'completed' });
    // A repeat of the finished list stays silent.
    expect(mapOpenCodeEvent(list('completed'), state)).toEqual([]);
    state.clock.at = T0 + 60_000;
    const again = mapOpenCodeEvent(list('in_progress'), state) as Op[];
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ text: 'Run tests', status: 'running', startedAt: iso(T0 + 60_000) });
    expect(again[0]?.id).not.toBe(firstRun[0]?.id);
  });

  it('todowrite does not become an action row', async () => {
    const ops = mapAll((await fixture('activity-todowrite.json')).slice(0, 2), freshState()).flat();
    expect(ops.some((o) => o.kind === 'action')).toBe(false);
  });

  it('a shell job start and end are one background item, and the command never goes out', async () => {
    const state = freshState();
    const events = await fixture('activity-jobs.json');
    const [start] = mapOpenCodeEvent(events[0], state) as Op[];
    state.clock.at = T0 + 8_000;
    const [end] = mapOpenCodeEvent(events[2], state) as Op[];
    expect(start).toEqual({
      kind: 'background',
      id: 'bg-sh_001',
      text: 'Background shell',
      status: 'running',
      source: 'observed',
      startedAt: iso(T0),
    });
    expect(end).toEqual({
      kind: 'background',
      id: 'bg-sh_001',
      text: 'Background shell',
      status: 'completed',
      source: 'observed',
      startedAt: iso(T0),
      endedAt: iso(T0 + 8_000),
    });
    expect(JSON.stringify([start, end])).not.toContain('API_TOKEN_FAKE');
  });

  it('a subagent job is a delegated subagent item that ends failed on an error', async () => {
    const state = freshState();
    const events = await fixture('activity-jobs.json');
    const [start] = mapOpenCodeEvent(events[1], state) as Op[];
    state.clock.at = T0 + 5_000;
    const [end] = mapOpenCodeEvent(events[3], state) as Op[];
    expect(start).toMatchObject({
      kind: 'subagent',
      id: 'sub-job_002',
      text: 'Map the retry helpers',
      status: 'running',
      source: 'delegated',
    });
    expect(end).toMatchObject({ id: 'sub-job_002', status: 'failed', endedAt: iso(T0 + 5_000) });
  });

  it('a tool call is the observed action, at most one per two seconds on the injected clock', async () => {
    const events = await fixture('activity-tool.json');
    const state = freshState();
    const [, bash, , read] = mapAll(events, state);
    expect(bash).toEqual([
      {
        kind: 'action',
        id: 'current',
        text: 'bash: say hi',
        status: 'running',
        source: 'observed',
        startedAt: iso(T0),
      },
    ]);
    // Same instant: throttled.
    expect(read).toEqual([]);
    const later = freshState();
    mapAll(events.slice(0, 2), later);
    later.clock.at = T0 + 2_000;
    expect(mapAll(events.slice(2), later)[1]).toEqual([
      {
        kind: 'action',
        id: 'current',
        text: 'read: /workspace/src/retry.ts',
        status: 'running',
        source: 'observed',
        startedAt: iso(T0 + 2_000),
      },
    ]);
  });

  it('the action text never carries the command or the url, which can hold a token', async () => {
    const events = [
      { type: 'session.tool.input.started', data: { sessionID: 'ses_002', id: 'c1', name: 'bash' } },
      {
        type: 'session.tool.called',
        data: {
          sessionID: 'ses_002',
          id: 'c1',
          input: { command: 'curl -H "Authorization: Bearer abc123SECRET" https://api.example.test' },
        },
      },
      { type: 'session.tool.input.started', data: { sessionID: 'ses_002', id: 'c2', name: 'webfetch' } },
      {
        type: 'session.tool.called',
        data: { sessionID: 'ses_002', id: 'c2', input: { url: 'https://api.example.test/x?token=abc123SECRET' } },
      },
    ];
    const state = freshState();
    const first = mapAll(events.slice(0, 2), state).flat();
    state.clock.at = T0 + 2_000;
    const second = mapAll(events.slice(2), state).flat();
    expect(first.map((o) => o.text)).toEqual(['bash']);
    expect(second.map((o) => o.text)).toEqual(['webfetch']);
    expect(JSON.stringify([first, second])).not.toContain('abc123SECRET');
  });

  it('a repeated or late running job update reports nothing and does not revive a finished job', async () => {
    const state = freshState();
    const events = await fixture('activity-jobs.json');
    expect(mapOpenCodeEvent(events[0], state)).toHaveLength(1);
    expect(mapOpenCodeEvent(events[0], state)).toEqual([]);
    expect(mapOpenCodeEvent(events[2], state)).toHaveLength(1);
    expect(mapOpenCodeEvent(events[0], state)).toEqual([]);
  });

  it('the end of an execution closes nothing, even with running items', async () => {
    const state = freshState();
    mapAll(await fixture('activity-jobs.json'), state);
    mapAll((await fixture('activity-todowrite.json')).slice(0, 2), state);
    for (const type of ['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted']) {
      expect(mapOpenCodeEvent({ type, data: { sessionID: 'ses_001' } }, state)).toEqual([]);
    }
  });

  it('a deleted session closes its running items as cancelled and leaves other sessions alone', async () => {
    const state = freshState();
    const jobs = await fixture('activity-jobs.json');
    mapOpenCodeEvent(jobs[0], state);
    mapOpenCodeEvent(jobs[1], state);
    mapOpenCodeEvent(
      { ...jobs[0]!, data: { info: { ...(jobs[0]!.data.info as object), id: 'sh_other', sessionID: 'ses_9' } } },
      state,
    );
    mapAll((await fixture('activity-todowrite.json')).slice(0, 2), state);
    state.clock.at = T0 + 3_000;
    const ops = mapOpenCodeEvent({ type: 'session.deleted', data: { sessionID: 'ses_001' } }, state) as Op[];
    expect(ops.map((o) => o.id).sort()).toEqual(['bg-sh_001', 'sub-job_002', 'todo-e09b4f90']);
    expect(ops.every((o) => o.status === 'cancelled' && o.endedAt === iso(T0 + 3_000))).toBe(true);
    expect(mapOpenCodeEvent({ type: 'session.deleted', data: { sessionID: 'ses_001' } }, state)).toEqual([]);
  });

  it('malformed events give no op and do not throw', () => {
    for (const bad of [
      null,
      'x',
      7,
      [],
      {},
      { type: 5 },
      { type: 'session.tool.called' },
      { type: 'session.tool.called', data: { id: 'c', input: { todos: 'nope' } } },
      { type: 'experimental.job.updated', data: { info: { kind: 'shell', id: 'has space', status: 'running' } } },
      { type: 'experimental.job.updated', data: {} },
    ]) {
      expect(mapOpenCodeEvent(bad as Event, freshState())).toEqual([]);
    }
    expect(mapOpenCodeEvent({ type: 'session.tool.called', data: {} }, null as never)).toEqual([]);
  });
});

describe('opencode status plugin activity lines', () => {
  let root: string;
  let env: Record<string, string>;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'opencode-activity-'));
    // The image layout: agents/opencode/activity.mjs next to agents/activity-line.mjs.
    const lib = join(root, 'lib');
    await mkdir(join(lib, 'agents', 'opencode'), { recursive: true });
    await copyFile(join(import.meta.dirname, '..', 'activity.mjs'), join(lib, 'agents', 'opencode', 'activity.mjs'));
    await copyFile(
      join(import.meta.dirname, '..', '..', '..', '..', 'images', 'runner', 'agents', 'activity-line.mjs'),
      join(lib, 'agents', 'activity-line.mjs'),
    );
    env = {
      AGENTDESK_STATE_DIR: join(root, 'state'),
      AGENTDESK_STATUS_OUT: join(root, 'out.log'),
      AGENTDESK_RUN_DIR: join(root, 'run'),
      AGENTDESK_LIB_DIR: lib,
    };
  });

  async function* feed(events: unknown[]): AsyncGenerator<unknown> {
    for (const e of events) yield e;
  }
  type WireLine = { v: number; caps?: Record<string, string>; ops: Op[] };
  const out = async () =>
    existsSync(env.AGENTDESK_STATUS_OUT!)
      ? (await readFile(env.AGENTDESK_STATUS_OUT!, 'utf8')).split('\n').filter(Boolean)
      : [];
  const activity = async (): Promise<WireLine[]> =>
    (await out())
      .filter((l) => l.startsWith('agentdesk: activity '))
      .map(
        (l) => JSON.parse(Buffer.from(l.slice('agentdesk: activity '.length), 'base64').toString('utf8')) as WireLine,
      );

  it('the first activity line carries the caps and the declared tasks, with a seq on each op', async () => {
    await consume(feed(await fixture('activity-todowrite.json')), env);
    const lines = await activity();
    // The first event (the tool input start) maps to no op: it carries the caps alone, the todos follow.
    expect(lines[0]).toMatchObject({ caps: OPENCODE_CAPS, ops: [] });
    expect(lines[1]?.caps).toBeUndefined();
    expect(lines[1]?.ops.map((o) => [o.id, o.source, typeof o.seq])).toEqual([
      ['todo-8693357f', 'declared', 'number'],
      ['todo-e09b4f90', 'declared', 'number'],
    ]);
  });

  it('a run with no tool or job event still reports the caps once, on the first event, and later lines omit them', async () => {
    await consume(
      feed([
        { type: 'session.execution.started', data: { sessionID: 'ses_001' } },
        ...(await fixture('activity-todowrite.json')),
      ]),
      env,
    );
    const lines = await activity();
    expect(lines[0]).toMatchObject({ caps: OPENCODE_CAPS, ops: [] });
    expect(lines.slice(1).length).toBeGreaterThan(0);
    expect(lines.slice(1).every((l) => l.caps === undefined)).toBe(true);
  });

  it('when the first emit fails, the next event still sends the caps', async () => {
    // The state dir is a file at first, so the first emit throws; it is removed before the second event.
    await mkdir(root, { recursive: true });
    await writeFile(env.AGENTDESK_STATE_DIR!, 'not a dir');
    async function* events(): AsyncGenerator<unknown> {
      yield { type: 'session.execution.started', data: { sessionID: 'ses_001' } };
      await rm(env.AGENTDESK_STATE_DIR!, { force: true });
      yield* await fixture('activity-todowrite.json');
    }
    await consume(events(), env);
    const lines = await activity();
    expect(lines.length).toBeGreaterThan(0);
    expect(lines[0]).toMatchObject({ caps: OPENCODE_CAPS });
    expect(lines.slice(1).every((l) => l.caps === undefined)).toBe(true);
  });

  it('state lines are unchanged and the end of an execution prints no activity line', async () => {
    await consume(feed([{ type: 'session.execution.started', data: { sessionID: 'ses_001' } }]), env);
    await consume(feed(await fixture('activity-jobs.json')), env);
    const before = (await activity()).length;
    await consume(feed([{ type: 'session.execution.succeeded', data: { sessionID: 'ses_001' } }]), env);
    // A new stream sends its caps on its first event; the end of the execution adds no op line.
    const added = (await activity()).slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ caps: OPENCODE_CAPS, ops: [] });
    expect((await out()).filter((l) => l.startsWith('agentdesk: state '))[0]).toBe('agentdesk: state working');
  });

  it('malformed events do not stop the stream or print an activity line', async () => {
    await consume(feed([null, 'x', { type: 'session.tool.called', data: { input: { todos: 7 } } }]), env);
    // Only the caps line of the first event: no op line.
    expect((await activity()).map((l) => l.ops)).toEqual([[]]);
  });

  it('prints no activity line when the activity files are not installed', async () => {
    env.AGENTDESK_LIB_DIR = join(root, 'no-lib');
    await consume(feed(await fixture('activity-todowrite.json')), env);
    expect(await activity()).toEqual([]);
  });
});
