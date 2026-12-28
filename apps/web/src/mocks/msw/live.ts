import {
  FINAL_RUN_STATUSES,
  type ProjectRunEvent,
  type RunDto,
  type RunEventDto,
  type RunStatus,
  type RunStatusEvent,
  type SetupTestDto,
} from '@agentdesk/contracts';
import { mockDb } from './db';

// Live run changes in the mock store: appending run events and changing a run's status notify the open event
// streams (stream-handlers.ts, browser only), and scripted runs (`scenarios.runScript`) change over time. Everything
// here is reset with the store.

export type RunStreamMessage =
  | { event: 'event'; id: string; data: RunEventDto }
  // No id on status frames, as the API: only events advance the browser's Last-Event-ID.
  | { event: 'status'; data: RunStatusEvent };

type Listener<T> = (message: T) => void;

const runListeners = new Map<string, Set<Listener<RunStreamMessage>>>();
const projectListeners = new Map<string, Set<Listener<ProjectRunEvent>>>();

const isFinal = (s: RunStatus) => FINAL_RUN_STATUSES.some((f) => f === s);
const now = () => new Date().toISOString();

function subscribe<T>(map: Map<string, Set<Listener<T>>>, key: string, fn: Listener<T>): () => void {
  const set = map.get(key) ?? new Set<Listener<T>>();
  set.add(fn);
  map.set(key, set);
  return () => {
    set.delete(fn);
    if (set.size === 0) map.delete(key);
  };
}

function notify<T>(map: Map<string, Set<Listener<T>>>, key: string, message: T) {
  for (const fn of [...(map.get(key) ?? [])]) fn(message);
}

/** The run's status as the run stream sends it. */
export function statusMessage(run: RunDto, seq: number): RunStatusEvent {
  return {
    runId: run.id,
    number: run.number,
    status: run.status,
    seq,
    exitCode: run.exitCode,
    failureReason: run.failureReason,
    waitingOn: run.waitingOn,
    agentNote: run.agentNote,
    pausedAt: run.pausedAt,
    sessionExpiresAt: run.sessionExpiresAt,
    sessionEndingAt: run.sessionEndingAt,
    pauseReason: run.pauseReason,
    reopenedAt: run.reopenedAt,
    idleEndsAt: run.idleEndsAt,
    sessionExtensionsLeft: run.sessionExtensionsLeft,
    blockedSiteCount: run.blockedSiteCount,
  };
}

/** "Keep session": one more idle period from now, sent to the run's open streams. */
export function keepSession(run: RunDto): void {
  run.idleEndsAt = new Date(Date.parse(now()) + run.idleEndSeconds * 1000).toISOString();
  run.sessionExtensionsLeft -= 1;
  const seq = mockDb.state.runEvents[run.id]?.at(-1)?.seq ?? 0;
  notify(runListeners, run.id, { event: 'status', data: statusMessage(run, seq) });
}

/** Appends a run event (next seq) and sends it to the run's open streams. */
export function appendRunEvent(run: RunDto, type: RunEventDto['type'], payload: Record<string, unknown>): RunEventDto {
  const list = mockDb.state.runEvents[run.id] ?? [];
  const event: RunEventDto = {
    seq: (list.at(-1)?.seq ?? 0) + 1,
    ts: now(),
    type,
    payload,
  };
  list.push(event);
  mockDb.state.runEvents[run.id] = list;
  notify(runListeners, run.id, {
    event: 'event',
    id: String(event.seq),
    data: event,
  });
  return event;
}

/**
 * Moves the run to `status` (with the timestamps a worker would set), logs the change as a run event and sends the
 * status to the run's streams and its project's streams. Exit code and failure reason are the caller's to set first.
 */
export function setRunStatus(run: RunDto, status: RunStatus): void {
  const at = now();
  run.status = status;
  if (status !== 'queued') run.startedAt ??= at;
  const counting = status === 'idle' || status === 'done';
  run.idleSince = counting ? at : null;
  run.idleEndsAt = counting ? new Date(Date.parse(at) + run.idleEndSeconds * 1000).toISOString() : null;
  run.sessionExtensionsLeft = counting ? 2 : 0;
  if (isFinal(status)) run.finishedAt ??= at;
  // Pod time as the worker records it (#641): a pod is up from the first holding status to the next status without one.
  const podUp = status === 'starting' || status === 'running' || status === 'idle' || status === 'done';
  if (podUp && run.podStartedAt === null) run.podStartedAt = at;
  if (!podUp && run.podStartedAt !== null) {
    const seconds = Math.max(0, Math.floor((Date.parse(at) - Date.parse(run.podStartedAt)) / 1000));
    run.podSeconds += seconds;
    run.lastPodSeconds = seconds;
    run.podStartedAt = null;
  }
  // The worker's `status` run event payload.
  const payload = { status, exitCode: run.exitCode, failureReason: run.failureReason };
  const { seq } = appendRunEvent(run, 'status', payload);
  notify(runListeners, run.id, { event: 'status', data: statusMessage(run, seq) });
  notify(projectListeners, run.projectId, {
    runId: run.id,
    number: run.number,
    status,
    seq,
    agentNote: null,
    activity: null,
    activityRev: 0,
  });
}

