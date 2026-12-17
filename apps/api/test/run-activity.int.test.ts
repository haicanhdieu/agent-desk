import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { projects, runActivity, runActivityState, runs, withOrg } from '@agentdesk/db';
import type { AgentActivity, RunDto, RunListResponse } from '@agentdesk/contracts';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { freshStateDir, installFake, makeProject } from './helpers/fixtures';

let t: TestApp;
let alice: string;
let bob: string;
let viewer: string;
let p1Admin: string;
let orgId: string;
let p1: string;
let p2: string;

beforeAll(async () => {
  t = await createTestApp({
    env: {
      FAKE_STATE_DIR: freshStateDir(),
      PROVIDER_PLUGINS: 'github-code,github-board,fake-code,fake-board,claude-agent,codex-agent,opencode-agent',
    },
    wideFakeRepos: true,
  });
  orgId = (await createOrg(t, 'Alice', 'alice')).id;
  const bobOrgId = (await createOrg(t, 'Bob', 'bob')).id;
  alice = await inviteAndLogin(t, orgId, 'alice', 'owner', { type: 'org' });
  bob = await inviteAndLogin(t, bobOrgId, 'bob', 'owner', { type: 'org' });
  const conn = await installFake(t, alice);
  const made = await makeProject(t, alice, conn);
  p1 = made.projectId;
  await withOrg(t.db, orgId, (tx) =>
    tx.update(projects).set({ codeConnectionId: conn, repoPath: made.repoPath }).where(eq(projects.id, p1)),
  );
  p2 = (await makeProject(t, alice, await installFake(t, alice))).projectId;
  viewer = await inviteAndLogin(t, orgId, 'act-viewer', 'viewer', { type: 'org' });
  p1Admin = await inviteAndLogin(t, orgId, 'act-p1-admin', 'admin', { type: 'project', projectIds: [p1] });
});
afterAll(async () => {
  await t.close();
});

let seq = 0;
async function insertRun(over: Partial<typeof runs.$inferInsert> = {}, project = p1) {
  seq += 1;
  return withOrg(t.db, orgId, async (tx) => {
    const [row] = await tx
      .insert(runs)
      .values({
        orgId,
        projectId: project,
        command: 'fix',
        skillName: 'fix',
        ticketRef: `act-${seq}`,
        ticketKind: 'issue',
        checkoutRef: 'refs/heads/main',
        triggerSource: 'webhook',
        ...over,
      })
      .returning();
    if (!row) throw new Error('no row');
    return row;
  });
}

type Item = { kind: string; itemId: string; text: string; status: string; source: string; rev: number };
async function seedActivity(
  runId: string,
  project: string,
  items: Item[],
  state: { rev?: number; capabilities?: Record<string, 'reported' | 'unsupported'>; capReached?: boolean } = {},
) {
  await withOrg(t.db, orgId, async (tx) => {
    await tx.insert(runActivityState).values({
      runId,
      orgId,
      projectId: project,
      rev: state.rev ?? items.length,
      capabilities: state.capabilities ?? { tasks: 'reported', subagents: 'reported', background: 'reported' },
      capReached: state.capReached ?? false,
    });
    if (items.length > 0) {
      await tx.insert(runActivity).values(
        items.map((i) => ({
          orgId,
          projectId: project,
          runId,
          ...i,
          srcSeq: i.rev,
          startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i.rev)),
          endedAt: i.status === 'running' ? null : new Date(Date.UTC(2026, 0, 1, 0, 1, i.rev)),
        })),
      );
    }
  });
}

const get = (url: string, cookie = alice) => t.app.inject({ method: 'GET', url, headers: { cookie } });
const read = async (runId: string, cookie = alice) =>
  expectContract('runs.activity', await get(`/api/runs/${runId}/activity`, cookie)) as AgentActivity;

const ITEMS: Item[] = [
  { kind: 'task', itemId: 't1', text: 'Write the tests', status: 'completed', source: 'declared', rev: 1 },
  { kind: 'task', itemId: 't2', text: 'Fix the bug', status: 'running', source: 'declared', rev: 2 },
  { kind: 'subagent', itemId: 's1', text: 'Explore repo', status: 'running', source: 'delegated', rev: 3 },
  { kind: 'subagent', itemId: 's2', text: 'Review diff', status: 'completed', source: 'delegated', rev: 4 },
  { kind: 'background', itemId: 'b1', text: 'npm run dev', status: 'running', source: 'delegated', rev: 5 },
  { kind: 'action', itemId: 'current', text: 'Edit a.ts', status: 'running', source: 'observed', rev: 6 },
];

