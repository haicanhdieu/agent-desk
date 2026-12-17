import { randomUUID } from 'node:crypto';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createParser, type EventSourceMessage } from 'eventsource-parser';
import { and, eq, sql } from 'drizzle-orm';
import { notifyRunStatus, runActivity, runActivityState, runEvents, runs, withOrg } from '@agentdesk/db';
import { ProjectRunEvent, RunActivityEvent, RunEventMessage, RunStatusEvent } from '@agentdesk/contracts';
import { RunStatusListener } from '../src/sse/run-status-listener';
import { SseService } from '../src/sse/sse.service';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, grant, inviteAndLogin, revoke, userIdOf } from './helpers/auth';
import { freshStateDir, installFake, makeProject } from './helpers/fixtures';

let t: TestApp;
let base: string;
let alice: string;
let bob: string;
let aliceOrg: string;
let bobOrg: string;
let aliceProject: string;
let bobProject: string;

beforeAll(async () => {
  t = await createTestApp({
    env: { FAKE_STATE_DIR: freshStateDir(), SSE_HEARTBEAT_MS: '100' },
    wideFakeRepos: true,
  });
  await t.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(t.app.getHttpServer().address() as AddressInfo).port}`;
  aliceOrg = (await createOrg(t, 'Alice', 'alice')).id;
  bobOrg = (await createOrg(t, 'Bob', 'bob')).id;
  alice = await inviteAndLogin(t, aliceOrg, 'alice', 'owner', { type: 'org' });
  bob = await inviteAndLogin(t, bobOrg, 'bob', 'owner', { type: 'org' });
  aliceProject = (await makeProject(t, alice, await installFake(t, alice))).projectId;
  bobProject = (await makeProject(t, bob, await installFake(t, bob))).projectId;
});
afterAll(async () => {
  await t.close();
});

let n = 0;
async function insertRun(orgId: string, projectId: string, status = 'running'): Promise<string> {
  n += 1;
  return withOrg(t.db, orgId, async (tx) => {
    const [row] = await tx
      .insert(runs)
      .values({
        orgId,
        projectId,
        command: 'fix',
        skillName: 'fix',
        ticketRef: `sse-${n}`,
        ticketKind: 'issue',
        checkoutRef: 'refs/heads/main',
        triggerSource: 'webhook',
        status,
      })
      .returning({ id: runs.id });
    if (!row) throw new Error('no row');
    return row.id;
  });
}

/** Stand-in for the worker's setRunStatus: append a run_event, update the run and NOTIFY in one transaction. */
async function commit(
  orgId: string,
  runId: string,
  status: string,
  opts: { type?: 'status' | 'lifecycle'; payload?: Record<string, unknown>; notifyOrg?: string } = {},
): Promise<number> {
  return withOrg(t.db, orgId, async (tx) => {
    const max = (
      await tx
        .select({ m: sql<number>`coalesce(max(${runEvents.seq}), 0)::int` })
        .from(runEvents)
        .where(eq(runEvents.runId, runId))
    )[0];
    const seq = (max?.m ?? 0) + 1;
    await tx
      .insert(runEvents)
      .values({ orgId, runId, seq, type: opts.type ?? 'status', payload: opts.payload ?? { status } });
    await tx
      .update(runs)
      .set({ status, ...(status === 'failed' ? { exitCode: 2, failureReason: 'boom' } : {}) })
      .where(eq(runs.id, runId));
    await notifyRunStatus(tx, { orgId: opts.notifyOrg ?? orgId, runId, seq });
    return seq;
  });
}

async function addEvents(orgId: string, runId: string, count: number, blob?: string): Promise<void> {
  await withOrg(t.db, orgId, async (tx) => {
    for (let seq = 1; seq <= count; seq += 1) {
      await tx
        .insert(runEvents)
        .values({ orgId, runId, seq, type: 'lifecycle', payload: blob === undefined ? { n: seq } : { n: seq, blob } });
    }
  });
}

interface Stream {
  status: number;
  headers: Headers;
  messages: EventSourceMessage[];
  raw: string;
  closed: Promise<void>;
  waitFor: (pred: (m: EventSourceMessage[]) => boolean, ms?: number) => Promise<EventSourceMessage[]>;
  abort: () => void;
}

async function open(path: string, cookie: string, headers: Record<string, string> = {}): Promise<Stream> {
  const ac = new AbortController();
  const res = await fetch(`${base}${path}`, { headers: { cookie, ...headers }, signal: ac.signal });
  const messages: EventSourceMessage[] = [];
  let raw = '';
  const parser = createParser({
    onEvent: (m) => messages.push(m),
    onComment: (c) => messages.push({ event: 'comment', data: c }),
  });
  const closed = (async () => {
    if (!res.body || res.status !== 200) return;
    try {
      const decoder = new TextDecoder();
      for await (const chunk of res.body) {
        const text = decoder.decode(chunk as Uint8Array, { stream: true });
        raw += text;
        parser.feed(text);
      }
    } catch {
      // aborted
    }
  })();
  const waitFor: Stream['waitFor'] = async (pred, ms = 5000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (pred(messages)) return messages;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out; got ${JSON.stringify(messages)}`);
  };
  return {
    status: res.status,
    headers: res.headers,
    messages,
    get raw() {
      return raw;
    },
    closed,
    waitFor,
    abort: () => ac.abort(),
  };
}

