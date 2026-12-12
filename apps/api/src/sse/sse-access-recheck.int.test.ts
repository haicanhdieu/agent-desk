import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { runs, withOrg } from '@agentdesk/db';
import { createTestApp, type TestApp } from '../../test/helpers/app';
import { createOrg, grant, inviteAndLogin, revoke, userIdOf } from '../../test/helpers/auth';
import { freshStateDir, installFake, makeProject } from '../../test/helpers/fixtures';

const SAFETY_TICK_MS = 30_000;

let t: TestApp;
let base: string;
let aliceOrg: string;
let bobOrg: string;
let alice: string;
let bob: string;
let p1: string;
let p3: string;
let bobProject: string;

beforeAll(async () => {
  t = await createTestApp({ env: { FAKE_STATE_DIR: freshStateDir() }, wideFakeRepos: true });
  await t.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(t.app.getHttpServer().address() as AddressInfo).port}`;
  aliceOrg = (await createOrg(t, 'Recheck A', `recheck-a-${randomUUID().slice(0, 6)}`)).id;
  bobOrg = (await createOrg(t, 'Recheck B', `recheck-b-${randomUUID().slice(0, 6)}`)).id;
  alice = await inviteAndLogin(t, aliceOrg, 'recheck-alice', 'owner', { type: 'org' });
  bob = await inviteAndLogin(t, bobOrg, 'recheck-bob', 'owner', { type: 'org' });
  const conn = await installFake(t, alice);
  p1 = (await makeProject(t, alice, conn)).projectId;
  p3 = (await makeProject(t, alice, conn)).projectId;
  bobProject = (await makeProject(t, bob, await installFake(t, bob))).projectId;
});
afterAll(async () => {
  await t.close();
});
afterEach(() => {
  vi.useRealTimers();
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function insertRun(orgId: string, projectId: string): Promise<string> {
  return withOrg(t.db, orgId, async (tx) => {
    const [row] = await tx
      .insert(runs)
      .values({
        orgId,
        projectId,
        command: 'fix',
        skillName: 'fix',
        ticketRef: `recheck-${randomUUID().slice(0, 8)}`,
        ticketKind: 'issue',
        checkoutRef: 'refs/heads/main',
        triggerSource: 'webhook',
        status: 'running',
      })
      .returning({ id: runs.id });
    if (!row) throw new Error('no row');
    return row.id;
  });
}

interface Stream {
  status: number;
  frames: () => string;
  closed: Promise<void>;
  abort: () => void;
}

async function open(path: string, cookie: string): Promise<Stream> {
  const ac = new AbortController();
  const res = await fetch(`${base}${path}`, { headers: { cookie }, signal: ac.signal });
  let raw = '';
  const closed = (async () => {
    if (!res.body || res.status !== 200) return;
    try {
      const decoder = new TextDecoder();
      for await (const chunk of res.body) raw += decoder.decode(chunk as Uint8Array, { stream: true });
    } catch {
      // aborted
    }
  })();
  return { status: res.status, frames: () => raw, closed, abort: () => ac.abort() };
}

async function until(pred: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(20);
  }
  throw new Error('timed out');
}

const closedWithin = (s: Stream, ms = 5000): Promise<boolean> =>
  Promise.race([s.closed.then(() => true), sleep(ms).then(() => false)]);

/** An admin scoped to P3 (so the session works) who also holds P1 through a separate grant. */
async function scopedUser(handle: string): Promise<{ cookie: string; assignmentId: string }> {
  const cookie = await inviteAndLogin(t, aliceOrg, handle, 'admin', { type: 'project', projectIds: [p3] });
  const userId = await userIdOf(t, handle);
  const assignment = await grant(t, aliceOrg, userId, 'admin', { type: 'project', projectId: p1 });
  return { cookie, assignmentId: assignment.id };
}

describe('event streams recheck access on the safety tick', () => {
  it('closes a run stream on the next safety tick after the project grant is revoked, and a new connect is 404', async () => {
    const { cookie, assignmentId } = await scopedUser('recheck-run-revoked');
    const runId = await insertRun(aliceOrg, p1);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const stream = await open(`/api/runs/${runId}/events`, cookie);
    try {
      expect(stream.status).toBe(200);
      await until(() => stream.frames().includes('event: status'));
      await revoke(t, aliceOrg, assignmentId);
      await vi.advanceTimersByTimeAsync(SAFETY_TICK_MS);
      expect(await closedWithin(stream)).toBe(true);
      expect((await fetch(`${base}/api/runs/${runId}/events`, { headers: { cookie } })).status).toBe(404);
    } finally {
      stream.abort();
    }
  });

  it('closes a project stream on the next safety tick after the project grant is revoked', async () => {
    const { cookie, assignmentId } = await scopedUser('recheck-project-revoked');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const stream = await open(`/api/projects/${p1}/events`, cookie);
    try {
      expect(stream.status).toBe(200);
      await revoke(t, aliceOrg, assignmentId);
      await vi.advanceTimersByTimeAsync(SAFETY_TICK_MS);
      expect(await closedWithin(stream)).toBe(true);
    } finally {
      stream.abort();
    }
  });

  it('keeps a stream open across safety ticks while the access stays', async () => {
    const { cookie } = await scopedUser('recheck-kept');
    const runId = await insertRun(aliceOrg, p1);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const stream = await open(`/api/runs/${runId}/events`, cookie);
    try {
      expect(stream.status).toBe(200);
      await until(() => stream.frames().includes('event: status'));
      await vi.advanceTimersByTimeAsync(SAFETY_TICK_MS * 2);
      expect(await closedWithin(stream, 500)).toBe(false);
      await until(() => stream.frames().includes(': ping'));
    } finally {
      stream.abort();
    }
  });

  it("refuses another org's run and project streams with 404 before any frame", async () => {
    const bobRun = await insertRun(bobOrg, bobProject);
    const run = await fetch(`${base}/api/runs/${bobRun}/events`, { headers: { cookie: alice } });
    expect(run.status).toBe(404);
    expect(run.headers.get('content-type')).toContain('application/problem+json');
    expect((await fetch(`${base}/api/projects/${bobProject}/events`, { headers: { cookie: alice } })).status).toBe(404);
    const own = await open(`/api/runs/${bobRun}/events`, bob);
    own.abort();
    expect(own.status).toBe(200);
  });
});