describe('GET /api/runs/:runId/activity', () => {
  it('returns the tasks, helpers, capabilities, current task and rev of a run that reported', async () => {
    const run = await insertRun({ status: 'running' });
    await seedActivity(run.id, p1, ITEMS, { rev: 6 });
    const a = await read(run.id);
    expect(a.tasks.map((i) => i.id)).toEqual(['t1', 't2']);
    expect(a.subagents.map((i) => i.id)).toEqual(['s1', 's2']);
    expect(a.background.map((i) => i.id)).toEqual(['b1']);
    expect(a.tasks[1]).toMatchObject({ text: 'Fix the bug', status: 'running', source: 'declared', endedAt: null });
    expect(a.tasks[0]?.endedAt).not.toBeNull();
    expect(a.currentTask).toEqual({ text: 'Fix the bug', source: 'declared' });
    expect(a.capabilities).toEqual({ tasks: 'reported', subagents: 'reported', background: 'reported' });
    expect(a.capReached).toBe(false);
    expect(a.rev).toBe(6);
  });

  it('the observed action is the current task of a running run with no task or helper, and never a list row', async () => {
    const run = await insertRun({ status: 'running' });
    await seedActivity(run.id, p1, [ITEMS[5] as Item], { rev: 1 });
    const a = await read(run.id);
    expect(a.currentTask).toEqual({ text: 'Edit a.ts', source: 'observed' });
    expect([...a.tasks, ...a.subagents, ...a.background]).toEqual([]);
  });

  it('BR-22: a legacy run with no state row reads as unknown, empty and rev 0', async () => {
    const run = await insertRun({ status: 'succeeded' });
    expect(await read(run.id)).toEqual({
      currentTask: null,
      tasks: [],
      subagents: [],
      background: [],
      capabilities: { tasks: 'unknown', subagents: 'unknown', background: 'unknown' },
      capReached: false,
      rev: 0,
    });
  });

  it('a run whose runner sent unsupported reads as unsupported, with the cap flag', async () => {
    const run = await insertRun({ status: 'running' });
    await seedActivity(run.id, p1, [], {
      rev: 0,
      capabilities: { tasks: 'unsupported', subagents: 'unsupported', background: 'reported' },
      capReached: true,
    });
    const a = await read(run.id);
    expect(a.capabilities).toEqual({ tasks: 'unsupported', subagents: 'unsupported', background: 'reported' });
    expect(a.capReached).toBe(true);
  });

  it('a viewer, who holds run:read, is allowed', async () => {
    const run = await insertRun({ status: 'running' });
    await seedActivity(run.id, p1, ITEMS, { rev: 6 });
    expect((await read(run.id, viewer)).tasks).toHaveLength(2);
  });

  it("another org's run is 404 with the body of a missing run, and no session is 401", async () => {
    const run = await insertRun({ status: 'running' });
    await seedActivity(run.id, p1, ITEMS, { rev: 6 });
    const other = await get(`/api/runs/${run.id}/activity`, bob);
    const missing = await get(`/api/runs/${randomUUID()}/activity`, bob);
    expect(other.statusCode).toBe(404);
    const sans = (res: typeof other) => ({ ...(res.json() as Record<string, unknown>), requestId: null });
    expect(sans(other)).toEqual(sans(missing));
    expect((await get(`/api/runs/${run.id}/activity`, '')).statusCode).toBe(401);
  });

  it('an admin on P1 reads a P1 run and gets 404 for a P2 run, and a missing run is 404', async () => {
    const own = await insertRun({ status: 'running' });
    const foreign = await insertRun({ status: 'running' }, p2);
    await seedActivity(own.id, p1, ITEMS, { rev: 6 });
    await seedActivity(foreign.id, p2, ITEMS, { rev: 6 });
    expect((await read(own.id, p1Admin)).tasks).toHaveLength(2);
    const denied = await get(`/api/runs/${foreign.id}/activity`, p1Admin);
    expect(denied.statusCode).toBe(404);
    expect(denied.body).not.toContain('Fix the bug');
    expect((await get(`/api/runs/${randomUUID()}/activity`, p1Admin)).statusCode).toBe(404);
  });
});

describe('RunDto.activity', () => {
  it('is null for a run that reported nothing, in detail and in the list', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const run = await insertRun({ status: 'running' }, pid);
    expect((expectContract('runs.get', await get(`/api/runs/${run.id}`)) as RunDto).activity).toBeNull();
    const list = expectContract('runs.list', await get(`/api/projects/${pid}/runs`)) as RunListResponse;
    expect(list.items.find((i) => i.id === run.id)?.activity).toBeNull();
  });

  it('carries the current task and the running helpers, in detail and in the list', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const run = await insertRun({ status: 'running' }, pid);
    await seedActivity(run.id, pid, ITEMS, { rev: 6 });
    const expected = { currentTask: { text: 'Fix the bug', source: 'declared' }, activeHelpers: 2 };
    expect((expectContract('runs.get', await get(`/api/runs/${run.id}`)) as RunDto).activity).toEqual(expected);
    const list = expectContract('runs.list', await get(`/api/projects/${pid}/runs`)) as RunListResponse;
    expect(list.items.find((i) => i.id === run.id)?.activity).toEqual(expected);
  });

  it("never shows another project's activity rows on a run with the same id filter", async () => {
    const run = await insertRun({ status: 'running' });
    // A row written under another project id for this run must not count (project_id filter).
    await seedActivity(run.id, p2, ITEMS, { rev: 6 });
    expect((expectContract('runs.get', await get(`/api/runs/${run.id}`)) as RunDto).activity).toBeNull();
    expect((await read(run.id)).capabilities.tasks).toBe('unknown');
  });
});