const ofType = (ms: EventSourceMessage[], type: string): EventSourceMessage[] => ms.filter((m) => m.event === type);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('run events stream', () => {
  it('sends headers, a status frame first, then only backlog events after `after`', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    await addEvents(aliceOrg, runId, 5);
    const s = await open(`/api/runs/${runId}/events?after=2`, alice);
    try {
      expect(s.status).toBe(200);
      expect(s.headers.get('content-type')).toContain('text/event-stream');
      expect(s.headers.get('cache-control')).toBe('no-cache');
      expect(s.headers.get('x-accel-buffering')).toBe('no');
      await s.waitFor((m) => ofType(m, 'event').length >= 3);
      await sleep(100);
      expect(s.messages[0]?.event).toBe('status');
      const status = RunStatusEvent.parse(JSON.parse(s.messages[0]?.data ?? ''));
      expect(status).toMatchObject({ runId, status: 'running', seq: 5, exitCode: null, failureReason: null });
      const evs = ofType(s.messages, 'event');
      expect(evs.map((e) => e.id)).toEqual(['3', '4', '5']);
      expect(RunEventMessage.parse(JSON.parse(evs[0]?.data ?? '')).seq).toBe(3);
    } finally {
      s.abort();
    }
  });

  it('pages a large backlog in order without gaps or duplicates', async () => {
    const runId = await insertRun(aliceOrg, aliceProject, 'succeeded');
    await addEvents(aliceOrg, runId, 1203);
    const s = await open(`/api/runs/${runId}/events`, alice);
    await s.closed;
    const ids = ofType(s.messages, 'event').map((e) => Number(e.id));
    expect(ids).toEqual(Array.from({ length: 1203 }, (_, i) => i + 1));
    expect(ofType(s.messages, 'status')).toHaveLength(1);
  });

  it('treats Last-Event-ID as after, and `after` wins over the header', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    await addEvents(aliceOrg, runId, 5);
    const viaHeader = await open(`/api/runs/${runId}/events`, alice, { 'last-event-id': '3' });
    const both = await open(`/api/runs/${runId}/events?after=4`, alice, { 'last-event-id': '1' });
    try {
      await viaHeader.waitFor((m) => ofType(m, 'event').length >= 2);
      await both.waitFor((m) => ofType(m, 'event').length >= 1);
      await sleep(100);
      expect(ofType(viaHeader.messages, 'event').map((e) => e.id)).toEqual(['4', '5']);
      expect(ofType(both.messages, 'event').map((e) => e.id)).toEqual(['5']);
    } finally {
      viaHeader.abort();
      both.abort();
    }
  });

  it('delivers a commit made during the stream as status (and its event), without duplicating the backlog', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    await addEvents(aliceOrg, runId, 2);
    const s = await open(`/api/runs/${runId}/events`, alice);
    try {
      await s.waitFor((m) => ofType(m, 'event').length >= 2);
      const seq = await commit(aliceOrg, runId, 'idle');
      const ms = await s.waitFor((m) => ofType(m, 'status').some((x) => x.data.includes('"idle"')));
      const live = RunStatusEvent.parse(JSON.parse(ofType(ms, 'status').at(-1)?.data ?? ''));
      expect(live).toMatchObject({ runId, status: 'idle', seq });
      expect(ofType(ms, 'event').map((e) => e.id)).toEqual(['1', '2', String(seq)]);
    } finally {
      s.abort();
    }
  });

  it('sends a status frame when only sessionEndingAt or pauseReason changes, and not for an identical wake-up', async () => {
    const runId = await insertRun(aliceOrg, aliceProject, 'idle');
    const s = await open(`/api/runs/${runId}/events`, alice);
    const statuses = (): RunStatusEvent[] =>
      ofType(s.messages, 'status').map((x) => RunStatusEvent.parse(JSON.parse(x.data)));
    // Like the worker's endSession / parkRun: a column write plus a NOTIFY, no new run_event.
    const write = (set: { sessionEndingAt?: Date | null; pauseReason?: string | null }): Promise<void> =>
      withOrg(t.db, aliceOrg, async (tx) => {
        await tx.update(runs).set(set).where(eq(runs.id, runId));
        await notifyRunStatus(tx, { orgId: aliceOrg, runId, seq: 0 });
      });
    try {
      await s.waitFor((m) => ofType(m, 'status').length >= 1);
      const endingAt = new Date('2026-11-16T10:00:00.000Z');
      await write({ sessionEndingAt: endingAt });
      await s.waitFor((m) => ofType(m, 'status').length >= 2);
      expect(statuses().at(-1)?.sessionEndingAt).toBe(endingAt.toISOString());
      await write({ sessionEndingAt: endingAt }); // identical: deduped
      await write({ pauseReason: 'idle_timeout' });
      await s.waitFor((m) => ofType(m, 'status').length >= 3);
      expect(statuses().map((x) => [x.sessionEndingAt, x.pauseReason])).toEqual([
        [null, null],
        [endingAt.toISOString(), null],
        [endingAt.toISOString(), 'idle_timeout'],
      ]);
    } finally {
      s.abort();
    }
  });

  it('closes the stream after a final status', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    const s = await open(`/api/runs/${runId}/events`, alice);
    await s.waitFor((m) => ofType(m, 'status').length >= 1);
    await commit(aliceOrg, runId, 'failed');
    await s.waitFor((m) => ofType(m, 'status').some((x) => x.data.includes('"failed"')));
    await s.closed;
    const last = RunStatusEvent.parse(JSON.parse(ofType(s.messages, 'status').at(-1)?.data ?? ''));
    expect(last).toMatchObject({ status: 'failed', exitCode: 2, failureReason: 'boom' });
  });

  it('keeps the stream of a succeeded run with a kept session open and delivers a later queued frame', async () => {
    const runId = await insertRun(aliceOrg, aliceProject, 'succeeded');
    await withOrg(t.db, aliceOrg, (tx) =>
      tx
        .update(runs)
        .set({ sessionExpiresAt: new Date(Date.now() + 3_600_000) })
        .where(eq(runs.id, runId)),
    );
    const s = await open(`/api/runs/${runId}/events`, alice);
    try {
      await s.waitFor((m) => ofType(m, 'status').length >= 1);
      await sleep(200);
      expect(s.messages.some((m) => m.event === 'status' && m.data.includes('"succeeded"'))).toBe(true);
      await commit(aliceOrg, runId, 'queued');
      await s.waitFor((m) => ofType(m, 'status').some((x) => x.data.includes('"queued"')));
    } finally {
      s.abort();
    }
  });

  it('ends the stream of an expired run', async () => {
    const runId = await insertRun(aliceOrg, aliceProject, 'expired');
    const s = await open(`/api/runs/${runId}/events`, alice);
    await s.closed;
    expect(ofType(s.messages, 'status')).toHaveLength(1);
  });

  it('a project stream passes succeeded then queued for a kept-session run, and resync re-sends it', async () => {
    const runId = await insertRun(aliceOrg, aliceProject, 'succeeded');
    await withOrg(t.db, aliceOrg, (tx) =>
      tx
        .update(runs)
        .set({ sessionExpiresAt: new Date(Date.now() + 3_600_000) })
        .where(eq(runs.id, runId)),
    );
    const s = await open(`/api/projects/${aliceProject}/events`, alice);
    try {
      await sleep(200);
      // Force a resync (LISTEN reconnect path): a kept-session run must be part of it.
      await t.db.pool.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where query like 'LISTEN run_status%' and pid <> pg_backend_pid()",
      );
      await s.waitFor(
        (m) => ofType(m, 'run').some((x) => x.data.includes(runId) && x.data.includes('"succeeded"')),
        10000,
      );
      await commit(aliceOrg, runId, 'succeeded');
      await commit(aliceOrg, runId, 'queued');
      await s.waitFor((m) => ofType(m, 'run').some((x) => x.data.includes(runId) && x.data.includes('"queued"')));
    } finally {
      s.abort();
    }
  });

  it('sends the backlog then closes for an already-final run', async () => {
    const runId = await insertRun(aliceOrg, aliceProject, 'succeeded');
    await addEvents(aliceOrg, runId, 2);
    const s = await open(`/api/runs/${runId}/events`, alice);
    await s.closed;
    expect(s.messages.map((m) => m.event)).toEqual(['status', 'activity', 'event', 'event']);
  });

  it("returns 404 problem+json for another org's run, and 401 without a session", async () => {
    const runId = await insertRun(bobOrg, bobProject);
    const res = await fetch(`${base}/api/runs/${runId}/events`, { headers: { cookie: alice } });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    const missing = await fetch(`${base}/api/runs/${randomUUID()}/events`, { headers: { cookie: alice } });
    expect(missing.status).toBe(404);
    const anon = await fetch(`${base}/api/runs/${runId}/events`);
    expect(anon.status).toBe(401);
    const bad = await fetch(`${base}/api/runs/${runId}/events?after=-1`, { headers: { cookie: bob } });
    expect(bad.status).toBe(400);
  });

  it('emits heartbeat comments', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    const s = await open(`/api/runs/${runId}/events`, alice);
    try {
      await s.waitFor((m) => m.filter((x) => x.event === 'comment' && x.data.trim() === 'ping').length >= 2);
      expect(s.raw).toContain(': ping\n\n');
    } finally {
      s.abort();
    }
  });

  it('never delivers another org its events, even when a notification names a foreign org or run', async () => {
    const aliceRun = await insertRun(aliceOrg, aliceProject);
    const bobRun = await insertRun(bobOrg, bobProject);
    const s = await open(`/api/runs/${aliceRun}/events`, alice);
    const p = await open(`/api/projects/${aliceProject}/events`, alice);
    try {
      await s.waitFor((m) => ofType(m, 'status').length >= 1);
      await commit(bobOrg, bobRun, 'idle');
      // Forged: alice's org id with bob's run id, and bob's org id with alice's run id.
      await withOrg(t.db, aliceOrg, (tx) => notifyRunStatus(tx, { orgId: aliceOrg, runId: bobRun, seq: 1 }));
      await withOrg(t.db, bobOrg, (tx) => notifyRunStatus(tx, { orgId: bobOrg, runId: aliceRun, seq: 1 }));
      await sleep(400);
      expect(ofType(s.messages, 'status')).toHaveLength(1);
      expect(ofType(s.messages, 'event')).toHaveLength(0);
      expect(ofType(p.messages, 'run')).toHaveLength(0);
    } finally {
      s.abort();
      p.abort();
    }
  });
});