/** One step of a scripted run: after `afterMs` (from the previous step), a lifecycle line and/or a status. */
export interface ScriptStep {
  afterMs: number;
  lifecycle?: string;
  status?: RunStatus;
}

interface Script {
  steps: ScriptStep[];
  timers: ReturnType<typeof setTimeout>[];
  started: boolean;
}

const scripts = new Map<string, Script>();

function play(runId: string, script: Script) {
  script.started = true;
  let at = 0;
  for (const step of script.steps) {
    at += step.afterMs;
    script.timers.push(
      setTimeout(() => {
        const run = mockDb.state.runs.find((r) => r.id === runId);
        // A run cancelled or finished meanwhile stays as it is.
        if (!run || isFinal(run.status)) return;
        if (step.lifecycle !== undefined) appendRunEvent(run, 'lifecycle', { text: step.lifecycle });
        if (step.status !== undefined) setRunStatus(run, step.status);
      }, at),
    );
  }
}

/** Plays `steps` on the run now, or (`onStream`) when the first event stream for the run opens. */
export function scriptRun(runId: string, steps: ScriptStep[], start: 'now' | 'onStream' = 'now'): void {
  const old = scripts.get(runId);
  for (const t of old?.timers ?? []) clearTimeout(t);
  const script: Script = { steps, timers: [], started: false };
  scripts.set(runId, script);
  if (start === 'now') play(runId, script);
}

/** Subscribes to the run's stream messages; starts a script waiting for a stream. */
export function subscribeRun(runId: string, fn: Listener<RunStreamMessage>): () => void {
  const unsubscribe = subscribe(runListeners, runId, fn);
  const script = scripts.get(runId);
  if (script && !script.started) play(runId, script);
  return unsubscribe;
}

/** Subscribes to the project's run status changes. */
export const subscribeProject = (projectId: string, fn: Listener<ProjectRunEvent>): (() => void) =>
  subscribe(projectListeners, projectId, fn);

mockDb.onReset(() => {
  for (const script of scripts.values()) for (const t of script.timers) clearTimeout(t);
  scripts.clear();
  runListeners.clear();
  projectListeners.clear();
});

// Setup tests: like runs, appending an event or changing the test's status notifies its open streams (stream-handlers.ts,
// browser only), and a test plays a short scripted setup (`playSetupTest`) once its first stream opens.

export type SetupTestStreamMessage =
  { event: 'event'; id: string; data: RunEventDto } | { event: 'status'; data: SetupTestDto };

const setupTestListeners = new Map<string, Set<Listener<SetupTestStreamMessage>>>();
const playedSetupTests = new Set<string>();
/** The script text each test was created with (the DTO never carries it); only the scripted play reads it. */
const testScripts = new Map<string, string>();

export const rememberSetupTestScript = (testId: string, script: string): void => {
  testScripts.set(testId, script);
};
const setupTestTimers: ReturnType<typeof setTimeout>[] = [];

export const subscribeSetupTest = (id: string, fn: Listener<SetupTestStreamMessage>): (() => void) =>
  subscribe(setupTestListeners, id, fn);

const setupTestRow = (id: string) => mockDb.state.setupTests.find((t) => t.id === id);

/** Appends a lifecycle event (next seq) to the test's log and sends it to the test's open streams. */
export function appendSetupTestEvent(testId: string, payload: Record<string, unknown>): RunEventDto {
  const list = mockDb.state.setupTestEvents[testId] ?? [];
  const event: RunEventDto = { seq: (list.at(-1)?.seq ?? 0) + 1, ts: now(), type: 'lifecycle', payload };
  list.push(event);
  mockDb.state.setupTestEvents[testId] = list;
  notify(setupTestListeners, testId, { event: 'event', id: String(event.seq), data: event });
  return event;
}

/**
 * Ends the test as the backend does: `endedAt` is set; the status becomes `ended` only when no result was recorded,
 * so a test that passed or failed keeps its status.
 */
export function endSetupTest(test: SetupTestDto): void {
  if (test.endedAt !== null) return;
  test.endedAt = now();
  if (test.status === 'queued' || test.status === 'running') test.status = 'ended';
  notifySetupTest(test);
}

/** Sends the test's current state to its open streams. */
export function notifySetupTest(test: SetupTestDto): void {
  notify(setupTestListeners, test.id, { event: 'status', data: structuredClone(test) });
}

/** A setup script with a line `exit <non-zero>` fails in the mock; every other script passes. */
const failsInMock = (script: string) => /^\s*exit\s+[1-9]/m.test(script);