describe('project events stream', () => {
  it('emits ProjectRunEvent for status changes in the project only', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    const other = await insertRun(aliceOrg, (await makeProject(t, alice, await installFake(t, alice))).projectId);
    const s = await open(`/api/projects/${aliceProject}/events`, alice);
    try {
      expect(s.status).toBe(200);
      expect(s.headers.get('content-type')).toContain('text/event-stream');
      await sleep(100);
      await commit(aliceOrg, other, 'idle');
      const seq = await commit(aliceOrg, runId, 'idle');
      await s.waitFor((m) => ofType(m, 'run').length >= 1);
      await sleep(200);
      const runsSeen = ofType(s.messages, 'run').map((m) => ProjectRunEvent.parse(JSON.parse(m.data)));
      expect(runsSeen).toHaveLength(1);
      const number = (await withOrg(t.db, aliceOrg, (tx) => tx.select().from(runs).where(eq(runs.id, runId))))[0]
        ?.number;
      expect(runsSeen[0]).toEqual({
        runId,
        number,
        status: 'idle',
        seq,
        agentNote: null,
        activity: null,
        activityRev: 0,
      });
    } finally {
      s.abort();
    }
  });

  it("returns 404 for another org's project", async () => {
    const res = await fetch(`${base}/api/projects/${bobProject}/events`, { headers: { cookie: alice } });
    expect(res.status).toBe(404);
  });

  it('removes subscribers when clients disconnect', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    const streams = await Promise.all([
      open(`/api/runs/${runId}/events`, alice),
      open(`/api/projects/${aliceProject}/events`, alice),
    ]);
    await sleep(100);
    streams.forEach((s) => s.abort());
    await sleep(200);
    expect(t.app.get(SseService).openStreams()).toBe(0);
  });
});

describe('fix round 1', () => {
  const sse = (): SseService => t.app.get(SseService);
  const listener = (): RunStatusListener => t.app.get(RunStatusListener);
  afterAll(() => {
    sse().hooks = {};
    listener().hooks = {};
  });

  it('does not lose a final status committed between the initial read and the flush', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    sse().hooks.afterFirstRead = async (id) => {
      if (id !== runId) return;
      await commit(aliceOrg, runId, 'failed');
      await sleep(400);
    };
    try {
      const s = await open(`/api/runs/${runId}/events`, alice);
      await Promise.race([s.closed, sleep(5000).then(() => Promise.reject(new Error('stream hung')))]);
      const last = RunStatusEvent.parse(JSON.parse(ofType(s.messages, 'status').at(-1)?.data ?? ''));
      expect(last.status).toBe('failed');
    } finally {
      sse().hooks = {};
    }
  });

  it('cleans up when the client disconnects during the initial read', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    const ac = new AbortController();
    sse().hooks.afterFirstRead = async (id) => {
      if (id !== runId) return;
      await sleep(100);
      ac.abort();
      await sleep(300);
    };
    try {
      await fetch(`${base}/api/runs/${runId}/events`, { headers: { cookie: alice }, signal: ac.signal }).catch(
        () => null,
      );
      await sleep(500);
      expect(sse().openStreams()).toBe(0);
      expect(listener().subscriberCount()).toBe(0);
    } finally {
      sse().hooks = {};
    }
  });

  it('rejects an out-of-range `after` with 400 /after and ignores an over-range Last-Event-ID', async () => {
    const runId = await insertRun(aliceOrg, aliceProject, 'succeeded');
    await addEvents(aliceOrg, runId, 3);
    const res = await fetch(`${base}/api/runs/${runId}/events?after=3000000000`, { headers: { cookie: alice } });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { errors?: Array<{ pointer: string }> };
    expect(body.errors?.[0]?.pointer).toBe('/after');
    const s = await open(`/api/runs/${runId}/events`, alice, { 'last-event-id': '3000000000' });
    await s.closed;
    expect(s.status).toBe(200);
    expect(ofType(s.messages, 'event').map((e) => e.id)).toEqual(['1', '2', '3']);
  });

  it('delivers a large backlog fully to a slow reader', async () => {
    const runId = await insertRun(aliceOrg, aliceProject, 'succeeded');
    await addEvents(aliceOrg, runId, 600, 'x'.repeat(4096));
    const res = await fetch(`${base}/api/runs/${runId}/events`, { headers: { cookie: alice } });
    const ids: string[] = [];
    const parser = createParser({ onEvent: (m) => m.event === 'event' && ids.push(m.id ?? '') });
    const reader = res.body?.getReader();
    if (!reader) throw new Error('no body');
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.feed(decoder.decode(value, { stream: true }));
      await sleep(2);
    }
    expect(ids).toHaveLength(600);
    expect(ids[599]).toBe('600');
  }, 30000);

  it('recovers a final status committed while the LISTEN connection is down', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    const s = await open(`/api/runs/${runId}/events`, alice);
    await s.waitFor((m) => ofType(m, 'status').length >= 1);
    await t.db.pool.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where query like 'LISTEN run_status%' and pid <> pg_backend_pid()",
    );
    await commit(aliceOrg, runId, 'failed');
    await Promise.race([s.closed, sleep(10000).then(() => Promise.reject(new Error('stream hung')))]);
    expect(ofType(s.messages, 'status').at(-1)?.data).toContain('"failed"');
  }, 20000);

  it('coalesces a burst of notifications, and does not read for run-only subscribers', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    const burst = async (): Promise<void> => {
      await Promise.all(
        Array.from({ length: 20 }, () =>
          withOrg(t.db, aliceOrg, (tx) => notifyRunStatus(tx, { orgId: aliceOrg, runId, seq: 1 })),
        ),
      );
      await sleep(600);
    };
    const runOnly = await open(`/api/runs/${runId}/events`, alice);
    try {
      await runOnly.waitFor((m) => ofType(m, 'status').length >= 1);
      const before = listener().readCount;
      await burst();
      expect(listener().readCount).toBe(before);
    } finally {
      runOnly.abort();
    }
    const proj = await open(`/api/projects/${aliceProject}/events`, alice);
    try {
      await sleep(100);
      listener().hooks.beforeRead = () => sleep(200);
      const before = listener().readCount;
      await burst();
      expect(listener().readCount - before).toBeLessThanOrEqual(2);
      expect(listener().readCount - before).toBeGreaterThanOrEqual(1);
    } finally {
      listener().hooks = {};
      proj.abort();
    }
  });
});