/** Whether the runner would install this test's plugins before the script (the worker's two conditions, ADR-0107). */
function pluginsInSetup(testId: string): boolean {
  const test = setupTestRow(testId);
  if (!test) return false;
  const { state } = mockDb;
  const agent = state.agents.find((a) => a.projectId === test.projectId && a.isDefault);
  const runner = Object.values(state.runners)
    .flat()
    .find((r) => r.id === test.runnerId);
  const env = runner && !runner.isDefault ? state.runnerEnv[runner.id] : state.environment[test.projectId];
  return (agent?.provider === 'claude' || agent?.provider === 'codex') && !env?.some((e) => e.mode === 'setup_only');
}

/**
 * Plays a short setup on the queued test: checkout, a few lines of script output, the plugins the project's repo
 * enables (before the script or after it, as the runner orders them), then passed or failed, after which the workspace is deleted (the test ends, its result stays). Once per test; a store reset drops it.
 */
export function playSetupTest(testId: string): void {
  if (playedSetupTests.has(testId)) return;
  playedSetupTests.add(testId);
  let at = 0;
  const step = (afterMs: number, run: (test: SetupTestDto) => void) => {
    at += afterMs;
    setupTestTimers.push(
      setTimeout(() => {
        const test = setupTestRow(testId);
        // A test ended meanwhile stays as it is.
        if (test && test.endedAt === null) run(test);
      }, at),
    );
  };
  const marker = (kind: string, text: string, extra: Record<string, unknown> = {}) =>
    appendSetupTestEvent(testId, { kind, text, ...extra });
  const script = testScripts.get(testId) ?? '';
  // What the repo enables, and (as in the fake pod) any plugin the script names with `--fake-plugin-failed=<id>`.
  const refused = new Set([...script.matchAll(/--fake-plugin-failed=([A-Za-z0-9._@-]+)/g)].map((m) => m[1] ?? ''));
  const enabled = mockDb.state.plugins[setupTestRow(testId)?.projectId ?? '']?.plugins ?? [];
  const plugins = [...new Set([...enabled.map((p) => p.id), ...refused])];
  const sha = 'a91c3e2'.padEnd(40, '0');
  step(600, (t) => {
    t.status = 'running';
    t.checkoutSha = sha;
    marker('checkout', `agentdesk: checkout ${sha}`, { sha });
    notifySetupTest(t);
  });
  const fails = failsInMock(script);
  // As the runner: with Claude Code or Codex and no Setup only secret the plugins install before the script.
  const pluginsFirst = pluginsInSetup(testId);
  const playPlugins = () => {
    step(300, () => marker('plugins_begin', 'agentdesk: plugins begin'));
    for (const id of plugins) {
      step(300, (t) => {
        const state = refused.has(id) ? 'failed' : 'installed';
        t.plugins[state].push(id);
        marker(`plugin_${state}`, `agentdesk: plugin ${state} ${id}`, { pluginId: id });
        notifySetupTest(t);
      });
    }
    step(300, () => marker('plugins_end', 'agentdesk: plugins end'));
  };
  if (pluginsFirst) playPlugins();
  step(400, () => marker('setup_begin', 'agentdesk: setup begin'));
  step(500, () =>
    appendSetupTestEvent(testId, { kind: 'setup_output', text: '+ set -euo pipefail\n', truncated: false }),
  );
  step(600, () =>
    appendSetupTestEvent(testId, {
      kind: 'setup_output',
      text: fails ? 'error: restore failed\n' : 'Restore complete\n',
      truncated: false,
    }),
  );
  const exitCode = fails ? 1 : 0;
  const setupResult = () => {
    if (fails) marker('setup_failed', `agentdesk: setup failed exit=${exitCode}`, { exitCode });
    else marker('setup_passed', 'agentdesk: setup passed');
  };
  // `--fake-setup-hold` holds the result, so a spec can look at the live test (as in the fake pod).
  if (script.includes('--fake-setup-hold')) return;
  step(400, setupResult);
  if (!pluginsFirst) playPlugins();
  step(300, (t) => {
    // As the runner: the result again, once a plugin was tried or with the plugins installed before the script.
    if (pluginsFirst || plugins.length > 0) setupResult();
    const finished = now();
    t.status = fails ? 'failed' : 'passed';
    // As the backend stores it: only a failed script has an exit code; a pass has none.
    t.exitCode = fails ? exitCode : null;
    t.finishedAt = finished;
    // The backend deletes the workspace as soon as the result is recorded: the test ends and the result stays.
    endSetupTest(t);
  });
}

mockDb.onReset(() => {
  for (const t of setupTestTimers) clearTimeout(t);
  setupTestTimers.length = 0;
  playedSetupTests.clear();
  testScripts.clear();
  setupTestListeners.clear();
});