describe('fix round 2', () => {
  it('drops a client that stays connected but never reads', async () => {
    const svc = t.app.get(SseService);
    const runId = await insertRun(aliceOrg, aliceProject);
    await addEvents(aliceOrg, runId, 3000, 'x'.repeat(4096));
    const before = svc.drainTimeoutMs;
    svc.drainTimeoutMs = 300;
    const port = (t.app.getHttpServer().address() as AddressInfo).port;
    const socket = connect(port, '127.0.0.1');
    try {
      await new Promise<void>((r) => socket.once('connect', () => r()));
      socket.write(`GET /api/runs/${runId}/events HTTP/1.1\r\nHost: x\r\nCookie: ${alice}\r\n\r\n`);
      socket.pause();
      const opened = Date.now() + 3000;
      while (Date.now() < opened && svc.openStreams() === 0) await sleep(10);
      expect(svc.openStreams()).toBe(1);
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline && (svc.openStreams() > 0 || t.app.get(RunStatusListener).subscriberCount() > 0)) {
        await sleep(50);
      }
      expect(svc.openStreams()).toBe(0);
      expect(t.app.get(RunStatusListener).subscriberCount()).toBe(0);
    } finally {
      svc.drainTimeoutMs = before;
      socket.destroy();
    }
  }, 30000);

  it('re-sends a run that finished while the LISTEN connection was down', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    const s = await open(`/api/projects/${aliceProject}/events`, alice);
    try {
      await sleep(100);
      await commit(aliceOrg, runId, 'idle');
      await s.waitFor((m) => ofType(m, 'run').length >= 1);
      await t.db.pool.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where query like 'LISTEN run_status%' and pid <> pg_backend_pid()",
      );
      await commit(aliceOrg, runId, 'failed');
      await s.waitFor((m) => ofType(m, 'run').some((x) => x.data.includes('"failed"')), 10000);
      const frames = ofType(s.messages, 'run')
        .map((m) => ProjectRunEvent.parse(JSON.parse(m.data)))
        .filter((f) => f.runId === runId);
      expect(frames.at(-1)?.status).toBe('failed');
    } finally {
      s.abort();
    }
  }, 20000);
});

describe('event streams by role and scope', () => {
  let p1: string;
  let p2: string;
  let p3: string;
  let viewer: string;
  let admin: string;

  beforeAll(async () => {
    const conn = await installFake(t, alice);
    p1 = (await makeProject(t, alice, conn)).projectId;
    p2 = (await makeProject(t, alice, conn)).projectId;
    p3 = (await makeProject(t, alice, conn)).projectId;
    viewer = await inviteAndLogin(t, aliceOrg, 'sse-viewer', 'viewer', { type: 'org' });
    admin = await inviteAndLogin(t, aliceOrg, 'sse-admin', 'admin', { type: 'project', projectIds: [p1, p3] });
  });

  it('BR-3: an org viewer opens a P1 run stream and the P2 project stream and reads a committed status change', async () => {
    const runP1 = await insertRun(aliceOrg, p1);
    const runP2 = await insertRun(aliceOrg, p2);
    const runStream = await open(`/api/runs/${runP1}/events`, viewer);
    const projectStream = await open(`/api/projects/${p2}/events`, viewer);
    try {
      expect(runStream.status).toBe(200);
      expect(projectStream.status).toBe(200);
      await runStream.waitFor((m) => ofType(m, 'status').length >= 1);
      await sleep(100);
      const seq = await commit(aliceOrg, runP1, 'idle');
      await commit(aliceOrg, runP2, 'idle');
      await runStream.waitFor((m) => ofType(m, 'status').some((x) => x.data.includes('"idle"')));
      await projectStream.waitFor((m) => ofType(m, 'run').some((x) => x.data.includes(runP2)));
      const live = RunStatusEvent.parse(JSON.parse(ofType(runStream.messages, 'status').at(-1)?.data ?? ''));
      expect(live).toMatchObject({ runId: runP1, status: 'idle', seq });
      const frames = ofType(projectStream.messages, 'run').map((m) => ProjectRunEvent.parse(JSON.parse(m.data)));
      expect(frames.map((f) => [f.runId, f.status])).toEqual([[runP2, 'idle']]);
    } finally {
      runStream.abort();
      projectStream.abort();
    }
  });

  it('BR-28: a project admin scoped to P1 and P3 gets 404 on the streams of P2 and its run, and 200 on P1', async () => {
    const runP2 = await insertRun(aliceOrg, p2);
    const runP1 = await insertRun(aliceOrg, p1);
    const get = (path: string) => fetch(`${base}${path}`, { headers: { cookie: admin } });
    const runRes = await get(`/api/runs/${runP2}/events`);
    expect(runRes.status).toBe(404);
    expect(runRes.headers.get('content-type')).toContain('application/problem+json');
    expect((await get(`/api/projects/${p2}/events`)).status).toBe(404);
    const inScope = await open(`/api/runs/${runP1}/events`, admin);
    inScope.abort();
    expect(inScope.status).toBe(200);
  });

  it('BR-35: an open P1 stream is closed on the next safety tick after P1 is revoked, and a new connect is 404', async () => {
    const handle = 'sse-revoked';
    const cookie = await inviteAndLogin(t, aliceOrg, handle, 'admin', { type: 'project', projectIds: [p1, p3] });
    const userId = await userIdOf(t, handle);
    const assignmentP1 = await grant(t, aliceOrg, userId, 'admin', { type: 'project', projectId: p1 });
    const runId = await insertRun(aliceOrg, p1);
    const stream = await open(`/api/runs/${runId}/events`, cookie);
    try {
      expect(stream.status).toBe(200);
      await stream.waitFor((m) => ofType(m, 'status').length >= 1);
      await revoke(t, aliceOrg, assignmentP1.id);
      // run the safety tick's access recheck now instead of waiting SSE_SAFETY_TICK_MS
      await t.app.get(SseService)['recheckAll']();
      await Promise.race([stream.closed, sleep(10000).then(() => Promise.reject(new Error('stream stayed open')))]);
      // the user still holds P3, so the revoked project is not found on reconnect
      expect((await fetch(`${base}/api/runs/${runId}/events`, { headers: { cookie } })).status).toBe(404);
      expect((await fetch(`${base}/api/projects/${p1}/events`, { headers: { cookie } })).status).toBe(404);
    } finally {
      stream.abort();
    }
  });
});

describe('org query param on the streams (N-6)', () => {
  it('refuses a run stream whose orgId is not the session org with 409 before any frame', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    const res = await fetch(`${base}/api/runs/${runId}/events?orgId=${bobOrg}`, { headers: { cookie: alice } });
    expect(res.status).toBe(409);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    const body = await res.text();
    expect(JSON.parse(body)).toMatchObject({ type: 'org-mismatch', status: 409 });
    expect(body).not.toContain('event:');
  });

  it('refuses a project stream whose orgId is not the session org with 409 before any frame', async () => {
    const res = await fetch(`${base}/api/projects/${aliceProject}/events?orgId=${bobOrg}`, {
      headers: { cookie: alice },
    });
    expect(res.status).toBe(409);
    expect(JSON.parse(await res.text())).toMatchObject({ type: 'org-mismatch' });
  });

  it('streams as before when orgId is the session org', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    const run = await open(`/api/runs/${runId}/events?orgId=${aliceOrg}`, alice);
    const project = await open(`/api/projects/${aliceProject}/events?orgId=${aliceOrg}`, alice);
    try {
      expect(run.status).toBe(200);
      expect(project.status).toBe(200);
      await run.waitFor((m) => ofType(m, 'status').length >= 1);
    } finally {
      run.abort();
      project.abort();
    }
  });
});

type ActivityRow = { kind: string; itemId: string; text: string; status: string; source: string };

/** Stand-in for the worker's activity sink: upsert items and the state row at `rev`, then NOTIFY run_status. */
async function writeActivity(
  orgId: string,
  projectId: string,
  runId: string,
  rev: number,
  items: ActivityRow[],
  opts: { notifyOrg?: string } = {},
): Promise<void> {
  await withOrg(t.db, orgId, async (tx) => {
    const updated = await tx
      .update(runActivityState)
      .set({ rev })
      .where(eq(runActivityState.runId, runId))
      .returning({ runId: runActivityState.runId });
    if (updated.length === 0) {
      await tx.insert(runActivityState).values({
        runId,
        orgId,
        projectId,
        rev,
        capabilities: { tasks: 'reported', subagents: 'reported', background: 'reported' },
        capReached: false,
      });
    }
    for (const i of items) {
      const done = await tx
        .update(runActivity)
        .set({ text: i.text, status: i.status, rev, srcSeq: rev })
        .where(and(eq(runActivity.runId, runId), eq(runActivity.kind, i.kind), eq(runActivity.itemId, i.itemId)))
        .returning({ id: runActivity.itemId });
      if (done.length === 0) {
        await tx.insert(runActivity).values({ ...i, orgId, projectId, runId, rev, srcSeq: rev, startedAt: new Date() });
      }
    }
    await notifyRunStatus(tx, { orgId: opts.notifyOrg ?? orgId, runId, seq: 0 });
  });
}

const activityFrames = (s: Stream): RunActivityEvent[] =>
  ofType(s.messages, 'activity').map((m) => RunActivityEvent.parse(JSON.parse(m.data)));

describe('run activity frames', () => {
  const task = (itemId: string, text: string, status = 'running'): ActivityRow => ({
    kind: 'task',
    itemId,
    text,
    status,
    source: 'declared',
  });

  it('sends a snapshot after status, then a patch of only the items newer than the last sent rev', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    await writeActivity(aliceOrg, aliceProject, runId, 1, [task('t1', 'Write the tests')]);
    const s = await open(`/api/runs/${runId}/events`, alice);
    try {
      await s.waitFor((m) => ofType(m, 'activity').length >= 1);
      const order = s.messages.map((m) => m.event).filter((e) => e === 'status' || e === 'activity');
      expect(order).toEqual(['status', 'activity']);
      expect(ofType(s.messages, 'activity')[0]?.id).toBeUndefined();
      const [snap] = activityFrames(s);
      expect(snap?.mode).toBe('snapshot');
      if (snap?.mode !== 'snapshot') throw new Error('not a snapshot');
      expect(snap.activity.rev).toBe(1);
      expect(snap.activity.tasks.map((i) => i.id)).toEqual(['t1']);

      await writeActivity(aliceOrg, aliceProject, runId, 2, [task('t2', 'Fix the bug')]);
      await s.waitFor((m) => ofType(m, 'activity').length >= 2);
      const patch = activityFrames(s)[1];
      expect(patch?.mode).toBe('patch');
      if (patch?.mode !== 'patch') throw new Error('not a patch');
      expect(patch.rev).toBe(2);
      expect(patch.items.map((i) => [i.kind, i.id])).toEqual([['task', 't2']]);
      expect(ofType(s.messages, 'activity')[1]?.id).toBeUndefined();
    } finally {
      s.abort();
    }
  });

  it('a stream opened before the first report gets the capabilities in the patch', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    const s = await open(`/api/runs/${runId}/events`, alice);
    try {
      await s.waitFor((m) => ofType(m, 'activity').length >= 1);
      const [snap] = activityFrames(s);
      if (snap?.mode !== 'snapshot') throw new Error('not a snapshot');
      expect(snap.activity.capabilities).toEqual({ tasks: 'unknown', subagents: 'unknown', background: 'unknown' });

      await writeActivity(aliceOrg, aliceProject, runId, 1, [task('t1', 'Write the tests')]);
      await s.waitFor((m) => ofType(m, 'activity').length >= 2);
      const patch = activityFrames(s)[1];
      if (patch?.mode !== 'patch') throw new Error('not a patch');
      expect(patch.capabilities).toEqual({ tasks: 'reported', subagents: 'reported', background: 'reported' });
    } finally {
      s.abort();
    }
  });

  it('sends no frame for a duplicate rev, and a new snapshot on reconnect', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    await writeActivity(aliceOrg, aliceProject, runId, 1, [task('t1', 'One')]);
    const s = await open(`/api/runs/${runId}/events`, alice);
    try {
      await s.waitFor((m) => ofType(m, 'activity').length >= 1);
      await withOrg(t.db, aliceOrg, (tx) => notifyRunStatus(tx, { orgId: aliceOrg, runId, seq: 0 }));
      await commit(aliceOrg, runId, 'idle');
      await s.waitFor((m) => ofType(m, 'status').some((x) => x.data.includes('"idle"')));
      await sleep(200);
      expect(activityFrames(s)).toHaveLength(1);
    } finally {
      s.abort();
    }
    const again = await open(`/api/runs/${runId}/events`, alice, { 'last-event-id': '1' });
    try {
      await again.waitFor((m) => ofType(m, 'activity').length >= 1);
      expect(activityFrames(again)[0]?.mode).toBe('snapshot');
    } finally {
      again.abort();
    }
  });

  it('sends an empty snapshot with unknown capabilities for a run that reported nothing', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    const s = await open(`/api/runs/${runId}/events`, alice);
    try {
      await s.waitFor((m) => ofType(m, 'activity').length >= 1);
      const [snap] = activityFrames(s);
      if (snap?.mode !== 'snapshot') throw new Error('not a snapshot');
      expect(snap.activity).toMatchObject({ rev: 0, tasks: [], capabilities: { tasks: 'unknown' } });
    } finally {
      s.abort();
    }
  });

  it('a project frame follows an activity write, carries the summary and rev, and repeats nothing for a duplicate', async () => {
    const runId = await insertRun(aliceOrg, aliceProject);
    const s = await open(`/api/projects/${aliceProject}/events`, alice);
    try {
      await sleep(100);
      await writeActivity(aliceOrg, aliceProject, runId, 1, [
        task('t1', 'Fix the bug'),
        { kind: 'subagent', itemId: 's1', text: 'Explore', status: 'running', source: 'delegated' },
      ]);
      await s.waitFor((m) => ofType(m, 'run').length >= 1);
      const first = ProjectRunEvent.parse(JSON.parse(ofType(s.messages, 'run')[0]?.data ?? ''));
      expect(first).toMatchObject({
        runId,
        activityRev: 1,
        activity: { currentTask: { text: 'Fix the bug', source: 'declared' }, activeHelpers: 1 },
      });
      await withOrg(t.db, aliceOrg, (tx) => notifyRunStatus(tx, { orgId: aliceOrg, runId, seq: 0 }));
      await sleep(300);
      expect(ofType(s.messages, 'run')).toHaveLength(1);
      await writeActivity(aliceOrg, aliceProject, runId, 2, [task('t1', 'Fix the bug', 'completed')]);
      await s.waitFor((m) => ofType(m, 'run').length >= 2);
      const second = ProjectRunEvent.parse(JSON.parse(ofType(s.messages, 'run')[1]?.data ?? ''));
      expect(second.activityRev).toBe(2);
    } finally {
      s.abort();
    }
  });

  it("never sends another org's or another project's activity on a stream", async () => {
    const other = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const mine = await insertRun(aliceOrg, aliceProject);
    const foreign = await insertRun(bobOrg, bobProject);
    const sameOrgOtherProject = await insertRun(aliceOrg, other);
    const run = await open(`/api/runs/${mine}/events`, alice);
    const project = await open(`/api/projects/${aliceProject}/events`, alice);
    try {
      await run.waitFor((m) => ofType(m, 'activity').length >= 1);
      await writeActivity(bobOrg, bobProject, foreign, 1, [task('t1', 'Bob secret')]);
      await writeActivity(aliceOrg, other, sameOrgOtherProject, 1, [task('t1', 'P2 secret')]);
      // Forged: alice's org id naming bob's run.
      await writeActivity(bobOrg, bobProject, foreign, 2, [task('t2', 'Bob secret 2')], { notifyOrg: aliceOrg });
      await sleep(400);
      expect(activityFrames(run)).toHaveLength(1);
      expect(ofType(project.messages, 'run')).toHaveLength(0);
      expect(run.raw + project.raw).not.toContain('secret');
    } finally {
      run.abort();
      project.abort();
    }
    // The access check is unchanged: another org's run and an out-of-scope project stay 404.
    expect((await fetch(`${base}/api/runs/${foreign}/events`, { headers: { cookie: alice } })).status).toBe(404);
  });
});
