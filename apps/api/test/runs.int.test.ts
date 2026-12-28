import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApplicationFailure, WorkflowNotFoundError, WorkflowUpdateFailedError } from '@temporalio/client';
import { eq, inArray, sql } from 'drizzle-orm';
import { UPDATE, validateSourceRecords, writePriceVersion } from '@agentdesk/core';
import {
  agents,
  connections,
  inboundEvents,
  projects,
  runBlockedSites,
  runEvents,
  runners,
  rules,
  runTranscriptEntries,
  runChangeRequests,
  runs,
  withOrg,
} from '@agentdesk/db';
import type {
  BlockedSitePage,
  IgnoredEventDto,
  Page,
  RunDto,
  RunListResponse,
  RunLogResponse,
  RunStatsDto,
  RunTranscriptResponse,
  RunUsageDetail,
  RunUsageSummary,
} from '@agentdesk/contracts';
import { GateTotalsClient } from '../src/resources/gate-totals.client';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin, userIdOf } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { customRole, loginWithRole } from './helpers/project-env';
import { freshStateDir, installFake, makeProject, seedProjectWithConnections } from './helpers/fixtures';
import { createRunner, defaultRunnerId, putRunnerSize } from './helpers/runners';
import { insertManyUsage, insertUsage, makeUsageEntry, type UsageInsert } from './helpers/usage';
import { usageFor } from '../src/runs/run-usage';

let t: TestApp;
let alice: string;
let bob: string;
let projectId: string;
let orgId: string;
let bobOrgId: string;

beforeAll(async () => {
  t = await createTestApp({
    env: {
      FAKE_STATE_DIR: freshStateDir(),
      PROVIDER_PLUGINS: 'github-code,github-board,fake-code,fake-board,claude-agent,codex-agent,opencode-agent',
      RESOURCE_POOL_CPU_MILLICORES: '100000',
      RESOURCE_POOL_MEMORY_MIB: '200000',
    },
    wideFakeRepos: true,
  });
  orgId = (await createOrg(t, 'Alice', 'alice')).id;
  bobOrgId = (await createOrg(t, 'Bob', 'bob')).id;
  alice = await inviteAndLogin(t, orgId, 'alice', 'owner', { type: 'org' });
  bob = await inviteAndLogin(t, bobOrgId, 'bob', 'owner', { type: 'org' });
  const conn = await installFake(t, alice);
  const made = await makeProject(t, alice, conn);
  projectId = made.projectId;
  // makeProject answers a project with no sides: give it the connection for both, as a connected project has.
  await withOrg(t.db, orgId, (tx) =>
    tx.update(projects).set({ codeConnectionId: conn, repoPath: made.repoPath }).where(eq(projects.id, projectId)),
  );
});
afterAll(async () => {
  await t.close();
});

let seq = 0;
async function insertRun(
  over: Partial<typeof runs.$inferInsert> = {},
  project = projectId,
): Promise<typeof runs.$inferSelect> {
  seq += 1;
  // A change request the run created is a row of its own (run_change_requests), never the old run columns.
  const { changeRequestUrl, changeRequestRef, ...values } = over;
  return withOrg(t.db, orgId, async (tx) => {
    const [row] = await tx
      .insert(runs)
      .values({
        orgId,
        projectId: project,
        command: 'fix',
        // The trigger snapshot new code reads; a test that sets `command` gets a matching snapshot.
        triggerType: 'command',
        triggerConfig:
          over.command === undefined ? { command: 'fix' } : over.command === null ? null : { command: over.command },
        skillName: 'fix',
        ticketRef: `t-${seq}`,
        ticketKind: 'issue',
        checkoutRef: 'refs/heads/main',
        triggerSource: 'webhook',
        ...values,
      })
      .returning();
    if (!row) throw new Error('no row');
    if (changeRequestUrl && changeRequestRef) {
      await tx.insert(runChangeRequests).values({
        orgId,
        projectId: project,
        runId: row.id,
        url: changeRequestUrl,
        ref: changeRequestRef,
        source: 'broker',
      });
    }
    return row;
  });
}

const get = (url: string, cookie = alice) => t.app.inject({ method: 'GET', url, headers: { cookie } });
const post = (url: string, cookie = alice) => t.app.inject({ method: 'POST', url, headers: { cookie } });
const listRuns = (query: string, id = projectId, cookie = alice) => get(`/api/projects/${id}/runs${query}`, cookie);

describe('runs list', () => {
  it('needs_you returns only idle runs; other filters partition by status', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    for (const status of ['queued', 'starting', 'running', 'idle', 'succeeded', 'failed', 'cancelled', 'timed_out']) {
      await insertRun({ status }, pid);
    }
    const statuses = async (filter: string) =>
      (expectContract('runs.list', await listRuns(`?filter=${filter}`, pid)) as RunListResponse).items
        .map((r) => r.status)
        .sort();
    expect(await statuses('needs_you')).toEqual(['idle']);
    expect(await statuses('active')).toEqual(['idle', 'running', 'starting']);
    expect(await statuses('queued')).toEqual(['queued']);
    expect(await statuses('ended')).toEqual(['cancelled', 'failed', 'succeeded', 'timed_out']);
    expect(await statuses('all')).toHaveLength(8);
    expect((expectContract('runs.list', await listRuns('', pid)) as RunListResponse).items).toHaveLength(8);
  });

  it('filters by ticket and is scoped to the org', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    await insertRun({ ticketRef: 'abc' }, pid);
    await insertRun({ ticketRef: 'def' }, pid);
    const res = expectContract('runs.list', await listRuns('?ticket=abc', pid)) as RunListResponse;
    expect(res.items.map((r) => r.ticket?.ref)).toEqual(['abc']);
    expect((await listRuns('', pid, bob)).statusCode).toBe(404);
  });

  async function seedRuns(n: number, over: Partial<typeof runs.$inferInsert> = {}) {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    // One bulk insert: distinct queued_at, the newest last inserted (so the list order is the reverse of insertion).
    await withOrg(t.db, orgId, (tx) =>
      tx.insert(runs).values(
        Array.from({ length: n }, (_, i) => ({
          orgId,
          projectId: pid,
          command: 'fix',
          skillName: 'fix',
          ticketRef: `bulk-${i}`,
          ticketKind: 'issue' as const,
          checkoutRef: 'refs/heads/main',
          triggerSource: 'webhook' as const,
          queuedAt: new Date(base + i * 1000),
          ...over,
        })),
      ),
    );
    return pid;
  }
  const pageOf = async (query: string, pid: string, cookie = alice) =>
    expectContract('runs.list', await listRuns(query, pid, cookie)) as RunListResponse;

  it('pages runs: defaults, total, past the end', async () => {
    const pid = await seedRuns(45);
    const first = await pageOf('', pid);
    expect(first).toMatchObject({ page: 1, pageSize: 20, total: 45 });
    expect(first.items).toHaveLength(20);
    expect((await pageOf('?page=3', pid)).items).toHaveLength(5);
    const past = await listRuns('?page=4', pid);
    expect(past.statusCode).toBe(200);
    expect(past.json()).toMatchObject({ items: [], page: 4, total: 45 });
  });

  it('pages are disjoint and complete with identical queued_at, ordered by id', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const same = new Date('2026-01-01T00:00:00.123Z');
    const ids = new Set<string>();
    for (let i = 0; i < 7; i += 1) ids.add((await insertRun({ queuedAt: same }, pid)).id);
    const seen: string[] = [];
    for (let page = 1; page <= 4; page += 1) {
      const res = await pageOf(`?pageSize=2&page=${page}`, pid);
      expect(res.items.length).toBe(page === 4 ? 1 : 2);
      seen.push(...res.items.map((r) => r.id));
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen)).toEqual(ids);
    expect(seen).toEqual([...seen].sort());
  });

  it('rejects page and pageSize out of bounds', async () => {
    for (const q of ['?page=0', '?pageSize=101', '?pageSize=0', '?page=2147483648', '?limit=1000']) {
      const res = await listRuns(q);
      expect(res.statusCode, q).toBe(400);
    }
  });

  it('total counts the filter and the ticket', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    for (const status of ['succeeded', 'failed', 'running', 'queued']) await insertRun({ status, ticketRef: 'T' }, pid);
    await insertRun({ status: 'failed', ticketRef: 'U' }, pid);
    const res = await pageOf('?filter=ended&ticket=T', pid);
    expect(res.total).toBe(2);
    expect(res.items.map((r) => r.ticket?.ref)).toEqual(['T', 'T']);
    expect((await pageOf('?filter=ended', pid)).total).toBe(3);
  });

  it("another org's runs are never counted", async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    await insertRun({}, pid);
    expect((await pageOf('', pid)).total).toBe(1);
    const bobProject = (await makeProject(t, bob, await installFake(t, bob))).projectId;
    expect((await pageOf('', bobProject, bob)).total).toBe(0);
  });
});

describe('runs.stats', () => {
  const stats = (query: string, id = projectId, cookie = alice) =>
    get(`/api/projects/${id}/runs/stats${query}`, cookie);
  const SINCE = '2026-03-10T00:00:00.000Z';

  async function seedMixed() {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const old = new Date('2026-01-01T00:00:00.000Z');
    const statuses = [
      'queued',
      'starting',
      'running',
      'idle',
      'paused',
      'done',
      'succeeded',
      'succeeded',
      'succeeded',
      'failed',
      'failed',
      'expired',
    ];
    const made: (typeof runs.$inferSelect)[] = [];
    for (const status of statuses) made.push(await insertRun({ status, queuedAt: old }, pid));
    await withOrg(t.db, orgId, (tx) =>
      tx.execute(sql`insert into inbound_events (provider, channel, delivery_id, org_id, project_id, outcome)
        select 'fake', 'poll', 'st-' || ${pid}::text || g, ${orgId}::uuid, ${pid}::uuid, 'ignored_no_command' from generate_series(1, 3) g`),
    );
    return { pid, made };
  }

  it('counts match the runs.list totals of each filter, plus the ignored events', async () => {
    const { pid } = await seedMixed();
    const res = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
    expect(res.counts).toEqual({ needs_you: 2, active: 4, queued: 1, ended: 6, all: 12, ignored: 3 });
    for (const [filter, n] of [
      ['needs_you', 2],
      ['active', 4],
      ['queued', 1],
      ['ended', 6],
      ['all', 12],
    ] as const) {
      const list = expectContract('runs.list', await listRuns(`?filter=${filter}`, pid)) as RunListResponse;
      expect(list.items, filter).toHaveLength(n);
    }
  });

  it('today counts runs queued at or after since, and failed ones among them', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    await insertRun({ status: 'succeeded', queuedAt: new Date('2026-03-10T00:00:00.000Z') }, pid);
    await insertRun({ status: 'failed', queuedAt: new Date('2026-03-10T00:00:01.000Z') }, pid);
    await insertRun({ status: 'failed', queuedAt: new Date('2026-03-09T23:59:59.000Z') }, pid);
    const res = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
    expect(res.today).toEqual({ total: 2, failed: 1 });
    // 2026-03-10T02:00:00+02:00 is 2026-03-10T00:00:00Z, the same instant.
    const offset = expectContract('runs.stats', await stats('?since=2026-03-10T02:00:00%2B02:00', pid)) as RunStatsDto;
    expect(offset.today).toEqual({ total: 2, failed: 1 });
    const later = expectContract('runs.stats', await stats('?since=2026-03-10T01:00:00%2B02:00', pid)) as RunStatsDto;
    expect(later.today.total).toBe(3);
  });

  it('idleRun is the newest idle run as a list item, and null when none is idle', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const none = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
    expect(none.idleRun).toBeNull();
    expect(none.nextQueuedNumber).toBeNull();
    await insertRun({ status: 'idle', queuedAt: new Date('2026-01-01T00:00:00Z') }, pid);
    const newest = await insertRun(
      { status: 'idle', queuedAt: new Date('2026-02-01T00:00:00Z'), ticketRef: 'tk' },
      pid,
    );
    await insertRun({ status: 'succeeded', queuedAt: new Date('2026-02-02T00:00:00Z'), ticketRef: 'tk' }, pid);
    const res = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
    expect(res.idleRun).toMatchObject({ id: newest.id, ticketRunCount: 2 });
    expect(res.idleRun).not.toHaveProperty('prompt');
  });

  it('nextQueuedNumber is the number of the oldest queued run', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    await insertRun({ status: 'queued', queuedAt: new Date('2026-02-01T00:00:00Z') }, pid);
    const oldest = await insertRun({ status: 'queued', queuedAt: new Date('2026-01-01T00:00:00Z') }, pid);
    const res = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
    expect(res.nextQueuedNumber).toBe(oldest.number);
  });

  describe('capacity (CPU, RAM and the runs each enabled spawner can still start)', () => {
    async function capacityProject() {
      // The org's room counts every project's live runs: start from none, whatever earlier cases left behind.
      await withOrg(t.db, orgId, (tx) => tx.delete(runs).where(eq(runs.orgId, orgId)));
      const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
      for (const [dimension, maximum] of [
        ['cpu', 4000],
        ['memory', 8192],
      ] as const) {
        await t.db.pool.query(
          `insert into platform_org_allocations (target_org_id, dimension, guaranteed, maximum)
           values ($1, $2, 0, $3)
           on conflict (target_org_id, dimension) do update set maximum = excluded.maximum`,
          [orgId, dimension, maximum * 4],
        );
        await withOrg(t.db, orgId, (tx) =>
          tx.execute(sql`insert into resource_allocations (org_id, project_id, dimension, guaranteed, maximum)
            values (${orgId}, ${pid}, ${dimension}, 0, ${maximum})
            on conflict (org_id, project_id, dimension) do update set maximum = excluded.maximum`),
        );
      }
      const def = await defaultRunnerId(t, orgId, pid);
      const big = await createRunner(t, alice, pid, { name: 'cap-big' });
      expect((await putRunnerSize(t, alice, def, { cpuMillicores: 500, memoryMiB: 1024 })).statusCode).toBe(200);
      expect((await putRunnerSize(t, alice, big.id, { cpuMillicores: 1000, memoryMiB: 2048 })).statusCode).toBe(200);
      const spawner = (name: string, runnerId: string | null, enabled = true) =>
        withOrg(t.db, orgId, (tx) =>
          tx.insert(rules).values({
            orgId,
            projectId: pid,
            name,
            command: name,
            triggerType: 'command',
            triggerConfig: { command: name, target: 'any', labelFilter: [] },
            prompt: 'p',
            runnerId,
            enabled,
          }),
        );
      await spawner('dev-build', big.id);
      await spawner('dev-review', null);
      await spawner('switched-off', big.id, false);
      return { pid, big };
    }

    it('counts what live runs hold and the runs each enabled spawner fits at its own runner size', async () => {
      const { pid, big } = await capacityProject();
      await insertRun(
        { status: 'running', runnerId: big.id, runnerSize: { cpuMillicores: 1000, memoryMiB: 2048 } },
        pid,
      );
      // A queued run holds nothing yet.
      await insertRun(
        { status: 'queued', runnerId: big.id, runnerSize: { cpuMillicores: 1000, memoryMiB: 2048 } },
        pid,
      );
      const res = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
      expect(res.capacity.cpuMillicores).toEqual({ used: 1000, total: 4000 });
      expect(res.capacity.memoryMiB).toEqual({ used: 2048, total: 8192 });
      expect(res.capacity.free.map((f) => [f.name, f.count]).sort()).toEqual([
        ['dev-build', 3],
        ['dev-review', 6],
      ]);
    });

    it('counts the reserved columns of a live run, not its runner size', async () => {
      const { pid, big } = await capacityProject();
      await insertRun(
        {
          status: 'running',
          runnerId: big.id,
          runnerSize: { cpuMillicores: 1000, memoryMiB: 2048 },
          reservedCpuMillicores: 2000,
          reservedMemoryMib: 4096,
        },
        pid,
      );
      const res = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
      expect(res.capacity.cpuMillicores.used).toBe(2000);
      expect(res.capacity.memoryMiB.used).toBe(4096);
      expect(res.capacity.free.map((f) => [f.name, f.count]).sort()).toEqual([
        ['dev-build', 2],
        ['dev-review', 4],
      ]);
    });

    it('falls back to the default pod size for a live run with no runner size and no reservation', async () => {
      const { pid } = await capacityProject();
      await insertRun({ status: 'running', runnerSize: null }, pid);
      const res = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
      // The RUN_POD_* defaults: 2 CPU and 2Gi.
      expect(res.capacity.cpuMillicores.used).toBe(2000);
      expect(res.capacity.memoryMiB.used).toBe(2048);
    });

    it('falls back to the default pod size for a live run whose runner was deleted', async () => {
      const { pid } = await capacityProject();
      const gone = await createRunner(t, alice, pid, { name: 'cap-gone' });
      const run = await insertRun({ status: 'running', runnerId: gone.id, runnerSize: null }, pid);
      await withOrg(t.db, orgId, (tx) => tx.delete(runners).where(eq(runners.id, gone.id)));
      const res = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
      expect(run.reservedCpuMillicores).toBeNull();
      expect(res.capacity.cpuMillicores.used).toBe(2000);
      expect(res.capacity.memoryMiB.used).toBe(2048);
    });

    it('bounds the free counts by the pool room the gate reports', async () => {
      const { pid } = await capacityProject();
      await withOrg(t.db, orgId, (tx) => tx.delete(runs).where(eq(runs.orgId, orgId)));
      const read = vi.spyOn(t.app.get(GateTotalsClient), 'read').mockResolvedValue({
        // The pool is 100000 / 200000: 1000m of CPU is left.
        poolReserved: { cpuMillicores: 99000, memoryMiB: 1000 },
        byOrg: {},
      });
      try {
        const res = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
        expect(res.capacity.free.map((f) => [f.name, f.count]).sort()).toEqual([
          ['dev-build', 1],
          ['dev-review', 2],
        ]);
      } finally {
        read.mockRestore();
      }
    });

    it('keeps the header total at the project and org maximums when the pool is smaller', async () => {
      const { pid } = await capacityProject();
      await withOrg(t.db, orgId, (tx) => tx.delete(runs).where(eq(runs.orgId, orgId)));
      const read = vi.spyOn(t.app.get(GateTotalsClient), 'read').mockResolvedValue({
        // The pool is 100000 / 200000: 2000m of CPU is left, below the project's 4000m.
        poolReserved: { cpuMillicores: 98000, memoryMiB: 1000 },
        byOrg: {},
      });
      try {
        const res = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
        expect(res.capacity.cpuMillicores.total).toBe(4000);
        expect(res.capacity.free.map((f) => [f.name, f.count]).sort()).toEqual([
          ['dev-build', 2],
          ['dev-review', 4],
        ]);
      } finally {
        read.mockRestore();
      }
    });

    it("takes the org's used room from the gate when it answers (it also counts setup-test leases)", async () => {
      const { pid } = await capacityProject();
      await withOrg(t.db, orgId, (tx) => tx.delete(runs).where(eq(runs.orgId, orgId)));
      const read = vi.spyOn(t.app.get(GateTotalsClient), 'read').mockResolvedValue({
        poolReserved: { cpuMillicores: 14000, memoryMiB: 0 },
        // The org maximum is 16000: 2000m is left, though no run row holds any.
        // Another org's large figure must not be read.
        byOrg: {
          [orgId]: { cpuMillicores: 14000, memoryMiB: 0 },
          [randomUUID()]: { cpuMillicores: 99000, memoryMiB: 99000 },
        },
      });
      try {
        const res = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
        expect(res.capacity.cpuMillicores.used).toBe(0);
        expect(res.capacity.free.map((f) => [f.name, f.count]).sort()).toEqual([
          ['dev-build', 2],
          ['dev-review', 4],
        ]);
      } finally {
        read.mockRestore();
      }
    });

    it('counts a spawner whose runner was deleted, or that has no name, at the default runner size', async () => {
      const { pid } = await capacityProject();
      await withOrg(t.db, orgId, (tx) =>
        tx.insert(rules).values({
          orgId,
          projectId: pid,
          name: null,
          command: 'legacy',
          triggerType: 'command',
          triggerConfig: { command: 'legacy', target: 'any', labelFilter: [] },
          prompt: 'p',
          runnerId: null,
          enabled: true,
        }),
      );
      const res = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
      // The default runner is 500m / 1024 MiB: 4000 / 500 = 8 and 8192 / 1024 = 8.
      expect(res.capacity.free.find((f) => f.name === 'legacy')?.count).toBe(8);
    });

    it("takes the org's room into account: another project's runs and spawners are not counted as this one's", async () => {
      const { pid } = await capacityProject();
      // Earlier cases leave live runs in this org; they would hold its room too.
      await withOrg(t.db, orgId, (tx) => tx.delete(runs).where(eq(runs.orgId, orgId)));
      const other = (await makeProject(t, alice, await installFake(t, alice))).projectId;
      await insertRun(
        { status: 'running', reservedCpuMillicores: 2000, reservedMemoryMib: 2048, runnerSize: null },
        other,
      );
      await withOrg(t.db, orgId, (tx) =>
        tx.insert(rules).values({
          orgId,
          projectId: other,
          name: 'other-spawner',
          command: 'other',
          triggerType: 'command',
          triggerConfig: { command: 'other', target: 'any', labelFilter: [] },
          prompt: 'p',
          enabled: true,
        }),
      );
      // The org maximum (set to 4x the project's by capacityProject) is cut to 5000 / 100000.
      await t.db.pool.query(
        `update platform_org_allocations set maximum = 5000 where target_org_id = $1 and dimension = 'cpu'`,
        [orgId],
      );
      const res = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
      expect(res.capacity.cpuMillicores).toEqual({ used: 0, total: 4000 });
      expect(res.capacity.free.map((f) => f.name)).not.toContain('other-spawner');
      // 5000 - 2000 held by the other project = 3000 of CPU left: dev-build (1000m) fits 3, dev-review (500m) fits 6.
      expect(res.capacity.free.map((f) => [f.name, f.count]).sort()).toEqual([
        ['dev-build', 3],
        ['dev-review', 6],
      ]);
    });

    it('is not shown to another org: its project is a 404', async () => {
      const { pid } = await capacityProject();
      expect((await stats(`?since=${SINCE}`, pid, bob)).statusCode).toBe(404);
    });
  });

  it('a missing or malformed since is 400', async () => {
    expect((await stats('')).statusCode).toBe(400);
    expect((await stats('?since=yesterday')).statusCode).toBe(400);
  });

  it("another org's project is 404 and its runs never change this org's counts", async () => {
    const { pid } = await seedMixed();
    expect((await stats(`?since=${SINCE}`, pid, bob)).statusCode).toBe(404);
    const bobProject = (await makeProject(t, bob, await installFake(t, bob))).projectId;
    const before = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
    const bobOrg = ((await t.db.pool.query("select id from organization where slug = 'bob'")).rows[0] as { id: string })
      .id;
    await withOrg(t.db, bobOrg, (tx) =>
      tx.insert(runs).values({
        orgId: bobOrg,
        projectId: bobProject,
        command: 'fix',
        skillName: 'fix',
        ticketRef: 'b-1',
        ticketKind: 'issue',
        checkoutRef: 'refs/heads/main',
        triggerSource: 'webhook',
        status: 'idle',
      }),
    );
    const after = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
    expect(after).toEqual(before);
  });

  it('GET .../runs/stats is not taken by runs.byNumber', async () => {
    const res = await stats(`?since=${SINCE}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveProperty('counts');
  });

  it('runs.list items carry ticketRunCount across all statuses, whatever the filter', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    await insertRun({ ticketRef: 'T', status: 'succeeded' }, pid);
    await insertRun({ ticketRef: 'T', status: 'queued' }, pid);
    await insertRun({ ticketRef: 'T', status: 'queued' }, pid);
    await insertRun({ ticketRef: 'U', status: 'queued' }, pid);
    const res = expectContract('runs.list', await listRuns('?filter=queued', pid)) as RunListResponse;
    const byTicket = new Map(res.items.map((r) => [r.ticket?.ref, r.ticketRunCount]));
    expect(res.items.filter((r) => r.ticket?.ref === 'T').map((r) => r.ticketRunCount)).toEqual([3, 3]);
    expect(byTicket.get('U')).toBe(1);
  });
});

describe('run reads', () => {
  it('get, byNumber and DTO mapping', async () => {
    const run = await insertRun({ args: 'extra text', costUsd: '1.2500', ticketRef: '#7', ticketTitle: 'Title' });
    const dto = expectContract('runs.get', await get(`/api/runs/${run.id}`)) as RunDto;
    expect(dto).toMatchObject({
      id: run.id,
      projectId,
      args: 'extra text',
      costUsd: 1.25,
      ticket: { ref: '#7', title: 'Title' },
    });
    expect('number' in (dto.ticket ?? {})).toBe(false);
    expect(dto.failureStage).toBeNull();
    expect(dto.setupScriptVersion).toBeNull();
    const byNum = expectContract('runs.byNumber', await get(`/api/projects/${projectId}/runs/${run.number}`)) as RunDto;
    expect(byNum.id).toBe(run.id);
    expect((await get(`/api/projects/${projectId}/runs/999999`)).statusCode).toBe(404);
  });

  it('a run DTO names the ticket provider by side and carries the change request as ref, url and provider', async () => {
    // A project whose board and repository are different plugins, so the side picks the provider.
    const providers = { board: 'fake-board', code: 'fake-code' };
    const projectId = (
      await seedProjectWithConnections(t.db, {
        orgId,
        code: { provider: providers.code, path: 'dev/a' },
        board: { provider: providers.board, path: 'dev/a' },
      })
    ).projectId;
    const none = await insertRun({ ticketSide: 'board' }, projectId);
    expect(expectContract('runs.get', await get(`/api/runs/${none.id}`))).toMatchObject({
      ticketSide: 'board',
      ticketProvider: providers.board,
      changeRequest: null,
    });
    const onCode = await insertRun(
      {
        ticketSide: 'code',
        changeRequestRef: '!7',
        changeRequestUrl: 'https://git.example.com/a/b/-/merge_requests/7',
      },
      projectId,
    );
    expect(expectContract('runs.get', await get(`/api/runs/${onCode.id}`))).toMatchObject({
      ticketSide: 'code',
      ticketProvider: providers.code,
      changeRequest: { ref: '!7', url: 'https://git.example.com/a/b/-/merge_requests/7', provider: providers.code },
    });
    const list = expectContract('runs.list', await listRuns('', projectId)) as RunListResponse;
    expect(list.items.find((i) => i.id === onCode.id)?.changeRequest?.ref).toBe('!7');
  });

  it('a run read has no delivered-secrets field, even when the run recorded some', async () => {
    const run = await insertRun({ deliveredSecrets: [{ name: 'TOKEN', mode: 'exposed' }] });
    const res = await get(`/api/runs/${run.id}`);
    const dto = expectContract('runs.get', res) as RunDto;
    expect(Object.keys(dto).filter((k) => /deliver|secret/i.test(k))).toEqual([]);
    expect(res.body).not.toContain('TOKEN');
    const listed = (await listRuns('')).body;
    expect(listed).not.toMatch(/delivered/i);
  });

  it('the old run columns of a change request are not read (#714)', async () => {
    const old = await insertRun();
    await withOrg(t.db, orgId, (tx) =>
      tx
        .update(runs)
        .set({ changeRequestRef: '#9', changeRequestUrl: 'https://git.example.com/a/b/pull/9' })
        .where(eq(runs.id, old.id)),
    );
    expect(expectContract('runs.get', await get(`/api/runs/${old.id}`))).toMatchObject({
      changeRequest: null,
      changeRequests: [],
    });
  });

  it('a run that created two change requests lists both, the first one as changeRequest (#714)', async () => {
    const run = await insertRun();
    const add = (n: number, createdAt: string) =>
      withOrg(t.db, orgId, (tx) =>
        tx.insert(runChangeRequests).values({
          orgId,
          projectId,
          runId: run.id,
          url: `https://git.example.com/two/pull/${n}`,
          ref: `#${n}`,
          source: 'broker',
          createdAt: new Date(createdAt),
        }),
      );
    await add(12, '2026-01-02T00:00:00Z');
    await add(11, '2026-01-01T00:00:00Z');
    const dto = expectContract('runs.get', await get(`/api/runs/${run.id}`)) as RunDto;
    expect(dto.changeRequests.map((c) => c.ref)).toEqual(['#11', '#12']);
    expect(dto.changeRequest).toEqual(dto.changeRequests[0]);
  });

  it('a run DTO carries ruleKind, prompt and finalPrompt', async () => {
    const p = await insertRun({ skillName: null, prompt: 'p', finalPrompt: 'p\nTicket: x' });
    expect(expectContract('runs.get', await get(`/api/runs/${p.id}`))).toMatchObject({
      ruleKind: 'prompt',
      prompt: 'p',
      finalPrompt: 'p\nTicket: x',
    });
    const s = await insertRun();
    expect(expectContract('runs.get', await get(`/api/runs/${s.id}`))).toMatchObject({
      ruleKind: 'skill',
      prompt: null,
      finalPrompt: null,
    });
  });

  it('a run DTO carries the pod time: when the live pod started, all pods added up, and the last pod (#641)', async () => {
    const startedAt = new Date('2026-11-12T10:00:00.000Z');
    const live = await insertRun({ podStartedAt: startedAt, podSeconds: 900, lastPodSeconds: 600 });
    expect(expectContract('runs.get', await get(`/api/runs/${live.id}`))).toMatchObject({
      podStartedAt: startedAt.toISOString(),
      podSeconds: 900,
      lastPodSeconds: 600,
    });
    const none = await insertRun();
    expect(expectContract('runs.get', await get(`/api/runs/${none.id}`))).toMatchObject({
      podStartedAt: null,
      podSeconds: 0,
      lastPodSeconds: 0,
    });
  });

  it('a run DTO carries the idle deadline and the Keep session presses left', async () => {
    const idleEndsAt = new Date('2026-12-26T10:05:00.000Z');
    const waiting = await insertRun({ status: 'idle', idleEndsAt, sessionExtensionsUsed: 1 });
    expect(expectContract('runs.get', await get(`/api/runs/${waiting.id}`))).toMatchObject({
      idleEndsAt: idleEndsAt.toISOString(),
      sessionExtensionsLeft: 1,
    });
    const fresh = await insertRun();
    expect(expectContract('runs.get', await get(`/api/runs/${fresh.id}`))).toMatchObject({
      idleEndsAt: null,
      sessionExtensionsLeft: 2,
    });
  });

  it('a status frame carries the idle deadline and the Keep session presses left', async () => {
    const idleEndsAt = new Date('2026-12-26T10:05:00.000Z');
    // A settled run, so the stream sends its frames and ends.
    const run = await insertRun({ status: 'failed', idleEndsAt, sessionExtensionsUsed: 2 });
    const res = await get(`/api/runs/${run.id}/events`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(`"idleEndsAt":"${idleEndsAt.toISOString()}"`);
    expect(res.body).toContain('"sessionExtensionsLeft":0');
  });

  it('a run DTO carries the effort frozen on the run, null when none', async () => {
    const e = await insertRun({ effort: 'high' });
    expect(expectContract('runs.get', await get(`/api/runs/${e.id}`))).toMatchObject({ effort: 'high' });
    const n = await insertRun();
    expect(expectContract('runs.get', await get(`/api/runs/${n.id}`))).toMatchObject({ effort: null });
  });

  it('BR-45: a run takes its time limit, idle end and paused keep from the project, not from the agent', async () => {
    await withOrg(t.db, orgId, (tx) =>
      tx
        .update(agents)
        .set({ timeoutSeconds: 120, idleEndSeconds: 400, pausedKeepSeconds: 4000 })
        .where(eq(agents.projectId, projectId)),
    );
    const patch = (payload: Record<string, number>) =>
      t.app.inject({ method: 'PATCH', url: `/api/projects/${projectId}`, headers: { cookie: alice }, payload });
    const agentId = (
      await withOrg(t.db, orgId, (tx) =>
        tx.select({ id: agents.id }).from(agents).where(eq(agents.projectId, projectId)).limit(1),
      )
    )[0]?.id;
    const r = await insertRun({ agentId });
    const orphan = await insertRun({ agentId: null });
    const expectLimits = async (limits: Record<string, number>) => {
      for (const id of [r.id, orphan.id]) {
        expect(expectContract('runs.get', await get(`/api/runs/${id}`))).toMatchObject(limits);
      }
      const list = expectContract('runs.list', await listRuns('')) as RunListResponse;
      expect(list.items.find((i) => i.id === r.id)).toMatchObject(limits);
    };
    const custom = { timeoutSeconds: 3600, idleEndSeconds: 450, pausedKeepSeconds: 7200 };
    expect((await patch(custom)).statusCode).toBe(200);
    await expectLimits(custom);
    const defaults = { timeoutSeconds: 86400, idleEndSeconds: 300, pausedKeepSeconds: 604800 };
    expect((await patch(defaults)).statusCode).toBe(200);
    await expectLimits(defaults);
  });

  it('a live run keeps the idle time it started with when the project setting changes', async () => {
    const r = await insertRun({ idleEndSeconds: 600 });
    expect(expectContract('runs.get', await get(`/api/runs/${r.id}`))).toMatchObject({ idleEndSeconds: 600 });
    const list = expectContract('runs.list', await listRuns('')) as RunListResponse;
    expect(list.items.find((i) => i.id === r.id)).toMatchObject({ idleEndSeconds: 600 });
  });

  it('#718: a paused run keeps its 1 minute time limit after the project moves to 2 hours', async () => {
    const r = await insertRun({ status: 'paused', pauseReason: 'time_limit', timeoutSeconds: 60 });
    const patch = (timeoutSeconds: number) =>
      t.app.inject({
        method: 'PATCH',
        url: `/api/projects/${projectId}`,
        headers: { cookie: alice },
        payload: { timeoutSeconds },
      });
    expect((await patch(7200)).statusCode).toBe(200);
    expect(expectContract('runs.get', await get(`/api/runs/${r.id}`))).toMatchObject({ timeoutSeconds: 60 });
    const list = expectContract('runs.list', await listRuns('')) as RunListResponse;
    expect(list.items.find((i) => i.id === r.id)).toMatchObject({ timeoutSeconds: 60 });
    expect((await patch(86400)).statusCode).toBe(200);
  });

  it('#718: a run with no stored time limit (from before the column, or not started) shows the project one', async () => {
    const r = await insertRun({ status: 'paused', timeoutSeconds: null });
    const patched = await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}`,
      headers: { cookie: alice },
      payload: { timeoutSeconds: 7200 },
    });
    expect(patched.statusCode).toBe(200);
    expect(expectContract('runs.get', await get(`/api/runs/${r.id}`))).toMatchObject({ timeoutSeconds: 7200 });
    const restored = await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}`,
      headers: { cookie: alice },
      payload: { timeoutSeconds: 86400 },
    });
    expect(restored.statusCode).toBe(200);
  });

  it('BR-31: agent.name is the live name after a rename and the queue-time name once the agent row is gone', async () => {
    const agentId = (
      await withOrg(t.db, orgId, async (tx) => {
        const [row] = await tx
          .insert(agents)
          .values({ orgId, projectId, name: 'Temp', provider: 'claude', model: 'sonnet', isDefault: false })
          .returning({ id: agents.id });
        return row;
      })
    )?.id;
    if (!agentId) throw new Error('no agent');
    const r = await insertRun({ agentId, agentName: 'Queued name' });
    await withOrg(t.db, orgId, (tx) => tx.update(agents).set({ name: 'Renamed' }).where(eq(agents.id, agentId)));
    expect(expectContract('runs.get', await get(`/api/runs/${r.id}`))).toMatchObject({ agent: { name: 'Renamed' } });
    await withOrg(t.db, orgId, (tx) => tx.delete(agents).where(eq(agents.id, agentId)));
    expect(expectContract('runs.get', await get(`/api/runs/${r.id}`))).toMatchObject({
      agent: { name: 'Queued name' },
    });
    const list = expectContract('runs.list', await listRuns('')) as RunListResponse;
    expect(list.items.find((i) => i.id === r.id)?.agent.name).toBe('Queued name');
  });

  it('BR-54: (deleted agent) shows only for a legacy run with neither an agent row nor a recorded name', async () => {
    const legacy = await insertRun({ agentId: null, agentName: null });
    expect(expectContract('runs.get', await get(`/api/runs/${legacy.id}`))).toMatchObject({
      agent: { name: '(deleted agent)' },
    });
  });

  it('U30: agent.id is the run agent while its row exists and null once it is gone; another org never sees the run', async () => {
    const agentId = (
      await withOrg(t.db, orgId, async (tx) => {
        const [row] = await tx
          .insert(agents)
          .values({ orgId, projectId, name: 'IdTemp', provider: 'claude', model: 'sonnet', isDefault: false })
          .returning({ id: agents.id });
        return row;
      })
    )?.id;
    if (!agentId) throw new Error('no agent');
    const r = await insertRun({ agentId, agentName: 'IdTemp' });
    expect(expectContract('runs.get', await get(`/api/runs/${r.id}`))).toMatchObject({ agent: { id: agentId } });
    const list = expectContract('runs.list', await listRuns('')) as RunListResponse;
    expect(list.items.find((i) => i.id === r.id)?.agent.id).toBe(agentId);
    expect((await get(`/api/runs/${r.id}`, bob)).statusCode).toBe(404);
    await withOrg(t.db, orgId, (tx) => tx.delete(agents).where(eq(agents.id, agentId)));
    expect(expectContract('runs.get', await get(`/api/runs/${r.id}`))).toMatchObject({ agent: { id: null } });
  });

  it('U30: failureCode is the stored code and null for a run without one', async () => {
    const coded = await insertRun({ status: 'failed', failureCode: 'no_credential' });
    const plain = await insertRun({ status: 'failed', failureReason: 'agent exited with code 1' });
    expect(expectContract('runs.get', await get(`/api/runs/${coded.id}`))).toMatchObject({
      failureCode: 'no_credential',
    });
    expect(expectContract('runs.get', await get(`/api/runs/${plain.id}`))).toMatchObject({ failureCode: null });
    const list = expectContract('runs.list', await listRuns('')) as RunListResponse;
    expect(list.items.find((i) => i.id === coded.id)?.failureCode).toBe('no_credential');
  });

  describe('U30: project scope', () => {
    let p2: string;
    let p1Admin: string;
    let p2Agent: string;

    beforeAll(async () => {
      p2 = (await makeProject(t, alice, await installFake(t, alice))).projectId;
      p1Admin = await inviteAndLogin(t, orgId, 'runs-u30-p1', 'admin', { type: 'project', projectIds: [projectId] });
      const row = await withOrg(t.db, orgId, async (tx) => {
        const [a] = await tx
          .insert(agents)
          .values({ orgId, projectId: p2, name: 'P2 agent', provider: 'claude', model: 'sonnet', isDefault: false })
          .returning({ id: agents.id });
        return a;
      });
      if (!row) throw new Error('no agent');
      p2Agent = row.id;
    });

    it('an admin on P1 gets 404 for a P2 run and never sees it in the P1 list', async () => {
      const p1Run = await insertRun({ failureCode: 'no_credential', status: 'failed' });
      const p2Run = await insertRun({ failureCode: 'no_credential', status: 'failed' }, p2);
      expect(expectContract('runs.get', await get(`/api/runs/${p1Run.id}`, p1Admin))).toMatchObject({
        failureCode: 'no_credential',
      });
      expect((await get(`/api/runs/${p2Run.id}`, p1Admin)).statusCode).toBe(404);
      expect((await get(`/api/projects/${p2}/runs/${p2Run.number}`, p1Admin)).statusCode).toBe(404);
      expect((await listRuns('', p2, p1Admin)).statusCode).toBe(404);
      const list = expectContract('runs.list', await listRuns('', projectId, p1Admin)) as RunListResponse;
      expect(list.items.map((i) => i.id)).toContain(p1Run.id);
      expect(list.items.map((i) => i.id)).not.toContain(p2Run.id);
    });

    it("a run whose agent_id points at another project's agent gets agent.id null", async () => {
      const r = await insertRun({ agentId: p2Agent, agentName: 'Recorded' });
      const dto = expectContract('runs.get', await get(`/api/runs/${r.id}`)) as RunDto;
      expect(dto.agent.id).toBeNull();
      expect(dto.agent.name).toBe('Recorded');
      const list = expectContract('runs.list', await listRuns('')) as RunListResponse;
      expect(list.items.find((i) => i.id === r.id)?.agent.id).toBeNull();
    });
  });

  it('agent.model is the run model when recorded', async () => {
    const agentId = (
      await withOrg(t.db, orgId, (tx) =>
        tx.select({ id: agents.id }).from(agents).where(eq(agents.projectId, projectId)).limit(1),
      )
    )[0]?.id;
    if (!agentId) throw new Error('no agent');
    await withOrg(t.db, orgId, (tx) => tx.update(agents).set({ model: 'sonnet' }).where(eq(agents.id, agentId)));
    const r = await insertRun({ agentId, model: 'haiku' });
    expect(expectContract('runs.get', await get(`/api/runs/${r.id}`))).toMatchObject({ agent: { model: 'haiku' } });
  });

  it('a run without a model shows the agent current default, and "unknown" when the agent is gone', async () => {
    const agentId = (
      await withOrg(t.db, orgId, (tx) =>
        tx.select({ id: agents.id }).from(agents).where(eq(agents.projectId, projectId)).limit(1),
      )
    )[0]?.id;
    if (!agentId) throw new Error('no agent');
    await withOrg(t.db, orgId, (tx) => tx.update(agents).set({ model: 'opus' }).where(eq(agents.id, agentId)));
    const r = await insertRun({ agentId, model: null });
    expect(expectContract('runs.get', await get(`/api/runs/${r.id}`))).toMatchObject({ agent: { model: 'opus' } });
    const orphan = await insertRun({ agentId: null, model: null });
    expect(expectContract('runs.get', await get(`/api/runs/${orphan.id}`))).toMatchObject({
      agent: { model: 'unknown' },
    });
  });

  it('list items omit the prompt texts that run detail carries', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const p = await insertRun({ skillName: null, prompt: 'p', finalPrompt: 'p\nTicket: x' }, pid);
    await insertRun({}, pid);
    const res = await listRuns('', pid);
    expectContract('runs.list', res);
    const raw = (res.json() as { items: Record<string, unknown>[] }).items;
    expect(raw).toHaveLength(2);
    for (const item of raw) {
      expect(item).not.toHaveProperty('prompt');
      expect(item).not.toHaveProperty('finalPrompt');
    }
    expect(raw.map((r) => r.ruleKind).sort()).toEqual(['prompt', 'skill']);
    expect(await get(`/api/runs/${p.id}`).then((r) => r.json())).toMatchObject({
      prompt: 'p',
      finalPrompt: 'p\nTicket: x',
    });
  });

  it('a run DTO and a list item carry activity null for a run that reported nothing', async () => {
    const run = await insertRun();
    expect((expectContract('runs.get', await get(`/api/runs/${run.id}`)) as RunDto).activity).toBeNull();
    const list = expectContract('runs.list', await listRuns('')) as RunListResponse;
    expect(list.items.find((i) => i.id === run.id)?.activity).toBeNull();
  });

  it("other org's resources are 404", async () => {
    const run = await insertRun();
    expect((await get(`/api/runs/${run.id}/activity`, bob)).statusCode).toBe(404);
    expect((await get(`/api/projects/${projectId}/runs/${run.number}`, bob)).statusCode).toBe(404);
    expect((await get(`/api/runs/${run.id}`, bob)).statusCode).toBe(404);
    expect((await get(`/api/runs/${run.id}/log`, bob)).statusCode).toBe(404);
    expect((await get(`/api/projects/${projectId}/ignored`, bob)).statusCode).toBe(404);
    expect((await post(`/api/runs/${run.id}/cancel`, bob)).statusCode).toBe(404);
    expect((await get(`/api/runs/${randomUUID()}`)).statusCode).toBe(404);
    // A caller who holds run:read gets 404 for a malformed id: the guard resolves the target before the param pipe runs.
    expect((await get('/api/runs/not-a-uuid')).statusCode).toBe(404);
    expect((await get(`/api/runs/${run.id}`, '')).statusCode).toBe(401);
  });

  it('log returns stored events ascending by seq and is capped to the newest 5000', async () => {
    const run = await insertRun();
    await withOrg(t.db, orgId, async (tx) => {
      await tx.insert(runEvents).values([
        { orgId, runId: run.id, seq: 3, type: 'scrollback', payload: { text: 'c' } },
        { orgId, runId: run.id, seq: 1, type: 'lifecycle', payload: { phase: 'start' } },
        { orgId, runId: run.id, seq: 2, type: 'status', payload: { status: 'running' } },
      ]);
    });
    const log = expectContract('runs.log', await get(`/api/runs/${run.id}/log`)) as RunLogResponse;
    expect(log.items.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(log.items[0]).toMatchObject({ type: 'lifecycle', payload: { phase: 'start' } });

    const big = await insertRun();
    await withOrg(t.db, orgId, (tx) =>
      tx.execute(sql`insert into run_events (org_id, run_id, seq, type, payload)
        select ${orgId}::uuid, ${big.id}::uuid, g, 'scrollback', '{}'::jsonb from generate_series(1, 5003) g`),
    );
    const capped = expectContract('runs.log', await get(`/api/runs/${big.id}/log`)) as RunLogResponse;
    expect(capped.items).toHaveLength(5000);
    expect(capped.items[0]?.seq).toBe(4);
    expect(capped.items[4999]?.seq).toBe(5003);
  });
});

describe('ticketless runs and the trigger snapshot', () => {
  it('a ticketless run lists and shows with ticket null, no command and its spawner name', async () => {
    const run = await insertRun({
      ticketRef: null,
      ticketKind: null,
      ticketSide: 'code',
      triggerSource: 'schedule',
      command: null,
      triggerType: 'schedule',
      triggerConfig: { cron: '0 9 * * 1', timeZone: 'Asia/Saigon', scheduledFor: '2026-12-21T02:00:00Z' },
      ruleName: 'Nightly',
    });
    const shown = expectContract('runs.get', await get(`/api/runs/${run.id}`)) as RunDto;
    expect(shown).toMatchObject({ ticket: null, command: null, ruleName: 'Nightly', triggerSource: 'schedule' });
    const listed = expectContract('runs.list', await listRuns('', projectId)) as RunListResponse;
    expect(listed.items.find((i) => i.id === run.id)).toMatchObject({
      ticket: null,
      command: null,
      ruleName: 'Nightly',
      ticketRunCount: 1,
      linkedTickets: [],
    });
  });

  it('command comes from trigger_config, not the old column, and is null when the snapshot is missing', async () => {
    const run = await insertRun({ command: 'old-column', triggerConfig: { command: 'from-config', args: 'x' } });
    expect(expectContract('runs.get', await get(`/api/runs/${run.id}`))).toMatchObject({ command: 'from-config' });
    const bare = await insertRun({ command: 'old-column', triggerConfig: null });
    expect(expectContract('runs.get', await get(`/api/runs/${bare.id}`))).toMatchObject({ command: null });
  });

  it('command is null, and the run still shows, when the trigger_config snapshot is unreadable', async () => {
    // The check constraint is NOT VALID, so a row written before it can still hold a snapshot new code cannot read.
    const owner = new pg.Pool({ connectionString: t.pg.ownerUrl, max: 1 });
    try {
      const def = (
        await owner.query<{ def: string }>(
          `select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'runs_trigger_config_check'`,
        )
      ).rows[0]?.def;
      if (!def) throw new Error('runs_trigger_config_check not found');
      await owner.query('alter table runs drop constraint runs_trigger_config_check');
      try {
        const run = await insertRun({ command: 'old-column' });
        // Raw SQL: the typed insert refuses the extra key, which is the unreadable snapshot this case needs.
        const unreadable = JSON.stringify({ command: 'fix', extra: true });
        await withOrg(t.db, orgId, (tx) =>
          tx.execute(sql`update runs set trigger_config = ${unreadable}::jsonb where id = ${run.id}`),
        );
        expect(expectContract('runs.get', await get(`/api/runs/${run.id}`))).toMatchObject({ command: null });
        const listed = expectContract('runs.list', await listRuns('', projectId)) as RunListResponse;
        expect(listed.items.find((i) => i.id === run.id)).toMatchObject({ command: null });
        await owner.query('delete from runs where id = $1', [run.id]);
      } finally {
        await owner.query(
          `alter table runs add constraint runs_trigger_config_check ${def.replace(/\s+NOT VALID$/i, '')} not valid`,
        );
      }
    } finally {
      await owner.end();
    }
  });

  it('a run of a command spawner reads its frozen spawner name', async () => {
    const run = await insertRun({ ruleName: 'Docs wiki' });
    expect(expectContract('runs.get', await get(`/api/runs/${run.id}`))).toMatchObject({ ruleName: 'Docs wiki' });
  });
});

describe('resume, paused and kept sessions', () => {
  const later = () => new Date(Date.now() + 3_600_000);
  const earlier = () => new Date(Date.now() - 3_600_000);

  async function agentWithCredential(set: boolean): Promise<string> {
    const [row] = await withOrg(t.db, orgId, (tx) =>
      tx.select({ id: agents.id }).from(agents).where(eq(agents.projectId, projectId)).limit(1),
    );
    if (!row) throw new Error('no agent');
    await withOrg(t.db, orgId, (tx) =>
      tx
        .update(agents)
        .set(
          set
            ? { credentialSecretName: 'org-x-agent-y', credentialType: 'api_key' }
            : { credentialSecretName: null, credentialType: null },
        )
        .where(eq(agents.id, row.id)),
    );
    return row.id;
  }

  it('resume on a paused run is 204 and sends the resumeRun update', async () => {
    const agentId = await agentWithCredential(true);
    const run = await insertRun({ status: 'paused', workflowId: 'run-x', agentId, sessionExpiresAt: later() });
    t.temporal.reset();
    const res = await post(`/api/runs/${run.id}/resume`);
    expect(res.statusCode).toBe(204);
    expectContract('runs.resume', res);
    expect(t.temporal.callsOfKind('update')).toMatchObject([{ workflowId: `run-${run.id}`, args: [UPDATE.resumeRun] }]);
  });

  it('resume on a succeeded run with a kept session is 204', async () => {
    const agentId = await agentWithCredential(true);
    const run = await insertRun({ status: 'succeeded', workflowId: 'run-x', agentId, sessionExpiresAt: later() });
    t.temporal.reset();
    expect((await post(`/api/runs/${run.id}/resume`)).statusCode).toBe(204);
    expect(t.temporal.callsOfKind('update')).toHaveLength(1);
  });

  describe('a reopened session of a succeeded run (ADR 0108)', () => {
    const reopened = (over: Partial<typeof runs.$inferInsert> = {}) =>
      insertRun({ status: 'done', workflowId: 'run-x', reopenedAt: new Date(), ...over });

    it.each(['cancel', 'stop', 'finish', 'resume'] as const)('%s is 409 and sends nothing', async (control) => {
      const agentId = await agentWithCredential(true);
      const run = await reopened({ agentId, sessionEndingAt: new Date(), sessionExpiresAt: later() });
      t.temporal.reset();
      expect((await post(`/api/runs/${run.id}/${control}`)).statusCode).toBe(409);
      expect(t.temporal.calls).toHaveLength(0);
      expect(((await get(`/api/runs/${run.id}`)).json() as RunDto).status).toBe('done');
    });

    it('close-session sends the close update and is 202', async () => {
      const run = await reopened();
      t.temporal.reset();
      const res = await post(`/api/runs/${run.id}/close-session`);
      expect(res.statusCode).toBe(202);
      expectContract('runs.closeSession', res);
      expect(t.temporal.callsOfKind('update')).toMatchObject([
        { workflowId: `run-${run.id}`, args: [UPDATE.finishRun] },
      ]);
    });

    it('close-session on a run that is not reopened is 409 and sends nothing', async () => {
      const run = await insertRun({ status: 'running', workflowId: 'run-x' });
      t.temporal.reset();
      expect((await post(`/api/runs/${run.id}/close-session`)).statusCode).toBe(409);
      expect(t.temporal.calls).toHaveLength(0);
    });

    it('the run dto says the session is reopened', async () => {
      const run = await reopened();
      const dto = expectContract('runs.get', await get(`/api/runs/${run.id}`)) as RunDto;
      expect(dto.reopenedAt).not.toBeNull();
    });
  });

  it.each([
    ['an idle run whose session is ending', { status: 'idle' }],
    ['a running run whose session is ending', { status: 'running' }],
  ])('resume on %s is 204 and sends the resumeRun update (the workflow queues it)', async (_name, over) => {
    const agentId = await agentWithCredential(true);
    const run = await insertRun({ ...over, workflowId: 'run-x', agentId, sessionEndingAt: new Date() });
    t.temporal.reset();
    const res = await post(`/api/runs/${run.id}/resume`);
    expect(res.statusCode).toBe(204);
    expect(t.temporal.callsOfKind('update')).toMatchObject([{ workflowId: `run-${run.id}`, args: [UPDATE.resumeRun] }]);
  });

  it('agent.provider is the run agent provider on runs.get and runs.list, null once the agent row is gone', async () => {
    const mk = async (name: string, provider: 'claude' | 'opencode') => {
      const id = (
        await withOrg(t.db, orgId, async (tx) => {
          const [row] = await tx
            .insert(agents)
            .values({ orgId, projectId, name, provider, model: '', isDefault: false })
            .returning({ id: agents.id });
          return row;
        })
      )?.id;
      if (!id) throw new Error('no agent');
      return id;
    };
    const ocId = await mk('ProvOpenCode', 'opencode');
    const clId = await mk('ProvClaude', 'claude');
    const oc = await insertRun({ agentId: ocId, agentName: 'ProvOpenCode' });
    const cl = await insertRun({ agentId: clId, agentName: 'ProvClaude' });
    const viaGet = async (id: string) =>
      (expectContract('runs.get', await get(`/api/runs/${id}`)) as RunDto).agent.provider;
    const viaList = async (id: string) =>
      (expectContract('runs.list', await listRuns('')) as RunListResponse).items.find((i) => i.id === id)?.agent
        .provider;
    expect([await viaGet(oc.id), await viaList(oc.id)]).toEqual(['opencode', 'opencode']);
    expect([await viaGet(cl.id), await viaList(cl.id)]).toEqual(['claude', 'claude']);
    await withOrg(t.db, orgId, (tx) => tx.delete(agents).where(eq(agents.id, ocId)));
    expect([await viaGet(oc.id), await viaList(oc.id)]).toEqual([null, null]);
  });

  it('resume on a run whose session is ending but has no agent credential is still a 409', async () => {
    const agentId = await agentWithCredential(false);
    const run = await insertRun({ status: 'idle', workflowId: 'run-x', agentId, sessionEndingAt: new Date() });
    t.temporal.reset();
    const res = await post(`/api/runs/${run.id}/resume`);
    expect(res.statusCode).toBe(409);
    expect(t.temporal.calls).toHaveLength(0);
  });

  it('BR-68: resume with no credential is accepted for an OpenCode agent and still 409 for a Claude Code agent', async () => {
    const claudeId = await agentWithCredential(false);
    const opencodeId = (
      await withOrg(t.db, orgId, async (tx) => {
        const [row] = await tx
          .insert(agents)
          .values({ orgId, projectId, name: 'OpenCode', provider: 'opencode', model: '', isDefault: false })
          .returning({ id: agents.id });
        return row;
      })
    )?.id;
    if (!opencodeId) throw new Error('no agent');
    const oc = await insertRun({
      status: 'paused',
      workflowId: 'run-x',
      agentId: opencodeId,
      sessionExpiresAt: later(),
    });
    t.temporal.reset();
    expect((await post(`/api/runs/${oc.id}/resume`)).statusCode).toBe(204);
    expect(t.temporal.callsOfKind('update')).toHaveLength(1);
    const cl = await insertRun({ status: 'paused', workflowId: 'run-x', agentId: claudeId, sessionExpiresAt: later() });
    t.temporal.reset();
    expect((await post(`/api/runs/${cl.id}/resume`)).statusCode).toBe(409);
    expect(t.temporal.calls).toHaveLength(0);
  });

  it.each([
    ['an expired session', { status: 'succeeded', sessionExpiresAt: earlier() }],
    ['no session', { status: 'succeeded', sessionExpiresAt: null }],
    ['a running run (session not ending)', { status: 'running', sessionExpiresAt: null }],
    ['an idle run (session not ending)', { status: 'idle', sessionExpiresAt: null }],
    ['a failed run whose sessionEndingAt is set', { status: 'failed', sessionEndingAt: new Date() }],
  ])('resume on %s is a 409 and sends nothing', async (_name, over) => {
    const agentId = await agentWithCredential(true);
    const run = await insertRun({ ...over, workflowId: 'run-x', agentId });
    t.temporal.reset();
    const res = await post(`/api/runs/${run.id}/resume`);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { detail: string }).detail).toBe(
      'Only a paused run, or a finished run whose session is still kept, can be resumed',
    );
    expect(t.temporal.calls).toHaveLength(0);
  });

  it("resume on another org's run is 404 and without a session is 401", async () => {
    const agentId = await agentWithCredential(true);
    const run = await insertRun({ status: 'paused', workflowId: 'run-x', agentId, sessionExpiresAt: later() });
    t.temporal.reset();
    expect((await post(`/api/runs/${run.id}/resume`, bob)).statusCode).toBe(404);
    const anon = await t.app.inject({ method: 'POST', url: `/api/runs/${run.id}/resume` });
    expect(anon.statusCode).toBe(401);
    expect(t.temporal.calls).toHaveLength(0);
  });

  it('resume answered NotResumable by the workflow is a 409 with its message', async () => {
    const agentId = await agentWithCredential(true);
    const run = await insertRun({ status: 'paused', workflowId: 'run-x', agentId, sessionExpiresAt: later() });
    t.temporal.reset();
    const message = 'This run is already being resumed';
    t.temporal.updateFailure = () =>
      new WorkflowUpdateFailedError('Workflow Update failed', ApplicationFailure.nonRetryable(message, 'NotResumable'));
    const res = await post(`/api/runs/${run.id}/resume`);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { detail: string }).detail).toBe(message);
  });

  it('resume with the workflow gone, or completed mid-update, is a 409 Run is no longer active', async () => {
    const agentId = await agentWithCredential(true);
    const run = await insertRun({ status: 'paused', workflowId: 'run-x', agentId, sessionExpiresAt: later() });
    for (const failure of [
      new WorkflowNotFoundError('gone', 'x', undefined),
      new WorkflowUpdateFailedError(
        'Workflow Update failed',
        ApplicationFailure.nonRetryable('completed', 'AcceptedUpdateCompletedWorkflow'),
      ),
    ]) {
      t.temporal.reset();
      t.temporal.updateFailure = () => failure;
      const res = await post(`/api/runs/${run.id}/resume`);
      expect(res.statusCode).toBe(409);
      expect((res.json() as { detail: string }).detail).toBe('Run is no longer active');
    }
  });

  it('resume failing for any other reason is not hidden as a 409', async () => {
    const agentId = await agentWithCredential(true);
    const run = await insertRun({ status: 'paused', workflowId: 'run-x', agentId, sessionExpiresAt: later() });
    t.temporal.reset();
    t.temporal.updateFailure = () => new Error('temporal is down');
    expect((await post(`/api/runs/${run.id}/resume`)).statusCode).toBe(500);
  });

  it('resume when the agent credential was removed is a 409 and sends nothing', async () => {
    const agentId = await agentWithCredential(false);
    const run = await insertRun({ status: 'paused', workflowId: 'run-x', agentId, sessionExpiresAt: later() });
    const noAgent = await insertRun({ status: 'paused', workflowId: 'run-x', sessionExpiresAt: later() });
    for (const id of [run.id, noAgent.id]) {
      t.temporal.reset();
      const res = await post(`/api/runs/${id}/resume`);
      expect(res.statusCode).toBe(409);
      expect((res.json() as { detail: string }).detail).toBe(
        'This project has no agent credential, so the run cannot be resumed',
      );
      expect(t.temporal.calls).toHaveLength(0);
    }
    await agentWithCredential(true);
  });

  it('finish on a paused run is 202 via the finish update', async () => {
    const run = await insertRun({ status: 'paused', workflowId: 'run-x' });
    t.temporal.reset();
    expect((await post(`/api/runs/${run.id}/finish`)).statusCode).toBe(202);
    expect(t.temporal.callsOfKind('update')).toMatchObject([{ workflowId: `run-${run.id}`, args: [UPDATE.finishRun] }]);
  });

  it('cancel on a succeeded run with a kept session stays a 409', async () => {
    const run = await insertRun({ status: 'succeeded', sessionExpiresAt: later() });
    t.temporal.reset();
    const res = await post(`/api/runs/${run.id}/cancel`);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { detail: string }).detail).toBe('Run already succeeded');
  });

  it('list needs_you returns idle and paused runs; ended returns an expired run', async () => {
    const { projectId: pid } = await makeProject(t, alice, await installFake(t, alice));
    const idle = await insertRun({ status: 'idle' }, pid);
    const paused = await insertRun({ status: 'paused' }, pid);
    const expired = await insertRun({ status: 'expired' }, pid);
    await insertRun({ status: 'running' }, pid);
    const needs = (await listRuns('?filter=needs_you', pid)).json() as RunListResponse;
    expect(needs.items.map((r) => r.id).sort()).toEqual([idle.id, paused.id].sort());
    const ended = (await listRuns('?filter=ended', pid)).json() as RunListResponse;
    expect(ended.items.map((r) => r.id)).toEqual([expired.id]);
  });
});

describe('cancel and finish', () => {
  it('finish on a running run is a 409 problem and sends nothing', async () => {
    const run = await insertRun({ status: 'running', workflowId: 'x' });
    t.temporal.reset();
    const res = await post(`/api/runs/${run.id}/finish`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ status: 409 });
    expect(t.temporal.calls).toHaveLength(0);
  });

  it('finish on an idle run is 202 and runs the finish update; status is untouched', async () => {
    const run = await insertRun({ status: 'idle', workflowId: `run-x` });
    t.temporal.reset();
    const res = await post(`/api/runs/${run.id}/finish`);
    expect(res.statusCode).toBe(202);
    expectContract('runs.finish', res);
    expect(t.temporal.callsOfKind('update')).toMatchObject([{ workflowId: `run-${run.id}`, args: [UPDATE.finishRun] }]);
    expect(t.temporal.callsOfKind('signal')).toHaveLength(0);
    expect(((await get(`/api/runs/${run.id}`)).json() as RunDto).status).toBe('idle');
  });

  it('finish in done → 202 (accepted) via the finish update', async () => {
    const run = await insertRun({ status: 'done', workflowId: `run-x` });
    t.temporal.reset();
    const res = await post(`/api/runs/${run.id}/finish`);
    expect(res.statusCode).toBe(202);
    expect(t.temporal.callsOfKind('update')).toMatchObject([{ workflowId: `run-${run.id}`, args: [UPDATE.finishRun] }]);
  });

  it('finish rejected by the workflow → 409 with its message', async () => {
    const run = await insertRun({ status: 'idle', workflowId: `run-x` });
    t.temporal.reset();
    const message = 'Only a run that needs you or is done can be finished (phase is running)';
    t.temporal.updateFailure = () =>
      new WorkflowUpdateFailedError(
        'Workflow Update failed',
        ApplicationFailure.nonRetryable(message, 'NotFinishable'),
      );
    const res = await post(`/api/runs/${run.id}/finish`);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { detail: string }).detail).toBe(message);
  });

  it('finish when the workflow has just completed → 409 Run is no longer active', async () => {
    const run = await insertRun({ status: 'idle', workflowId: `run-x` });
    t.temporal.reset();
    t.temporal.updateFailure = (id) => new WorkflowNotFoundError('gone', id ?? '', undefined);
    const res = await post(`/api/runs/${run.id}/finish`);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { detail: string }).detail).toBe('Run is no longer active');
  });

  it('finish accepted, then the workflow completes before answering → 409 Run is no longer active', async () => {
    const run = await insertRun({ status: 'idle', workflowId: `run-x` });
    t.temporal.reset();
    t.temporal.updateFailure = () =>
      new WorkflowUpdateFailedError(
        'Workflow Update failed',
        ApplicationFailure.nonRetryable('completed', 'AcceptedUpdateCompletedWorkflow'),
      );
    const res = await post(`/api/runs/${run.id}/finish`);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { detail: string }).detail).toBe('Run is no longer active');
  });

  it('finish failing for any other reason is not hidden as a 409', async () => {
    const run = await insertRun({ status: 'idle', workflowId: `run-x` });
    for (const failure of [
      new WorkflowUpdateFailedError('Workflow Update failed', ApplicationFailure.nonRetryable('boom', 'SomethingElse')),
      new Error('temporal is down'),
    ]) {
      t.temporal.reset();
      t.temporal.updateFailure = () => failure;
      const res = await post(`/api/runs/${run.id}/finish`);
      expect(res.statusCode).toBe(500);
    }
  });

  it('cancel on a final run is 409', async () => {
    const run = await insertRun({ status: 'succeeded' });
    t.temporal.reset();
    expect((await post(`/api/runs/${run.id}/cancel`)).statusCode).toBe(409);
    expect(t.temporal.calls).toHaveLength(0);
  });

  it('cancel on a started run signals cancel to run-<id>', async () => {
    const run = await insertRun({ status: 'running', workflowId: 'w' });
    t.temporal.reset();
    const res = await post(`/api/runs/${run.id}/cancel`);
    expect(res.statusCode).toBe(202);
    expectContract('runs.cancel', res);
    expect(t.temporal.callsOfKind('signal')).toMatchObject([{ workflowId: `run-${run.id}`, args: ['cancel'] }]);
    expect(((await get(`/api/runs/${run.id}`)).json() as RunDto).status).toBe('running');
  });

  it('cancel on a queued run whose workflow is not started yet uses signalWithStart(cancel)', async () => {
    const run = await insertRun({ status: 'queued' });
    t.temporal.reset();
    const res = await post(`/api/runs/${run.id}/cancel`);
    expect(res.statusCode).toBe(202);
    const [call] = t.temporal.callsOfKind('signalWithStart');
    expect(call?.workflowId).toBe(`run-${run.id}`);
    expect(call?.args[0]).toBe('RunWorkflow');
    expect(call?.args[1]).toMatchObject({
      signal: 'cancel',
      args: [{ orgId, runId: run.id }],
      taskQueue: 'agentdesk',
    });
    expect(t.temporal.callsOfKind('signal')).toHaveLength(0);
  });

  it('cancel on a queued run with a started workflow is a plain signal', async () => {
    const run = await insertRun({ status: 'queued', workflowId: 'w' });
    t.temporal.reset();
    expect((await post(`/api/runs/${run.id}/cancel`)).statusCode).toBe(202);
    expect(t.temporal.callsOfKind('signal')).toHaveLength(1);
    expect(t.temporal.callsOfKind('signalWithStart')).toHaveLength(0);
  });

  it('a workflow that has just completed is reported as 409, not 500', async () => {
    const run = await insertRun({ status: 'running', workflowId: 'w' });
    const original = t.temporal.client.workflow.getHandle;
    t.temporal.client.workflow.getHandle = ((id: string) => ({
      ...original(id),
      signal: async () => {
        throw new WorkflowNotFoundError('gone', id, undefined);
      },
    })) as typeof original;
    try {
      expect((await post(`/api/runs/${run.id}/cancel`)).statusCode).toBe(409);
    } finally {
      t.temporal.client.workflow.getHandle = original;
    }
  });
});

describe('stop session', () => {
  const updateCall = (id: string) => [{ workflowId: `run-${id}`, args: [UPDATE.stopSession] }];
  const failWith = (type: string, message: string) => () =>
    new WorkflowUpdateFailedError('Workflow Update failed', ApplicationFailure.nonRetryable(message, type));

  it.each(['running', 'idle', 'done'])('stop on a %s run is 202 via the stopSession update', async (status) => {
    const run = await insertRun({ status, workflowId: 'x' });
    t.temporal.reset();
    const res = await post(`/api/runs/${run.id}/stop`);
    expect(res.statusCode).toBe(202);
    expectContract('runs.stop', res);
    expect(t.temporal.callsOfKind('update')).toMatchObject(updateCall(run.id));
    expect(t.temporal.callsOfKind('signal')).toHaveLength(0);
    expect(((await get(`/api/runs/${run.id}`)).json() as RunDto).status).toBe(status);
  });

  it.each(['paused', 'queued', 'starting', 'succeeded', 'failed', 'cancelled'])(
    'stop on a %s run is a 409 "Only a live session can be stopped" and sends nothing',
    async (status) => {
      const run = await insertRun({ status, workflowId: 'x' });
      t.temporal.reset();
      const res = await post(`/api/runs/${run.id}/stop`);
      expect(res.statusCode).toBe(409);
      expect((res.json() as { detail: string }).detail).toBe('Only a live session can be stopped');
      expect(t.temporal.calls).toHaveLength(0);
    },
  );

  it('stop while sessionEndingAt is set is a 409 "The session is already ending" and sends nothing', async () => {
    const run = await insertRun({ status: 'idle', workflowId: 'x', sessionEndingAt: new Date() });
    t.temporal.reset();
    const res = await post(`/api/runs/${run.id}/stop`);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { detail: string }).detail).toBe('The session is already ending');
    expect(t.temporal.calls).toHaveLength(0);
  });

  it('stop answered NotStoppable is a 409 with its message', async () => {
    const run = await insertRun({ status: 'running', workflowId: 'x' });
    t.temporal.reset();
    t.temporal.updateFailure = failWith('NotStoppable', 'The agent has not started yet');
    const res = await post(`/api/runs/${run.id}/stop`);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { detail: string }).detail).toBe('The agent has not started yet');
  });

  it.each([
    ['the workflow is gone', (id?: string) => new WorkflowNotFoundError('gone', id ?? '', undefined)],
    ['it completed mid-update', () => failWith('AcceptedUpdateCompletedWorkflow', 'completed')()],
  ])('stop when %s is a 409 Run is no longer active', async (_name, failure) => {
    const run = await insertRun({ status: 'running', workflowId: 'x' });
    t.temporal.reset();
    t.temporal.updateFailure = failure;
    const res = await post(`/api/runs/${run.id}/stop`);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { detail: string }).detail).toBe('Run is no longer active');
  });

  it('stop failing for any other reason is not hidden as a 409', async () => {
    const run = await insertRun({ status: 'running', workflowId: 'x' });
    for (const failure of [failWith('SomethingElse', 'boom')(), new Error('temporal is down')]) {
      t.temporal.reset();
      t.temporal.updateFailure = () => failure;
      expect((await post(`/api/runs/${run.id}/stop`)).statusCode).toBe(500);
    }
  });

  it("stop on another org's run is 404 and without a session is 401", async () => {
    const run = await insertRun({ status: 'running', workflowId: 'x' });
    t.temporal.reset();
    expect((await post(`/api/runs/${run.id}/stop`, bob)).statusCode).toBe(404);
    expect((await post(`/api/runs/${run.id}/stop`, '')).statusCode).toBe(401);
    expect(t.temporal.calls).toHaveLength(0);
  });
});

describe('transcript', () => {
  async function addEntries(runId: string, count: number, org = orgId): Promise<void> {
    await withOrg(t.db, org, async (tx) => {
      await tx.insert(runTranscriptEntries).values(
        Array.from({ length: count }, (_v, i) => ({
          orgId: org,
          runId,
          seq: i + 1,
          sourceId: `${org}-m${i + 1}`,
          at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
          kind: i % 2 === 0 ? 'user' : 'tool',
          tool: i % 2 === 0 ? null : 'Bash',
          text: `entry ${i + 1}`,
        })),
      );
    });
  }
  const read = async (id: string, query = '', cookie = alice) =>
    expectContract('runs.transcript', await get(`/api/runs/${id}/transcript${query}`, cookie)) as RunTranscriptResponse;

  it('returns the newest page oldest first with nextBefore, then the older page', async () => {
    const run = await insertRun();
    await addEntries(run.id, 5);
    const newest = await read(run.id, '?limit=2');
    expect(newest.items.map((e) => e.seq)).toEqual([4, 5]);
    expect(newest.nextBefore).toBe(4);
    expect(newest.items[1]).toMatchObject({ kind: 'user', tool: null, text: 'entry 5', truncated: false });
    expect(newest.items[0]).toMatchObject({ kind: 'tool', tool: 'Bash' });
    const older = await read(run.id, '?limit=2&before=4');
    expect(older.items.map((e) => e.seq)).toEqual([2, 3]);
    expect(older.nextBefore).toBe(2);
  });

  it('nextBefore is null on the oldest page and for a run with no entries', async () => {
    const run = await insertRun();
    await addEntries(run.id, 3);
    const oldest = await read(run.id, '?limit=2&before=3');
    expect(oldest.items.map((e) => e.seq)).toEqual([1, 2]);
    expect(oldest.nextBefore).toBeNull();
    const all = await read(run.id);
    expect(all.items).toHaveLength(3);
    expect(all.nextBefore).toBeNull();
    const empty = await insertRun();
    expect(await read(empty.id)).toEqual({ items: [], nextBefore: null });
  });

  it.each(['?limit=0', '?limit=501', '?before=0', '?parent=a%20b', '?parent='])(
    'rejects %s with a 400',
    async (query) => {
      const run = await insertRun();
      expect((await get(`/api/runs/${run.id}/transcript${query}`)).statusCode).toBe(400);
    },
  );

  it('keeps a subagent thread out of the main one, counts it on its call and returns it for `parent`', async () => {
    const run = await insertRun();
    const row = (seq: number, values: Partial<typeof runTranscriptEntries.$inferInsert>) => ({
      orgId,
      runId: run.id,
      seq,
      sourceId: `s${seq}`,
      at: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)),
      kind: 'agent',
      text: `entry ${seq}`,
      ...values,
    });
    await withOrg(t.db, orgId, (tx) =>
      tx.insert(runTranscriptEntries).values([
        row(1, { kind: 'tool', tool: 'Agent', callId: 'call-1' }),
        row(2, { parentCallId: 'call-1' }),
        row(3, {
          kind: 'result',
          callId: 'call-1',
          failed: true,
          format: 'diff',
          moreLines: 4,
          note: 'Exit code: 1',
        }),
        row(4, { kind: 'tool', tool: 'Agent', callId: 'call-2', parentCallId: 'call-1' }),
        row(5, { parentCallId: 'call-2' }),
        // Part of the call it answers, so not counted.
        row(6, { kind: 'result', callId: 'call-2', parentCallId: 'call-1' }),
      ]),
    );
    const main = await read(run.id);
    expect(main.items.map((e) => [e.seq, e.subagentEntries])).toEqual([
      [1, 2],
      [3, 0],
    ]);
    expect(main.items[1]).toMatchObject({
      callId: 'call-1',
      failed: true,
      format: 'diff',
      moreLines: 4,
      note: 'Exit code: 1',
    });
    const child = await read(run.id, '?parent=call-1&limit=1&before=6');
    expect(child.items.map((e) => [e.seq, e.subagentEntries])).toEqual([[4, 1]]);
    expect(child.nextBefore).toBe(4);
    expect((await read(run.id, '?parent=call-1&limit=1&before=4')).items.map((e) => e.seq)).toEqual([2]);
    expect((await read(run.id, '?parent=unknown')).items).toEqual([]);
    expect((await get(`/api/runs/${run.id}/transcript?parent=call-1`, bob)).statusCode).toBe(404);
  });

  it("another org's run is 404 and without a session is 401", async () => {
    const run = await insertRun();
    expect((await get(`/api/runs/${run.id}/transcript`, bob)).statusCode).toBe(404);
    expect((await get(`/api/runs/${run.id}/transcript`, '')).statusCode).toBe(401);
  });

  it('rows of another org on the same run id are never returned', async () => {
    const run = await insertRun();
    await addEntries(run.id, 2);
    const bobOrg = ((await t.db.pool.query("select id from organization where slug = 'bob'")).rows[0] as { id: string })
      .id;
    await withOrg(t.db, bobOrg, (tx) =>
      tx.insert(runTranscriptEntries).values({
        orgId: bobOrg,
        runId: run.id,
        seq: 3,
        sourceId: 'bob-only',
        at: new Date(),
        kind: 'user',
        text: 'not for alice',
      }),
    );
    const page = await read(run.id);
    expect(page.items.map((e) => e.text)).toEqual(['entry 1', 'entry 2']);
  });
});

describe('ignored list', () => {
  it('returns only ignored_* outcomes for the project, newest first', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    await withOrg(t.db, orgId, async (tx) => {
      const base = { provider: 'fake', channel: 'webhook', orgId, projectId: pid };
      await tx.insert(inboundEvents).values([
        {
          ...base,
          deliveryId: `d-${randomUUID()}`,
          outcome: 'ignored_no_command',
          ticketRef: '9',
          author: 'carol',
          detail: 'no command',
          receivedAt: new Date('2026-01-01T00:00:00Z'),
        },
        {
          ...base,
          deliveryId: `d-${randomUUID()}`,
          outcome: 'ignored_unauthorized',
          ticketRef: '10',
          author: 'mallory',
          command: 'fix',
          authorExternalId: 'gh-77',
          mappedUserId: 'user-77',
          detail: 'not allowed',
          receivedAt: new Date('2026-01-02T00:00:00Z'),
        },
        {
          ...base,
          deliveryId: `d-${randomUUID()}`,
          outcome: 'run_created',
          receivedAt: new Date('2026-01-03T00:00:00Z'),
        },
        {
          ...base,
          deliveryId: `d-${randomUUID()}`,
          outcome: 'duplicate',
          receivedAt: new Date('2026-01-04T00:00:00Z'),
        },
        { ...base, deliveryId: `d-${randomUUID()}`, outcome: 'ignoredX', receivedAt: new Date('2026-01-05T00:00:00Z') },
        { ...base, projectId: projectId, deliveryId: `d-${randomUUID()}`, outcome: 'ignored_no_rule' },
      ]);
    });
    const res = await get(`/api/projects/${pid}/ignored`);
    const items = (expectContract('projects.ignored', res) as Page<IgnoredEventDto>).items;
    expect(items.map((i) => i.outcome)).toEqual(['ignored_unauthorized', 'ignored_no_command']);
    expect(items[0]).toMatchObject({ ticketRef: '10', author: 'mallory', command: 'fix', detail: 'not allowed' });
    // Who a provider account maps to is org-level mapping data (connection-user-mapping:read), not for project:read.
    // Assert on the raw body: expectContract returns the Zod-parsed value, which strips unknown keys.
    expect(res.body).not.toContain('mappedUserId');
    expect(res.body).not.toContain('authorExternalId');
    expect(res.body).not.toContain('user-77');
    expect(res.body).not.toContain('gh-77');
    expect(items[0]?.ticketKind).toBeNull();
  });

  it('a project viewer reads the ignored list without the mapped user or provider user id', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const viewer = await inviteAndLogin(t, orgId, 'ignored-viewer', 'viewer', { type: 'project', projectIds: [pid] });
    await withOrg(t.db, orgId, (tx) =>
      tx.insert(inboundEvents).values({
        provider: 'fake',
        channel: 'webhook',
        orgId,
        projectId: pid,
        deliveryId: `d-${randomUUID()}`,
        outcome: 'ignored_unauthorized',
        author: 'mallory',
        authorExternalId: 'gh-88',
        mappedUserId: 'user-88',
      }),
    );
    const res = await get(`/api/projects/${pid}/ignored`, viewer);
    expect(res.statusCode).toBe(200);
    const [item] = (expectContract('projects.ignored', res) as Page<IgnoredEventDto>).items;
    expect(item).toMatchObject({ author: 'mallory', outcome: 'ignored_unauthorized' });
    expect(res.body).not.toContain('user-88');
    expect(res.body).not.toContain('gh-88');
  });

  async function seedIgnored(count: number): Promise<string> {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    await withOrg(t.db, orgId, (tx) =>
      tx.execute(sql`insert into inbound_events (provider, channel, delivery_id, org_id, project_id, outcome, received_at)
        select 'fake', 'poll', 'bulk-' || ${pid} || '-' || g, ${orgId}::uuid, ${pid}::uuid, 'ignored_no_command',
          timestamptz '2026-01-01T00:00:00Z' + ((g / 2) || ' seconds')::interval from generate_series(1, ${count}) g`),
    );
    return pid;
  }
  const ignoredPage = (query: string, pid: string, cookie = alice) =>
    get(`/api/projects/${pid}/ignored${query}`, cookie);

  it('pages the ignored list with a total and no 100 cap', async () => {
    const pid = await seedIgnored(130);
    const first = expectContract('projects.ignored', await ignoredPage('', pid)) as Page<IgnoredEventDto>;
    expect(first).toMatchObject({ page: 1, pageSize: 20, total: 130 });
    expect(first.items).toHaveLength(20);
    const seventh = expectContract('projects.ignored', await ignoredPage('?page=7', pid)) as Page<IgnoredEventDto>;
    expect(seventh.items).toHaveLength(10);
    const past = await ignoredPage('?page=8', pid);
    expect(past.statusCode).toBe(200);
    expect(past.json()).toMatchObject({ items: [], page: 8, total: 130 });
  });

  it('orders newest received first with id ascending on ties, pages disjoint', async () => {
    const pid = await seedIgnored(9);
    const seen: IgnoredEventDto[] = [];
    for (let page = 1; page <= 5; page += 1) {
      const res = expectContract(
        'projects.ignored',
        await ignoredPage(`?pageSize=2&page=${page}`, pid),
      ) as Page<IgnoredEventDto>;
      seen.push(...res.items);
    }
    expect(seen).toHaveLength(9);
    expect(new Set(seen.map((i) => i.id)).size).toBe(9);
    for (let i = 1; i < seen.length; i += 1) {
      const a = seen[i - 1];
      const b = seen[i];
      if (!a || !b) throw new Error('missing row');
      expect(a.receivedAt >= b.receivedAt).toBe(true);
      if (a.receivedAt === b.receivedAt) expect(a.id < b.id).toBe(true);
    }
  });

  it('rejects page and pageSize out of bounds on the ignored list', async () => {
    for (const q of ['?page=0', '?pageSize=101', '?pageSize=0', '?page=2147483648']) {
      expect((await ignoredPage(q, projectId)).statusCode, q).toBe(400);
    }
  });

  it('counts only the project events, not another org or project', async () => {
    const pid = await seedIgnored(3);
    expect((await ignoredPage('', pid, bob)).statusCode).toBe(404);
    const before = (await ignoredPage('', pid)).json();
    const sibling = await seedIgnored(5);
    const bobProject = (await makeProject(t, bob, await installFake(t, bob))).projectId;
    const bobOrg = ((await t.db.pool.query("select id from organization where slug = 'bob'")).rows[0] as { id: string })
      .id;
    await withOrg(t.db, bobOrg, (tx) =>
      tx.execute(sql`insert into inbound_events (provider, channel, delivery_id, org_id, project_id, outcome, received_at)
        select 'fake', 'poll', 'bob-' || g, ${bobOrg}::uuid, ${bobProject}::uuid, 'ignored_no_command',
          timestamptz '2026-01-01T00:00:00Z' from generate_series(1, 4) g`),
    );
    expect((await ignoredPage('', sibling)).json()).toMatchObject({ total: 5 });
    expect((await ignoredPage('', bobProject, bob)).json()).toMatchObject({ total: 4 });
    const after = (await ignoredPage('', pid)).json();
    expect(after).toMatchObject({ total: 3 });
    expect(after).toEqual(before);
  });
});

describe('runs list search (q)', () => {
  const T0 = Date.parse('2026-05-01T00:00:00.000Z');
  let tick = 0;
  // The fake repos are few: two projects for the whole block, their runs wiped before each test.
  let projectA: string;
  let projectB: string;
  beforeAll(async () => {
    projectA = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    projectB = (await makeProject(t, alice, await installFake(t, alice))).projectId;
  });
  beforeEach(async () => {
    await withOrg(t.db, orgId, async (tx) => {
      await tx.delete(runs).where(inArray(runs.projectId, [projectA, projectB]));
    });
  });
  const newProject = async () => projectA;
  const row = (pid: string, over: Partial<typeof runs.$inferInsert>) =>
    insertRun({ queuedAt: new Date(T0 + (tick += 1) * 1000), ...over }, pid);
  const search = async (pid: string, q: string, extra = '') =>
    expectContract('runs.list', await listRuns(`?q=${encodeURIComponent(q)}${extra}`, pid)) as RunListResponse;
  const idsOf = (res: RunListResponse) => res.items.map((i) => i.id).sort();
  const want = (...rs: { id: string }[]) => rs.map((r) => r.id).sort();

  it('combines the exact ticket ref with q (both must hold)', async () => {
    const pid = await newProject();
    const hit = await row(pid, { ticketRef: '#31', ticketTitle: 'Login loop', command: 'fix' });
    await row(pid, { ticketRef: '#32', ticketTitle: 'Login page' });
    expect(idsOf(await search(pid, 'login', `&ticket=${encodeURIComponent('#31')}`))).toEqual(want(hit));
    expect((await search(pid, 'nomatch', `&ticket=${encodeURIComponent('#31')}`)).items).toEqual([]);
    expect(idsOf(await search(pid, 'login'))).toHaveLength(2);
  });

  it('matches the ticket title, case-insensitively and by substring or phrase', async () => {
    const pid = await newProject();
    const hit = await row(pid, { ticketRef: '#11', ticketTitle: 'Fix the Login redirect loop' });
    await row(pid, { ticketRef: '#12', ticketTitle: 'Update docs' });
    expect(idsOf(await search(pid, 'LOGIN'))).toEqual(want(hit));
    expect(idsOf(await search(pid, 'in redir'))).toEqual(want(hit));
    expect(idsOf(await search(pid, 'login loop'))).toEqual([]);
  });

  it('treats % and _ in the text as plain characters', async () => {
    const pid = await newProject();
    const hit = await row(pid, { ticketRef: '#1', ticketTitle: '100%_done' });
    await row(pid, { ticketRef: '#2', ticketTitle: 'plain title' });
    expect(idsOf(await search(pid, '%_'))).toEqual(want(hit));
    expect(idsOf(await search(pid, '%'))).toEqual(want(hit));
  });

  it('matches the ticket reference', async () => {
    const pid = await newProject();
    const hit = await row(pid, { ticketRef: 'acme/web#303', ticketTitle: 'x' });
    await row(pid, { ticketRef: 'acme/api#304', ticketTitle: 'y' });
    expect(idsOf(await search(pid, 'acme/web'))).toEqual(want(hit));
  });

  it('search "#12" finds runs on ticket #12 and no other ticket', async () => {
    const pid = await newProject();
    const hit = await row(pid, { ticketRef: '#12', ticketTitle: 'Twelve' });
    await row(pid, { ticketRef: '#123', ticketTitle: 'One two three' });
    await row(pid, { ticketRef: '#112', ticketTitle: 'One one two' });
    expect(idsOf(await search(pid, '#12'))).toEqual(want(hit));
    expect(idsOf(await search(pid, '12'))).toEqual(want(hit));
  });

  it('search "FB-12" finds the fake-board run, and a bare 12 finds it with the exact #12', async () => {
    const pid = await newProject();
    const hit = await row(pid, { ticketRef: 'FB-12', ticketTitle: 'Board card' });
    await row(pid, { ticketRef: 'FB-112', ticketTitle: 'Another card' });
    const hash = await row(pid, { ticketRef: '#12', ticketTitle: 'Other provider twelve' });
    expect(idsOf(await search(pid, 'FB-12'))).toEqual(want(hit));
    expect(idsOf(await search(pid, '12'))).toEqual(want(hit, hash));
  });

  it('matches a ticket number exactly, with or without a leading #', async () => {
    const pid = await newProject();
    const hit = await row(pid, { ticketRef: '#42', ticketTitle: 'Answer' });
    await row(pid, { ticketRef: '#421', ticketTitle: 'Close but no' });
    await row(pid, { ticketRef: '#142', ticketTitle: 'Version 42 notes' });
    expect(idsOf(await search(pid, '42'))).toEqual(want(hit));
    expect(idsOf(await search(pid, '#42'))).toEqual(want(hit));
  });

  it('matches the run number exactly', async () => {
    const pid = await newProject();
    const a = await row(pid, { ticketRef: 'a' });
    const b = await row(pid, { ticketRef: 'b' });
    expect(b.number).toBe(a.number + 1);
    expect(idsOf(await search(pid, String(b.number)))).toEqual(want(b));
  });

  it('matches the routing rule command, with or without the slash', async () => {
    const pid = await newProject();
    const hit = await row(pid, { ticketRef: 'c1', command: 'code-build', skillName: 'code-build' });
    await row(pid, { ticketRef: 'c2', command: 'review', skillName: 'review' });
    expect(idsOf(await search(pid, 'code-bui'))).toEqual(want(hit));
    expect(idsOf(await search(pid, '/code-build'))).toEqual(want(hit));
  });

  it('searches the command on trigger_config and tolerates a ticketless run', async () => {
    const pid = await newProject();
    const hit = await row(pid, { ticketRef: 'c1', command: 'old-name', triggerConfig: { command: 'cfg-build' } });
    const ticketless = await row(pid, {
      ticketRef: null,
      ticketKind: null,
      triggerSource: 'schedule',
      command: null,
      triggerType: 'schedule',
      triggerConfig: { cron: '0 9 * * 1', timeZone: 'UTC' },
    });
    expect(idsOf(await search(pid, 'cfg-bui'))).toEqual(want(hit));
    expect(idsOf(await search(pid, 'old-name'))).toEqual([]);
    expect(idsOf(await search(pid, String(ticketless.number)))).toEqual(want(ticketless));
  });

  it('a hit on an issue or a PR finds the other through the change request the issue run opened', async () => {
    const pid = await newProject();
    const i = await row(pid, {
      ticketRef: '#602',
      ticketKind: 'issue',
      ticketTitle: 'Broker sub-issue',
      changeRequestUrl: 'https://example.test/pull/616',
      changeRequestRef: '#616',
    });
    const p = await row(pid, {
      ticketRef: '#616',
      ticketKind: 'pr',
      ticketTitle: 'Route pods',
      ticketUrl: 'https://example.test/pull/616',
    });
    expect(idsOf(await search(pid, 'broker sub'))).toEqual(want(i, p));
    expect(idsOf(await search(pid, 'route pods'))).toEqual(want(i, p));
  });

  it('both change requests one issue run created group under its issue and are found by search (#714)', async () => {
    const pid = await newProject();
    const i = await row(pid, { ticketRef: '#602', ticketKind: 'issue', ticketTitle: 'Two changes' });
    for (const n of [616, 617]) {
      await withOrg(t.db, orgId, (tx) =>
        tx.insert(runChangeRequests).values({
          orgId,
          projectId: pid,
          runId: i.id,
          url: `https://example.test/pull/${n}`,
          ref: `#${n}`,
          source: 'hook',
        }),
      );
    }
    const prs = [];
    for (const n of [616, 617]) {
      prs.push(await row(pid, { ticketRef: `#${n}`, ticketKind: 'pr', ticketUrl: `https://example.test/pull/${n}` }));
    }
    expect(idsOf(await search(pid, 'two changes'))).toEqual(want(i, ...prs));
  });

  it('a change request of another repository does not link a PR with the same number', async () => {
    const pid = await newProject();
    await row(pid, {
      ticketRef: '#602',
      ticketKind: 'issue',
      ticketTitle: 'Broker sub-issue',
      changeRequestUrl: 'https://example.test/other/pull/5',
      changeRequestRef: '#5',
    });
    const p = await row(pid, {
      ticketRef: '#5',
      ticketKind: 'pr',
      ticketTitle: 'Unrelated',
      ticketUrl: 'https://example.test/pull/5',
    });
    expect(idsOf(await search(pid, 'broker sub'))).not.toContain(p.id);
  });

  it('an opened link in another project does not widen the search', async () => {
    const p1 = await newProject();
    const p2 = projectB;
    await row(p1, {
      ticketRef: '#602',
      ticketKind: 'issue',
      ticketTitle: 'Broker sub-issue',
      changeRequestUrl: 'https://example.test/pull/616',
      changeRequestRef: '#616',
    });
    const other = await row(p2, {
      ticketRef: '#616',
      ticketKind: 'pr',
      ticketTitle: 'Route pods',
      ticketUrl: 'https://example.test/pull/616',
    });
    expect(idsOf(await search(p2, 'route pods'))).toEqual(want(other));
  });

  it('matches who triggered the run', async () => {
    const pid = await newProject();
    const hit = await row(pid, { ticketRef: 'u1', triggeredBy: 'Octo-Login' });
    await row(pid, { ticketRef: 'u2', triggeredBy: 'someone-else' });
    await row(pid, { ticketRef: 'u3', triggeredBy: null });
    expect(idsOf(await search(pid, 'octo-log'))).toEqual(want(hit));
  });

  it('matches label names', async () => {
    const pid = await newProject();
    const hit = await row(pid, { ticketRef: 'l1', ticketLabels: [{ name: 'Needs-Triage', color: 'ff0000' }] });
    await row(pid, { ticketRef: 'l2', ticketLabels: [{ name: 'docs', color: '00ff00' }] });
    expect(idsOf(await search(pid, 'triage'))).toEqual(want(hit));
    expect(idsOf(await search(pid, 'ff0000'))).toEqual([]);
  });

  it('does not search the prompts, args, failure text or the internal ids', async () => {
    const pid = await newProject();
    const secret = await row(pid, {
      ticketRef: 'h1',
      ticketTitle: 'Plain',
      prompt: 'zebra-prompt',
      finalPrompt: 'zebra-final',
      args: 'zebra-args',
      failureReason: 'zebra-failure',
      agentNote: 'zebra-note',
    });
    for (const q of ['zebra', 'zebra-args', secret.id, secret.id.slice(0, 8)]) {
      expect(idsOf(await search(pid, q)), q).toEqual([]);
    }
  });

  it('a match on a linked issue includes the linked PR runs, and the other way round', async () => {
    const pid = await newProject();
    const issue = await row(pid, { ticketRef: '#142', ticketTitle: 'Rate limiter' });
    const prRun = await row(pid, {
      ticketRef: '#148',
      ticketKind: 'pr',
      ticketTitle: 'Add middleware',
      linkedIssueRefs: ['#142'],
    });
    const sibling = await row(pid, {
      ticketRef: '#149',
      ticketKind: 'pr',
      ticketTitle: 'Follow-up',
      linkedIssueRefs: ['#142'],
    });
    const other = await row(pid, { ticketRef: '#150', ticketTitle: 'Unrelated' });
    const otherPr = await row(pid, {
      ticketRef: '#151',
      ticketKind: 'pr',
      ticketTitle: 'Unrelated PR',
      linkedIssueRefs: ['#150'],
    });
    // Title of the issue finds the issue run and the PR runs of its group.
    expect(idsOf(await search(pid, 'rate limiter'))).toEqual(want(issue, prRun, sibling));
    // Title of one PR finds that PR, the lead issue and the sibling PR.
    expect(idsOf(await search(pid, 'add middleware'))).toEqual(want(issue, prRun, sibling));
    // Number of a linked ticket works the same way.
    expect(idsOf(await search(pid, '142'))).toEqual(want(issue, prRun, sibling));
    expect(idsOf(await search(pid, '150'))).toEqual(want(other, otherPr));
  });

  it('a match on a linked ticket label or reference includes the group', async () => {
    const pid = await newProject();
    const issue = await row(pid, {
      ticketRef: 'o/r#7',
      ticketLabels: [{ name: 'epic-checkout', color: '000000' }],
    });
    const prRun = await row(pid, {
      ticketRef: 'o/r#8',
      ticketKind: 'pr',
      linkedIssueRefs: ['o/r#7'],
    });
    await row(pid, { ticketRef: 'o/r#9' });
    expect(idsOf(await search(pid, 'epic-checkout'))).toEqual(want(issue, prRun));
    expect(idsOf(await search(pid, 'o/r#8'))).toEqual(want(issue, prRun));
  });

  it('uses the newest link of a PR, not an older one', async () => {
    const pid = await newProject();
    const oldIssue = await row(pid, { ticketRef: '#1', ticketTitle: 'Old target' });
    await row(pid, { ticketRef: '#5', ticketKind: 'pr', linkedIssueRefs: ['#1'] });
    const newIssue = await row(pid, { ticketRef: '#2', ticketTitle: 'New target' });
    const newest = await row(pid, { ticketRef: '#5', ticketKind: 'pr', linkedIssueRefs: ['#2'] });
    const found = idsOf(await search(pid, 'new target'));
    expect(found).toContain(newIssue.id);
    expect(found).toContain(newest.id);
    expect(found).not.toContain(oldIssue.id);
  });

  it('combines with the status filter; total and page contents agree', async () => {
    const pid = await newProject();
    const ended = [];
    for (let i = 0; i < 5; i += 1)
      ended.push(await row(pid, { ticketRef: `e${i}`, ticketTitle: 'Widget', status: 'failed' }));
    await row(pid, { ticketRef: 'q1', ticketTitle: 'Widget', status: 'queued' });
    await row(pid, { ticketRef: 'q2', ticketTitle: 'Gadget', status: 'failed' });
    const p1 = await search(pid, 'widget', '&filter=ended&pageSize=2&page=1');
    expect(p1).toMatchObject({ total: 5, page: 1, pageSize: 2 });
    expect(p1.items).toHaveLength(2);
    const p3 = await search(pid, 'widget', '&filter=ended&pageSize=2&page=3');
    expect(p3.items).toHaveLength(1);
    expect((await search(pid, 'widget', '&filter=queued')).total).toBe(1);
    expect((await search(pid, 'widget')).total).toBe(6);
  });

  it('a blank q is no search', async () => {
    const pid = await newProject();
    await row(pid, { ticketRef: 'b1' });
    await row(pid, { ticketRef: 'b2' });
    expect((await search(pid, '   ')).total).toBe(2);
  });

  it("never reaches another project's runs, nor another org's", async () => {
    const pid = await newProject();
    const other = projectB;
    const mine = await row(pid, { ticketRef: 'x1', ticketTitle: 'shared words' });
    await row(other, { ticketRef: 'x2', ticketTitle: 'shared words' });
    expect(idsOf(await search(pid, 'shared words'))).toEqual(want(mine));
    expect((await listRuns('?q=shared', pid, bob)).statusCode).toBe(404);
  });

  it('a link in another project does not join groups', async () => {
    const pid = await newProject();
    const other = projectB;
    const lone = await row(pid, { ticketRef: '#1', ticketTitle: 'Same ref lone' });
    await row(other, { ticketRef: '#2', ticketKind: 'pr', linkedIssueRefs: ['#1'] });
    expect(idsOf(await search(pid, 'same ref lone'))).toEqual(want(lone));
  });
});

describe('runs list linkedTickets', () => {
  const T0 = Date.parse('2026-04-01T00:00:00.000Z');
  const SINCE = '2026-03-10T00:00:00.000Z';
  const pageOf = async (query: string, pid: string) =>
    expectContract('runs.list', await listRuns(query, pid)) as RunListResponse;
  const stats = (query: string, id: string) => get(`/api/projects/${id}/runs/stats${query}`);
  let tick = 0;
  /** Distinct, increasing queuedAt values so "newest" is never a tie. */
  const at = () => new Date(T0 + (tick += 1) * 1000);
  const newProject = async () => (await makeProject(t, alice, await installFake(t, alice))).projectId;
  const issue = (pid: string, n: number, over: Partial<typeof runs.$inferInsert> = {}) =>
    insertRun(
      {
        ticketRef: `#${n}`,
        ticketKind: 'issue',
        ticketTitle: `Issue ${n}`,
        ticketUrl: `https://example.test/issues/${n}`,
        queuedAt: at(),
        ...over,
      },
      pid,
    );
  const pr = (pid: string, n: number, linked: string[], over: Partial<typeof runs.$inferInsert> = {}) =>
    insertRun(
      {
        ticketRef: `#${n}`,
        ticketKind: 'pr',
        ticketTitle: `PR ${n}`,
        ticketUrl: `https://example.test/pull/${n}`,
        linkedIssueRefs: linked.map((r) => `#${r}`),
        queuedAt: at(),
        ...over,
      },
      pid,
    );
  const items = async (pid: string, query = '') => (await pageOf(query, pid)).items;
  const linkedOf = async (pid: string, id: string, query = '') =>
    (await items(pid, query)).find((i) => i.id === id)?.linkedTickets;
  const refs = (l: { ref: string }[] | undefined) => l?.map((x) => x.ref);

  it('counts and snapshots a ticket by its side: the same ref on the board and in the repository are two tickets', async () => {
    const pid = (
      await seedProjectWithConnections(t.db, {
        orgId,
        code: { provider: 'fake', path: 'dev/side-code' },
        board: { provider: 'fake', path: 'dev/side-board' },
      })
    ).projectId;
    const repo = await issue(pid, 5, { ticketSide: 'code', ticketTitle: 'Repository issue' });
    const boardRun = await issue(pid, 5, { ticketSide: 'board', ticketTitle: 'Board ticket' });
    // Newer than the board ticket's only run, so a ref-only snapshot or count would mix them.
    await issue(pid, 5, { ticketSide: 'board', ticketTitle: 'Board ticket' });
    const onPr = await pr(pid, 8, ['5'], { ticketSide: 'code' });
    const list = await items(pid);
    const of = (id: string) => list.find((i) => i.id === id);
    expect(of(repo.id)?.ticketRunCount).toBe(1);
    expect(of(boardRun.id)?.ticketRunCount).toBe(2);
    expect(of(onPr.id)?.linkedTickets).toMatchObject([
      { ref: '#5', ticketSide: 'code', title: 'Repository issue', ticketRunCount: 1 },
    ]);
    expect(refs(of(repo.id)?.linkedTickets)).toEqual(['#8']);
    expect(of(boardRun.id)?.linkedTickets).toEqual([]);
  });

  it('search matches a ticket by its side and ref: the board ticket of the same number is not pulled in', async () => {
    const pid = (
      await seedProjectWithConnections(t.db, {
        orgId,
        code: { provider: 'fake', path: 'dev/search-code' },
        board: { provider: 'fake', path: 'dev/search-board' },
      })
    ).projectId;
    const repo = await issue(pid, 5, { ticketSide: 'code', ticketTitle: 'Quokka report' });
    const boardRun = await issue(pid, 5, { ticketSide: 'board', ticketTitle: 'Wombat story' });
    const onPr = await pr(pid, 8, ['5'], { ticketSide: 'code', ticketTitle: 'Numbat change' });
    const ids = async (q: string) => (await items(pid, `?q=${q}`)).map((i) => i.id).sort();
    expect(await ids('quokka')).toEqual([repo.id, onPr.id].sort());
    expect(await ids('wombat')).toEqual([boardRun.id]);
    expect(await ids('numbat')).toEqual([repo.id, onPr.id].sort());
  });

  it("on one shared connection, a pull request's older board-side runs are the repository's", async () => {
    const pid = (
      await seedProjectWithConnections(t.db, {
        orgId,
        code: { provider: 'fake', path: 'dev/shared-side' },
        board: { provider: 'fake', path: 'dev/shared-side' },
        sameConnection: true,
      })
    ).projectId;
    await pr(pid, 9, [], { ticketSide: 'board' });
    await pr(pid, 9, [], { ticketSide: 'code' });
    const list = await items(pid);
    expect(list.map((i) => [i.ticketSide, i.ticketRunCount])).toEqual([
      ['code', 2],
      ['code', 2],
    ]);
  });

  it('a PR run linked to an issue with runs lists the lead issue, and the issue run lists the PR', async () => {
    const pid = await newProject();
    const i = await issue(pid, 142);
    const p = await pr(pid, 148, ['142']);
    expect(await linkedOf(pid, p.id)).toEqual([
      {
        ref: '#142',
        kind: 'issue',
        title: 'Issue 142',
        url: 'https://example.test/issues/142',
        labels: [],
        ticketSide: 'board',
        ticketRunCount: 1,
      },
    ]);
    expect(await linkedOf(pid, i.id)).toEqual([
      {
        ref: '#148',
        kind: 'pr',
        title: 'PR 148',
        url: 'https://example.test/pull/148',
        labels: [],
        ticketSide: 'board',
        ticketRunCount: 1,
      },
    ]);
  });

  it('a linked entry takes kind, title, url and labels from the newest snapshot and counts every status, whatever the filter', async () => {
    const pid = await newProject();
    await issue(pid, 142, { ticketTitle: 'Old' });
    await issue(pid, 142, {
      ticketTitle: 'New',
      status: 'failed',
      ticketLabels: [{ name: 'bug', color: 'd73a4a' }],
    });
    const p = await pr(pid, 148, ['142'], { status: 'idle' });
    const list = await items(pid, '?filter=needs_you');
    expect(list.map((x) => x.id)).toEqual([p.id]);
    expect(list[0]?.linkedTickets).toEqual([
      {
        ref: '#142',
        kind: 'issue',
        title: 'New',
        url: 'https://example.test/issues/142',
        labels: [{ name: 'bug', color: 'd73a4a' }],
        ticketSide: 'board',
        ticketRunCount: 2,
      },
    ]);
  });

  it('a page holding only PR runs still lists the issue', async () => {
    const pid = await newProject();
    await issue(pid, 142);
    await pr(pid, 148, ['142']);
    await pr(pid, 150, ['142']);
    const list = await items(pid, '?pageSize=2&page=1');
    expect(list).toHaveLength(2);
    for (const item of list) {
      expect(item.ticket?.kind).toBe('pr');
      expect(item.linkedTickets[0]?.ref).toBe('#142');
    }
  });

  it('an issue with two PRs: each PR run lists the issue then the other PR, and the issue run lists both PRs by ref', async () => {
    const pid = await newProject();
    const i = await issue(pid, 142);
    const p150a = await pr(pid, 150, ['142']);
    const p148 = await pr(pid, 148, ['142']);
    const p150b = await pr(pid, 150, ['142']);
    expect(refs(await linkedOf(pid, p150a.id))).toEqual(['#142', '#148']);
    expect(refs(await linkedOf(pid, p150b.id))).toEqual(['#142', '#148']);
    expect(refs(await linkedOf(pid, p148.id))).toEqual(['#142', '#150']);
    expect(refs(await linkedOf(pid, i.id))).toEqual(['#148', '#150']);
    const counts = (await linkedOf(pid, i.id))?.map((x) => x.ticketRunCount);
    expect(counts).toEqual([1, 2]);
    expect((await linkedOf(pid, p148.id))?.map((x) => x.ticketRunCount)).toEqual([1, 2]);
  });

  it('a page holding only the issue run lists a PR whose run is on another page', async () => {
    const pid = await newProject();
    await pr(pid, 148, ['142']);
    const i = await issue(pid, 142);
    const list = await items(pid, '?pageSize=1&page=1');
    expect(list.map((x) => x.id)).toEqual([i.id]);
    expect(refs(list[0]?.linkedTickets)).toEqual(['#148']);
  });

  it("a page holding only one PR run lists the lead's other PR from another page", async () => {
    const pid = await newProject();
    await issue(pid, 142);
    await pr(pid, 150, ['142']);
    const p = await pr(pid, 148, ['142']);
    const list = await items(pid, '?pageSize=1&page=1');
    expect(list.map((x) => x.id)).toEqual([p.id]);
    expect(refs(list[0]?.linkedTickets)).toEqual(['#142', '#150']);
  });

  it('a linked issue with no runs in the project is dropped', async () => {
    const pid = await newProject();
    const p = await pr(pid, 148, ['142']);
    expect(await linkedOf(pid, p.id)).toEqual([]);
  });

  it('a run with an empty snapshot gets [] even when a newer run of the same PR is linked', async () => {
    const pid = await newProject();
    await issue(pid, 142);
    const old = await pr(pid, 148, []);
    const newer = await pr(pid, 148, ['142']);
    expect(await linkedOf(pid, old.id)).toEqual([]);
    expect(refs(await linkedOf(pid, newer.id))).toEqual(['#142']);
  });

  it('the newest linked run decides for all linked runs of the PR', async () => {
    const pid = await newProject();
    await issue(pid, 142);
    await issue(pid, 150);
    const a = await pr(pid, 148, ['150']);
    const b = await pr(pid, 148, ['142']);
    expect(refs(await linkedOf(pid, a.id))).toEqual(['#142']);
    expect(refs(await linkedOf(pid, b.id))).toEqual(['#142']);
    const c = await pr(pid, 148, []);
    expect(await linkedOf(pid, c.id)).toEqual([]);
    expect(refs(await linkedOf(pid, a.id))).toEqual(['#142']);
    expect(refs(await linkedOf(pid, b.id))).toEqual(['#142']);
  });

  it('a PR linked to two issues with runs joins the first one in natural ref order', async () => {
    const pid = await newProject();
    const i142 = await issue(pid, 142);
    const i150 = await issue(pid, 150);
    const p = await pr(pid, 148, ['150', '142']);
    expect(refs(await linkedOf(pid, p.id))).toEqual(['#142']);
    expect(refs(await linkedOf(pid, i142.id))).toEqual(['#148']);
    expect(await linkedOf(pid, i150.id)).toEqual([]);
  });

  it('a ref that names a PR, or the PR itself, is never a lead', async () => {
    const pid = await newProject();
    const self = await pr(pid, 148, ['148']);
    expect(await linkedOf(pid, self.id)).toEqual([]);
    const pid2 = await newProject();
    await pr(pid2, 150, []);
    const toPr = await pr(pid2, 148, ['150']);
    expect(await linkedOf(pid2, toPr.id)).toEqual([]);
    const pid3 = await newProject();
    await pr(pid3, 150, []);
    await issue(pid3, 142);
    const mixed = await pr(pid3, 148, ['150', '142']);
    expect(refs(await linkedOf(pid3, mixed.id))).toEqual(['#142']);
  });

  it("each item's own ticketRunCount is unchanged", async () => {
    const pid = await newProject();
    await issue(pid, 142);
    await issue(pid, 142);
    const p = await pr(pid, 148, ['142']);
    const item = (await items(pid)).find((x) => x.id === p.id);
    expect(item?.ticketRunCount).toBe(1);
    expect(item?.linkedTickets[0]?.ticketRunCount).toBe(2);
  });

  it('links stay inside the project', async () => {
    const p1 = await newProject();
    const p2 = await newProject();
    const prRun = await pr(p1, 148, ['142']);
    const otherIssue = await issue(p2, 142);
    expect(await linkedOf(p1, prRun.id)).toEqual([]);
    expect(await linkedOf(p2, otherIssue.id)).toEqual([]);
    expect((await listRuns('', p1, bob)).statusCode).toBe(404);
  });

  it('stats.idleRun carries linkedTickets', async () => {
    const pid = await newProject();
    await issue(pid, 142);
    await pr(pid, 148, ['142'], { status: 'idle' });
    const res = expectContract('runs.stats', await stats(`?since=${SINCE}`, pid)) as RunStatsDto;
    expect(res.idleRun?.linkedTickets[0]?.ref).toBe('#142');
  });

  it('sorts linked tickets by ref in natural order: #2 before #10', async () => {
    const pid = await newProject();
    const i = await issue(pid, 1);
    await pr(pid, 10, ['1']);
    await pr(pid, 2, ['1']);
    expect(refs(await linkedOf(pid, i.id))).toEqual(['#2', '#10']);
  });

  /** An issue run that opened PR `n`: its change request row holds the URL, as the follower stores it. */
  const opener = (pid: string, issueNumber: number, n: number) =>
    issue(pid, issueNumber, { changeRequestUrl: `https://example.test/pull/${n}`, changeRequestRef: `#${n}` });

  it('a PR opened by an issue run groups under that issue though the PR names no closing issue', async () => {
    const pid = await newProject();
    const i = await opener(pid, 602, 616);
    const a = await pr(pid, 616, []);
    const b = await pr(pid, 616, []);
    expect(refs(await linkedOf(pid, a.id))).toEqual(['#602']);
    expect(refs(await linkedOf(pid, b.id))).toEqual(['#602']);
    expect(refs(await linkedOf(pid, i.id))).toEqual(['#616']);
  });

  it('a page holding only the PR run or only the opening run still lists the other', async () => {
    const pid = await newProject();
    const i = await opener(pid, 602, 616);
    const p = await pr(pid, 616, []);
    const first = await items(pid, '?pageSize=1&page=1');
    expect(first.map((x) => x.id)).toEqual([p.id]);
    expect(refs(first[0]?.linkedTickets)).toEqual(['#602']);
    const second = await items(pid, '?pageSize=1&page=2');
    expect(second.map((x) => x.id)).toEqual([i.id]);
    expect(refs(second[0]?.linkedTickets)).toEqual(['#616']);
  });

  it('a change request opened in one project links nothing in another', async () => {
    const p1 = await newProject();
    const p2 = await newProject();
    await opener(p1, 602, 616);
    const other = await pr(p2, 616, []);
    expect(await linkedOf(p2, other.id)).toEqual([]);
  });

  it("an issue run's change request in another repository does not group a PR with the same number", async () => {
    const pid = await newProject();
    const i = await issue(pid, 602, {
      changeRequestUrl: 'https://example.test/other/pull/5',
      changeRequestRef: '#5',
    });
    const p = await pr(pid, 5, []);
    expect(await linkedOf(pid, p.id)).toEqual([]);
    expect(await linkedOf(pid, i.id)).toEqual([]);
  });

  it('a PR one issue run created that also closes another issue joins the first issue in natural order', async () => {
    const pid = await newProject();
    const i10 = await opener(pid, 10, 616);
    const i2 = await issue(pid, 2);
    const p = await pr(pid, 616, ['2']);
    expect(refs(await linkedOf(pid, p.id))).toEqual(['#2']);
    expect(refs(await linkedOf(pid, i2.id))).toEqual(['#616']);
    expect(await linkedOf(pid, i10.id)).toEqual([]);
  });

  it('the lead issue of a PR is the first in natural order: #2 before #10', async () => {
    const pid = await newProject();
    await issue(pid, 10);
    await issue(pid, 2);
    const p = await pr(pid, 20, ['10', '2']);
    expect(refs(await linkedOf(pid, p.id))).toEqual(['#2']);
  });
});

describe('runs after the repository changed (BR-10, BR-38, BR-43)', () => {
  const later = () => new Date(Date.now() + 3_600_000);
  const REFUSAL = "this run's repository is no longer the project's";

  /** A fresh project with its own agent credential; the run is stamped with the repository it started in. */
  async function stoppedRun(stamp: 'same' | 'other-path' | 'other-connection' | 'none') {
    const conn = await installFake(t, alice);
    const { projectId: pid, repoPath } = await makeProject(t, alice, conn);
    await withOrg(t.db, orgId, (tx) =>
      tx.update(projects).set({ codeConnectionId: conn, repoPath }).where(eq(projects.id, pid)),
    );
    const agentId = (
      await withOrg(t.db, orgId, (tx) => tx.select({ id: agents.id }).from(agents).where(eq(agents.projectId, pid)))
    )[0]?.id;
    if (!agentId) throw new Error('no agent');
    await withOrg(t.db, orgId, (tx) =>
      tx
        .update(agents)
        .set({ credentialSecretName: 'org-x-agent-y', credentialType: 'api_key' })
        .where(eq(agents.id, agentId)),
    );
    const [project] = await withOrg(t.db, orgId, (tx) => tx.select().from(projects).where(eq(projects.id, pid)));
    if (!project?.codeConnectionId) throw new Error('project has no code side');
    const stampOf = {
      same: { codeConnectionId: project.codeConnectionId, repoPath: project.repoPath },
      'other-path': { codeConnectionId: project.codeConnectionId, repoPath: 'dev/earlier' },
      'other-connection': { codeConnectionId: randomUUID(), repoPath: project.repoPath },
      none: {},
    }[stamp];
    const run = await insertRun(
      { status: 'paused', workflowId: 'run-x', agentId, sessionExpiresAt: later(), ...stampOf },
      pid,
    );
    return { pid, run, project };
  }

  it('BR-10: a run whose repository switched is refused, nothing is sent, the run stays stopped', async () => {
    const { run } = await stoppedRun('other-path');
    t.temporal.reset();
    const res = await post(`/api/runs/${run.id}/resume`);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ detail: REFUSAL });
    expect(t.temporal.callsOfKind('update')).toEqual([]);
    expect((await get(`/api/runs/${run.id}`)).json()).toMatchObject({ status: 'paused' });
  });

  it('BR-10: a run started on another connection is refused', async () => {
    const { run } = await stoppedRun('other-connection');
    t.temporal.reset();
    const res = await post(`/api/runs/${run.id}/resume`);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ detail: REFUSAL });
    expect(t.temporal.callsOfKind('update')).toEqual([]);
  });

  it('BR-10: a run whose repository was disconnected is refused', async () => {
    const { pid, run } = await stoppedRun('same');
    await withOrg(t.db, orgId, (tx) =>
      tx.update(projects).set({ codeConnectionId: null, repoPath: '' }).where(eq(projects.id, pid)),
    );
    t.temporal.reset();
    const res = await post(`/api/runs/${run.id}/resume`);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ detail: REFUSAL });
    expect(t.temporal.callsOfKind('update')).toEqual([]);
  });

  it('BR-10: the same repository re-selected resumes', async () => {
    const { pid, run, project } = await stoppedRun('same');
    await withOrg(t.db, orgId, (tx) =>
      tx.update(projects).set({ codeConnectionId: null, repoPath: '' }).where(eq(projects.id, pid)),
    );
    await withOrg(t.db, orgId, (tx) =>
      tx
        .update(projects)
        .set({ codeConnectionId: project.codeConnectionId, repoPath: project.repoPath })
        .where(eq(projects.id, pid)),
    );
    t.temporal.reset();
    expect((await post(`/api/runs/${run.id}/resume`)).statusCode).toBe(204);
    expect(t.temporal.callsOfKind('update')).toHaveLength(1);
  });

  it('BR-10: a run that never started has no stamp and resumes', async () => {
    const { run } = await stoppedRun('none');
    t.temporal.reset();
    expect((await post(`/api/runs/${run.id}/resume`)).statusCode).toBe(204);
  });

  it('BR-38: after a switch to another provider a run keeps its own change request provider and ticket URL; with no repository and no board it is still listed and read', async () => {
    const { pid, run } = await stoppedRun('other-path');
    await withOrg(t.db, orgId, (tx) =>
      tx.insert(runChangeRequests).values({
        orgId,
        projectId: pid,
        runId: run.id,
        ref: '7',
        url: 'https://example.test/pr/7',
        source: 'broker',
      }),
    );
    await withOrg(t.db, orgId, (tx) =>
      tx
        .update(runs)
        .set({
          ticketUrl: 'https://example.test/issues/1',
          ticketSide: 'code',
        })
        .where(eq(runs.id, run.id)),
    );
    const before = (await get(`/api/runs/${run.id}`)).json() as RunDto;
    expect(before).toMatchObject({
      ticketProvider: 'fake',
      changeRequest: { provider: 'fake', url: 'https://example.test/pr/7' },
    });
    // The project moves its repository to a connection of another provider.
    const [other] = await withOrg(t.db, orgId, (tx) =>
      tx
        .insert(connections)
        .values({
          orgId,
          provider: 'github',
          externalId: `switch-${randomUUID()}`,
          accountName: 'acme',
          capabilities: { code: true, board: true },
          ownerProjectId: pid,
        })
        .returning({ id: connections.id }),
    );
    if (!other) throw new Error('no connection');
    await withOrg(t.db, orgId, (tx) =>
      tx.update(projects).set({ codeConnectionId: other.id, repoPath: 'acme/other' }).where(eq(projects.id, pid)),
    );
    const one = await get(`/api/runs/${run.id}`);
    expect(one.statusCode, one.body).toBe(200);
    expect(one.json()).toMatchObject({
      ticket: { url: 'https://example.test/issues/1' },
      ticketProvider: 'fake',
      changeRequest: { provider: 'fake', url: 'https://example.test/pr/7' },
    });
    const switched = await listRuns('', pid);
    const item = (expectContract('runs.list', switched) as RunListResponse).items.find((i) => i.id === run.id);
    expect(item).toMatchObject({ ticketProvider: 'fake', changeRequest: { provider: 'fake' } });
    // The stamped connection is deleted (a disconnect, then a reconnect): the stamp has no foreign key, so the run
    // falls back to the repository the project uses now instead of reading 'unknown'.
    await withOrg(t.db, orgId, async (tx) => {
      await tx.update(projects).set({ boardConnectionId: null, boardPath: '' }).where(eq(projects.id, pid));
      await tx.delete(connections).where(eq(connections.id, run.codeConnectionId ?? ''));
    });
    const orphaned = await get(`/api/runs/${run.id}`);
    expect(orphaned.statusCode, orphaned.body).toBe(200);
    expect(orphaned.json()).toMatchObject({
      ticketProvider: 'github',
      changeRequest: { provider: 'github', url: 'https://example.test/pr/7' },
    });
    // Then the project has no repository and no board at all: the run is still listed and read with its ticket.
    await withOrg(t.db, orgId, (tx) =>
      tx
        .update(projects)
        .set({ codeConnectionId: null, boardConnectionId: null, repoPath: '', boardPath: '' })
        .where(eq(projects.id, pid)),
    );
    const list = await listRuns('', pid);
    expect(list.statusCode, list.body).toBe(200);
    expect((expectContract('runs.list', list) as RunListResponse).items.map((i) => i.id)).toContain(run.id);
    const read = await get(`/api/runs/${run.id}`);
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({ ticket: { ref: run.ticketRef } });
    expect((await get(`/api/projects/${pid}/runs/stats?since=2026-01-01T00:00:00.000Z`)).statusCode).toBe(200);
  });
});

describe('run controls by role, scope and ownership', () => {
  const CONTROLS = ['cancel', 'stop', 'finish', 'resume'] as const;
  const later = () => new Date(Date.now() + 3_600_000);
  let pid: string;
  let agentId: string;
  let viewer: string;
  let admin: string;
  let memberB: string;
  let memberC: string;
  let idB: string;
  let idC: string;

  beforeAll(async () => {
    pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const scope = { type: 'project' as const, projectIds: [pid] };
    viewer = await inviteAndLogin(t, orgId, 'rbac-viewer', 'viewer', scope);
    admin = await inviteAndLogin(t, orgId, 'rbac-admin', 'admin', scope);
    memberB = await inviteAndLogin(t, orgId, 'rbac-b', 'member', scope);
    memberC = await inviteAndLogin(t, orgId, 'rbac-c', 'member', scope);
    idB = await userIdOf(t, 'rbac-b');
    idC = await userIdOf(t, 'rbac-c');
    const [row] = await withOrg(t.db, orgId, (tx) =>
      tx.select({ id: agents.id }).from(agents).where(eq(agents.projectId, pid)).limit(1),
    );
    if (!row) throw new Error('no agent');
    agentId = row.id;
    await withOrg(t.db, orgId, (tx) =>
      tx
        .update(agents)
        .set({ credentialSecretName: 'org-x-agent-y', credentialType: 'api_key' })
        .where(eq(agents.id, agentId)),
    );
  });

  const statusOf = async (id: string): Promise<string> => ((await get(`/api/runs/${id}`)).json() as RunDto).status;

  /** A run in the state each control accepts: cancel and stop on running, finish on idle, resume on paused. */
  const runFor = (control: (typeof CONTROLS)[number], ownerUserId: string | null) => {
    const base = { ownerUserId, workflowId: 'run-x', agentId };
    switch (control) {
      case 'cancel':
      case 'stop':
        return insertRun({ ...base, status: 'running' }, pid);
      case 'finish':
        return insertRun({ ...base, status: 'idle' }, pid);
      case 'resume':
        return insertRun({ ...base, status: 'paused', sessionExpiresAt: later() }, pid);
    }
  };
  const ACCEPTED = { cancel: 202, stop: 202, finish: 202, resume: 204 } as const;

  it.each(['cancel', 'stop', 'finish'] as const)(
    'BR-9: a viewer gets 403 and an admin 409 on %s of a finished run, and nothing is sent',
    async (control) => {
      const run = await insertRun({ status: 'succeeded', workflowId: 'run-x', ownerUserId: idB }, pid);
      t.temporal.reset();
      expect((await post(`/api/runs/${run.id}/${control}`, viewer)).statusCode).toBe(403);
      expect((await post(`/api/runs/${run.id}/${control}`, admin)).statusCode).toBe(409);
      expect(t.temporal.calls).toHaveLength(0);
      expect(await statusOf(run.id)).toBe('succeeded');
    },
  );

  it('BR-9: on an active run a viewer resume is 403 and an admin resume is 409', async () => {
    const run = await insertRun({ status: 'running', workflowId: 'run-x', agentId, ownerUserId: idB }, pid);
    t.temporal.reset();
    expect((await post(`/api/runs/${run.id}/resume`, viewer)).statusCode).toBe(403);
    expect((await post(`/api/runs/${run.id}/resume`, admin)).statusCode).toBe(409);
    expect(t.temporal.calls).toHaveLength(0);
  });

  it.each(CONTROLS)('BR-14: member B is accepted on %s of their own run', async (control) => {
    const run = await runFor(control, idB);
    t.temporal.reset();
    expect((await post(`/api/runs/${run.id}/${control}`, memberB)).statusCode).toBe(ACCEPTED[control]);
    expect(t.temporal.calls.length).toBeGreaterThan(0);
  });

  it.each(CONTROLS)("BR-49: member B gets 403 on %s of member C's run and the run is unchanged", async (control) => {
    const run = await runFor(control, idC);
    const before = await statusOf(run.id);
    t.temporal.reset();
    expect((await post(`/api/runs/${run.id}/${control}`, memberB)).statusCode).toBe(403);
    expect(t.temporal.calls).toHaveLength(0);
    expect(await statusOf(run.id)).toBe(before);
    // the owner is accepted, so the 403 above is the ownership rule and not the run state
    expect((await post(`/api/runs/${run.id}/${control}`, memberC)).statusCode).toBe(ACCEPTED[control]);
  });

  it.each(CONTROLS)('BR-66: on an ownerless run member B gets 403 and an admin is accepted on %s', async (control) => {
    const run = await runFor(control, null);
    const before = await statusOf(run.id);
    t.temporal.reset();
    expect((await post(`/api/runs/${run.id}/${control}`, memberB)).statusCode).toBe(403);
    expect(t.temporal.calls).toHaveLength(0);
    expect(await statusOf(run.id)).toBe(before);
    expect((await post(`/api/runs/${run.id}/${control}`, admin)).statusCode).toBe(ACCEPTED[control]);
    expect(t.temporal.calls.length).toBeGreaterThan(0);
  });

  it.each(CONTROLS)('a viewer gets 403 on %s of any run, whoever owns it', async (control) => {
    const run = await runFor(control, idB);
    t.temporal.reset();
    expect((await post(`/api/runs/${run.id}/${control}`, viewer)).statusCode).toBe(403);
    expect(t.temporal.calls).toHaveLength(0);
  });

  describe('keep session', () => {
    const keep = (id: string, cookie = alice) => post(`/api/runs/${id}/session-extensions`, cookie);
    const waiting = (ownerUserId: string | null, over: Partial<typeof runs.$inferInsert> = {}, project = pid) =>
      insertRun({ status: 'idle', workflowId: 'run-x', ownerUserId, ...over }, project);
    const failWith = (type: string, message: string) => () =>
      new WorkflowUpdateFailedError('Workflow Update failed', ApplicationFailure.nonRetryable(message, type));

    it.each(['idle', 'done'])('own: a member keeps their own %s run with 202', async (status) => {
      const run = await waiting(idB, { status });
      t.temporal.reset();
      const res = await keep(run.id, memberB);
      expect(res.statusCode).toBe(202);
      expectContract('runs.extendSession', res);
      expect(t.temporal.calls).toHaveLength(1);
      expect(t.temporal.callsOfKind('update')).toMatchObject([
        { workflowId: `run-${run.id}`, args: [UPDATE.keepSession] },
      ]);
    });

    it("any: an admin keeps another member's run and an ownerless run with 202", async () => {
      for (const owner of [idB, null]) {
        const run = await waiting(owner);
        t.temporal.reset();
        expect((await keep(run.id, admin)).statusCode).toBe(202);
        expect(t.temporal.callsOfKind('update')).toHaveLength(1);
      }
    });

    it("refuses no session, a viewer and another member's run, and sends nothing", async () => {
      const run = await waiting(idC);
      t.temporal.reset();
      expect((await keep(run.id, '')).statusCode).toBe(401);
      expect((await keep(run.id, viewer)).statusCode).toBe(403);
      expect((await keep(run.id, memberB)).statusCode).toBe(403);
      expect(t.temporal.calls).toHaveLength(0);
    });

    it('answers 404 outside the project scope and across orgs, and sends nothing', async () => {
      const other = await waiting(idB, {}, projectId);
      const own = await waiting(idB);
      t.temporal.reset();
      expect((await keep(other.id, admin)).statusCode).toBe(404);
      expect((await keep(other.id, memberB)).statusCode).toBe(404);
      expect((await keep(own.id, bob)).statusCode).toBe(404);
      expect(t.temporal.calls).toHaveLength(0);
    });

    it.each(['queued', 'starting', 'running', 'paused', 'succeeded', 'failed', 'cancelled'])(
      'is a 409 on a %s run and sends nothing',
      async (status) => {
        const run = await waiting(idB, { status });
        t.temporal.reset();
        const res = await keep(run.id, memberB);
        expect(res.statusCode).toBe(409);
        expect((res.json() as { detail: string }).detail).toBe('Only a waiting or done run can be kept');
        expect(t.temporal.calls).toHaveLength(0);
      },
    );

    it('is a 409 while the session is ending and sends nothing', async () => {
      const run = await waiting(idB, { sessionEndingAt: new Date() });
      t.temporal.reset();
      const res = await keep(run.id, memberB);
      expect(res.statusCode).toBe(409);
      expect((res.json() as { detail: string }).detail).toBe('The session is already ending');
      expect(t.temporal.calls).toHaveLength(0);
    });

    it.each([
      [
        'was already used twice',
        failWith('NotKeepable', 'Keep session was already used twice in a row'),
        'Keep session was already used twice in a row',
      ],
      [
        'predates the feature',
        failWith('NotKeepable', 'This run started before Keep session was available'),
        'This run started before Keep session was available',
      ],
      ['is gone', () => new WorkflowNotFoundError('gone', '', undefined), 'Run is no longer active'],
      ['completed mid-update', failWith('AcceptedUpdateCompletedWorkflow', 'completed'), 'Run is no longer active'],
    ])('is a 409 when the workflow %s', async (_name, failure, detail) => {
      const run = await waiting(idB);
      t.temporal.reset();
      t.temporal.updateFailure = failure;
      const res = await keep(run.id, memberB);
      expect(res.statusCode).toBe(409);
      expect((res.json() as { detail: string }).detail).toBe(detail);
    });

    it('does not hide any other workflow failure as a 409', async () => {
      const run = await waiting(idB);
      t.temporal.reset();
      t.temporal.updateFailure = () => new Error('temporal is down');
      expect((await keep(run.id, memberB)).statusCode).toBe(500);
    });

    it('keeps timeoutSeconds at the original limit after two extensions', async () => {
      const run = await waiting(idB);
      const before = (await get(`/api/runs/${run.id}`)).json() as RunDto;
      t.temporal.reset();
      expect((await keep(run.id, memberB)).statusCode).toBe(202);
      expect((await keep(run.id, memberB)).statusCode).toBe(202);
      // The workflow records the presses on the row; the fake client does not run it.
      await withOrg(t.db, orgId, (tx) => tx.update(runs).set({ sessionExtensionsUsed: 2 }).where(eq(runs.id, run.id)));
      expect((await get(`/api/runs/${run.id}`)).json()).toMatchObject({
        timeoutSeconds: before.timeoutSeconds,
        sessionExtensionsLeft: 0,
      });
    });
  });

  describe('poll now (BR-68)', () => {
    let pollingId: string;
    let pollMember: string;
    let pollViewer: string;

    beforeAll(async () => {
      const res = await t.app.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { cookie: alice },
        payload: { triggerMode: 'polling', codeTriggerMode: 'polling' },
      });
      if (res.statusCode !== 201) throw new Error(`polling project create failed: ${res.body}`);
      pollingId = (res.json() as { id: string }).id;
      // BR-22: a new project has no sides; the repository is set on its own, on a Polling side.
      const set = await t.app.inject({
        method: 'PATCH',
        url: `/api/projects/${pollingId}`,
        headers: { cookie: alice },
        payload: {
          repository: { connectionId: await installFake(t, alice, pollingId), path: 'dev/p-0' },
          codeTriggerMode: 'polling',
        },
      });
      if (set.statusCode !== 200) throw new Error(`polling project repository failed: ${set.body}`);
      const scope = { type: 'project' as const, projectIds: [pollingId] };
      pollMember = await inviteAndLogin(t, orgId, 'rbac-poll-b', 'member', scope);
      pollViewer = await inviteAndLogin(t, orgId, 'rbac-poll-v', 'viewer', scope);
    });

    it('lets a member poll now (202, the schedule trigger is recorded) and refuses a viewer with 403', async () => {
      t.temporal.reset();
      expect((await post(`/api/projects/${pollingId}/connection/poll`, pollViewer)).statusCode).toBe(403);
      expect(t.temporal.manualPollIds()).toEqual([]);
      const res = await post(`/api/projects/${pollingId}/connection/poll`, pollMember);
      expect(res.statusCode).toBe(202);
      expect(t.temporal.manualPollIds()).toEqual([`poll-now-${pollingId}`]);
    });
  });
});

describe('run usage and estimated cost', () => {
  const rates = (n: number) => ({
    provider: 'anthropic',
    modelId: 'model-a',
    inputPerMTokUsd: n,
    outputPerMTokUsd: n * 5,
    cacheReadPerMTokUsd: n / 10,
    cacheWritePerMTokUsd: n * 1.25,
    cacheWriteLongPerMTokUsd: n * 2,
  });
  const usageOf = async (runId: string, cookie = alice): Promise<RunUsageDetail | null> =>
    (expectContract('runs.get', await get(`/api/runs/${runId}`, cookie)) as RunDto).usage;
  const byNumberUsage = async (pid: string, number: number): Promise<RunUsageDetail | null> =>
    (expectContract('runs.byNumber', await get(`/api/projects/${pid}/runs/${number}`)) as RunDto).usage;
  const unpriced = (over: Partial<UsageInsert> = {}): UsageInsert =>
    makeUsageEntry({
      priceInput: null,
      priceOutput: null,
      priceCacheRead: null,
      priceCacheWrite: null,
      priceCacheWriteLong: null,
      priceAsOf: null,
      priceSource: null,
      ...over,
    });
  const tokensOnly = { outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const listUsage = async (pid = projectId): Promise<Map<string, RunUsageSummary | null>> =>
    new Map(
      (expectContract('runs.list', await listRuns('', pid)) as RunListResponse).items.map((r) => [r.id, r.usage]),
    );
  const agentOfProject = async (pid: string): Promise<string> => {
    const id = (
      await withOrg(t.db, orgId, (tx) =>
        tx.select({ id: agents.id }).from(agents).where(eq(agents.projectId, pid)).limit(1),
      )
    )[0]?.id;
    if (!id) throw new Error('no agent');
    return id;
  };
  const newProjectId = async (): Promise<string> =>
    (await makeProject(t, alice, await installFake(t, alice))).projectId;

  it('BR-5: no rows is usage null on get, byNumber and list; zero counters on a priced row cost 0', async () => {
    const pid = await newProjectId();
    const r = await insertRun({}, pid);
    expect(await usageOf(r.id)).toBeNull();
    expect(await byNumberUsage(pid, r.number)).toBeNull();
    expect((await listUsage(pid)).get(r.id)).toBeNull();

    const z = await insertRun({}, pid);
    await insertUsage(t.db, orgId, z.id, [makeUsageEntry({ inputTokens: 0, ...tokensOnly })]);
    expect(await usageOf(z.id)).toMatchObject({ totalTokens: 0, estimatedCostUsd: 0, partial: false });
  });

  it('BR-1 / BR-12: list items and stats.idleRun carry the summary only', async () => {
    const pid = await newProjectId();
    const r = await insertRun({ status: 'idle' }, pid);
    await insertUsage(t.db, orgId, r.id, [makeUsageEntry()]);
    const item = (await listUsage(pid)).get(r.id);
    expect(item).toMatchObject({ totalTokens: 1800 });
    for (const k of ['models', 'priceAsOfEarliest', 'priceAsOfLatest', 'priceSource']) {
      expect(item).not.toHaveProperty(k);
    }
    const stats = expectContract(
      'runs.stats',
      await get(`/api/projects/${pid}/runs/stats?since=2020-01-01T00:00:00.000Z`),
    ) as RunStatsDto;
    expect(stats.idleRun?.usage).toMatchObject({ totalTokens: 1800 });
    expect(stats.idleRun?.usage).not.toHaveProperty('models');
  });

  it('BR-2: the split sums to totalTokens on both single-run reads; cache write long folds into cache write', async () => {
    const pid = await newProjectId();
    const r = await insertRun({}, pid);
    await insertUsage(t.db, orgId, r.id, [makeUsageEntry({ cacheWriteTokens: 100, cacheWriteLongTokens: 50 })]);
    for (const u of [await usageOf(r.id), await byNumberUsage(pid, r.number)]) {
      expect(u?.cacheWriteTokens).toBe(150);
      expect(u?.totalTokens).toBe(1000 + 200 + 150 + 500);
      expect(
        (u?.inputTokens ?? 0) + (u?.cacheReadTokens ?? 0) + (u?.cacheWriteTokens ?? 0) + (u?.outputTokens ?? 0),
      ).toBe(u?.totalTokens);
    }
  });

  it('BR-3: models sort by tokens desc then name, with per-model costPartial', async () => {
    const r = await insertRun();
    await insertUsage(t.db, orgId, r.id, [
      makeUsageEntry({ model: 'm-b', inputTokens: 10, ...tokensOnly }),
      makeUsageEntry({ model: 'm-a', inputTokens: 10, ...tokensOnly }),
      unpriced({ model: 'm-a', inputTokens: 5, ...tokensOnly }),
      makeUsageEntry({ model: 'm-big', inputTokens: 1000 }),
    ]);
    const u = await usageOf(r.id);
    expect(u?.models.map((m) => m.model)).toEqual(['m-big', 'm-a', 'm-b']);
    expect(u?.models.map((m) => m.costPartial)).toEqual([false, true, false]);
  });

  it('BR-6 / BR-21: an unpriced row sets partial; all unpriced gives a null cost, dates and source', async () => {
    const mixed = await insertRun();
    await insertUsage(t.db, orgId, mixed.id, [makeUsageEntry(), unpriced()]);
    const m = await usageOf(mixed.id);
    expect(m?.partial).toBe(true);
    expect(m?.estimatedCostUsd).not.toBeNull();

    const none = await insertRun();
    await insertUsage(t.db, orgId, none.id, [unpriced()]);
    expect(await usageOf(none.id)).toMatchObject({
      partial: true,
      estimatedCostUsd: null,
      priceAsOfEarliest: null,
      priceAsOfLatest: null,
      priceSource: null,
    });
  });

  it('BR-11 / P2: rows under two rate sets cost id1 at v1 plus id2 at v2', async () => {
    const r = await insertRun();
    const t1 = new Date('2026-01-01T12:00:00Z');
    const t2 = new Date('2026-02-01T12:00:00Z');
    await insertUsage(t.db, orgId, r.id, [
      makeUsageEntry({ inputTokens: 1_000_000, ...tokensOnly }),
      makeUsageEntry({ inputTokens: 1_000_000, ...tokensOnly, priceInput: '4', priceAsOf: t2 }),
    ]);
    const u = await usageOf(r.id);
    expect(u?.estimatedCostUsd).toBeCloseTo((1_000_000 * 3) / 1e6 + (1_000_000 * 4) / 1e6, 9);
    expect(u?.priceAsOfEarliest).toBe(t1.toISOString());
    expect(u?.priceAsOfLatest).toBe(t2.toISOString());
  });

  it('P1 / BR-18: a newer current price version leaves the stored cost and dates unchanged', async () => {
    const r = await insertRun();
    await insertUsage(t.db, orgId, r.id, [makeUsageEntry()]);
    const before = await usageOf(r.id);
    expect(before?.estimatedCostUsd).toBeGreaterThan(0);
    const { records } = validateSourceRecords([rates(30)]);
    await writePriceVersion(t.db, { source: 'fake', records, now: new Date('2026-03-01T00:00:00Z') });
    expect(await usageOf(r.id)).toEqual(before);
    expect(await byNumberUsage(projectId, r.number)).toEqual(before);
    expect((await listUsage()).get(r.id)?.estimatedCostUsd).toBe(before?.estimatedCostUsd);
  });

  it('P5: the same cost and dates after the price tables are truncated and the agent deleted', async () => {
    const pid = await newProjectId();
    const agentId = await agentOfProject(pid);
    const r = await insertRun({ agentId }, pid);
    await insertUsage(t.db, orgId, r.id, [makeUsageEntry()]);
    const before = await usageOf(r.id);
    expect(before?.estimatedCostUsd).toBeGreaterThan(0);
    const owner = new pg.Pool({ connectionString: t.pg.ownerUrl, max: 1 });
    try {
      // a plain truncate would also empty the usage rows that reference a version, so delete (the reference is set null)
      await owner.query('delete from model_prices');
      await owner.query('delete from model_price_versions');
      await owner.query('delete from agents where id = $1', [agentId]);
    } finally {
      await owner.end();
    }
    expect(await usageOf(r.id)).toEqual(before);
    expect((await listUsage(pid)).get(r.id)?.estimatedCostUsd).toBe(before?.estimatedCostUsd);
  });

  it('BR-14: the same rows give the same estimate on an oauth_token and an api_key agent', async () => {
    const costs: Array<number | null | undefined> = [];
    for (const credentialType of ['oauth_token', 'api_key']) {
      const pid = await newProjectId();
      const agentId = await agentOfProject(pid);
      await withOrg(t.db, orgId, (tx) =>
        tx
          .update(agents)
          .set({ credentialSecretName: `org-x-${credentialType}`, credentialType })
          .where(eq(agents.id, agentId)),
      );
      const r = await insertRun({ agentId }, pid);
      await insertUsage(t.db, orgId, r.id, [makeUsageEntry()]);
      costs.push((await usageOf(r.id))?.estimatedCostUsd);
    }
    expect(typeof costs[0]).toBe('number');
    expect(costs[0]).toBe(costs[1]);
  });

  it('BR-15: 20000 entries are partial', async () => {
    const r = await insertRun();
    await insertManyUsage(t.db, orgId, r.id, 20000);
    expect(await usageOf(r.id)).toMatchObject({ partial: true });
  });

  it('Review Focus 1: 30 rows of 100,000,000 output tokens sum to 3,000,000,000 as a number', async () => {
    const r = await insertRun();
    await insertUsage(
      t.db,
      orgId,
      r.id,
      Array.from({ length: 30 }, () => makeUsageEntry({ outputTokens: 100_000_000 })),
    );
    const u = await usageOf(r.id);
    expect(u?.outputTokens).toBe(3_000_000_000);
    expect(typeof u?.outputTokens).toBe('number');
  });

  it('Review Focus 2: price dates are ISO strings with a zone', async () => {
    const r = await insertRun();
    await insertUsage(t.db, orgId, r.id, [makeUsageEntry()]);
    const u = await usageOf(r.id);
    for (const d of [u?.priceAsOfEarliest, u?.priceAsOfLatest]) {
      expect(typeof d).toBe('string');
      expect(new Date(d ?? '').toISOString()).toBe('2026-01-01T12:00:00.000Z');
      expect(d).toMatch(/(Z|[+-]\d{2}:\d{2})$/);
    }
  });

  it('grouped read: usageFor runs one select for 1 run id and for 20', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      const r = await insertRun();
      await insertUsage(t.db, orgId, r.id, [makeUsageEntry(), makeUsageEntry({ model: 'm-x' })]);
      ids.push(r.id);
    }
    for (const subset of [ids.slice(0, 1), ids]) {
      await withOrg(t.db, orgId, async (tx) => {
        const spy = vi.spyOn(tx, 'select');
        const out = await usageFor(tx, subset);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(out.size).toBe(subset.length);
      });
    }
  });

  it('BR-10: another org gets 404 on a usage-bearing run and none of its usage in its list', async () => {
    const r = await insertRun();
    await insertUsage(t.db, orgId, r.id, [makeUsageEntry()]);
    expect((await get(`/api/runs/${r.id}`, bob)).statusCode).toBe(404);
    const list = await listRuns('', projectId, bob);
    expect(list.statusCode).toBe(404);
    expect(list.body).not.toContain('totalTokens');
  });
});

describe('run runner', () => {
  it('BR-44: runner is null for a run from before the upgrade', async () => {
    const r = await insertRun({ runnerId: null, runnerName: null });
    expect(expectContract('runs.get', await get(`/api/runs/${r.id}`))).toMatchObject({ runner: null });
    const list = expectContract('runs.list', await listRuns('')) as RunListResponse;
    expect(list.items.find((i) => i.id === r.id)?.runner).toBeNull();
  });

  it('BR-39: runner is { id, name } while the runner exists, and keeps the name the run started with after a rename', async () => {
    const runner = await createRunner(t, alice, projectId, { name: 'run-runner' });
    const r = await insertRun({ runnerId: runner.id, runnerName: 'run-runner' });
    expect(expectContract('runs.get', await get(`/api/runs/${r.id}`))).toMatchObject({
      runner: { id: runner.id, name: 'run-runner', size: null },
    });
    await t.app.inject({
      method: 'PATCH',
      url: `/api/runners/${runner.id}`,
      headers: { cookie: alice },
      payload: { name: 'run-runner-2' },
    });
    expect(expectContract('runs.get', await get(`/api/runs/${r.id}`))).toMatchObject({
      runner: { id: runner.id, name: 'run-runner', size: null },
    });
    const list = expectContract('runs.list', await listRuns('')) as RunListResponse;
    expect(list.items.find((i) => i.id === r.id)?.runner).toEqual({ id: runner.id, name: 'run-runner', size: null });
  });

  it('runner carries the size recorded on the run, kept after the runner is resized', async () => {
    const runner = await createRunner(t, alice, projectId, { name: 'run-runner-size' });
    const size = { cpuMillicores: 2000, memoryMiB: 4096 };
    const r = await insertRun({ runnerId: runner.id, runnerName: 'run-runner-size', runnerSize: size });
    await withOrg(t.db, orgId, (tx) =>
      tx
        .update(runners)
        .set({ size: { cpuMillicores: 500, memoryMiB: 512 } })
        .where(eq(runners.id, runner.id)),
    );
    expect(expectContract('runs.get', await get(`/api/runs/${r.id}`))).toMatchObject({
      runner: { id: runner.id, name: 'run-runner-size', size },
    });
  });

  it('BR-44: runner is { id: null, name } with the queue-time name once the runner is deleted', async () => {
    const runner = await createRunner(t, alice, projectId, { name: 'run-runner-del' });
    const r = await insertRun({ runnerId: runner.id, runnerName: 'run-runner-del' });
    await withOrg(t.db, orgId, (tx) => tx.delete(runners).where(eq(runners.id, runner.id)));
    expect(expectContract('runs.get', await get(`/api/runs/${r.id}`))).toMatchObject({
      runner: { id: null, name: 'run-runner-del', size: null },
    });
  });

  describe('runnerMaxConcurrentRuns (slots at the size of the run own runner)', () => {
    /** Project and org maximum for cpu and memory, as the resources screen sets them. */
    async function setMaximum(pid: string, cpu: number, memory: number): Promise<void> {
      for (const [dimension, maximum] of [
        ['cpu', cpu],
        ['memory', memory],
      ] as const) {
        await t.db.pool.query(
          `insert into platform_org_allocations (target_org_id, dimension, guaranteed, maximum)
           values ($1, $2, 0, $3)
           on conflict (target_org_id, dimension) do update set maximum = excluded.maximum`,
          [orgId, dimension, maximum * 4],
        );
        await withOrg(t.db, orgId, (tx) =>
          tx.execute(sql`insert into resource_allocations (org_id, project_id, dimension, guaranteed, maximum)
            values (${orgId}, ${pid}, ${dimension}, 0, ${maximum})
            on conflict (org_id, project_id, dimension) do update set maximum = excluded.maximum`),
        );
      }
    }

    /** A project with maximum 4000 mC / 8192 MiB and three runners: default 8 slots, A 4, B 2. */
    async function sizedProject() {
      const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
      await setMaximum(pid, 4000, 8192);
      const def = await defaultRunnerId(t, orgId, pid);
      const a = await createRunner(t, alice, pid, { name: 'slots-a' });
      const b = await createRunner(t, alice, pid, { name: 'slots-b' });
      for (const [id, size] of [
        [def, { cpuMillicores: 500, memoryMiB: 1024 }],
        [a.id, { cpuMillicores: 1000, memoryMiB: 2048 }],
        [b.id, { cpuMillicores: 2000, memoryMiB: 2048 }],
      ] as const)
        expect((await putRunnerSize(t, alice, id, size)).statusCode).toBe(200);
      const runA = await insertRun({ runnerId: a.id, runnerName: 'slots-a' }, pid);
      const runB = await insertRun({ runnerId: b.id, runnerName: 'slots-b' }, pid);
      return { pid, b, runA, runB };
    }

    const slotsOf = async (pid: string, runId: string) => {
      const one = expectContract('runs.get', await get(`/api/runs/${runId}`)) as RunDto;
      const list = expectContract('runs.list', await listRuns('', pid)) as RunListResponse;
      expect(list.items.find((i) => i.id === runId)?.runnerMaxConcurrentRuns).toBe(one.runnerMaxConcurrentRuns);
      return one.runnerMaxConcurrentRuns;
    };

    it('two runners of different sizes in one project give each run its own count, in get and in the list', async () => {
      const { pid, runA, runB } = await sizedProject();
      expect(await slotsOf(pid, runA.id)).toBe(4);
      expect(await slotsOf(pid, runB.id)).toBe(2);
    });

    it('a deleted runner falls back to the default runner count', async () => {
      const { pid, b, runB } = await sizedProject();
      await withOrg(t.db, orgId, (tx) => tx.delete(runners).where(eq(runners.id, b.id)));
      expect(await slotsOf(pid, runB.id)).toBe(8);
    });

    it('a run with no runner has a null count', async () => {
      const { pid } = await sizedProject();
      const r = await insertRun({ runnerId: null, runnerName: null }, pid);
      expect(await slotsOf(pid, r.id)).toBeNull();
    });

    it('a lower project Maximum lowers every runner count', async () => {
      const { pid, runA, runB } = await sizedProject();
      await setMaximum(pid, 2000, 4096);
      expect(await slotsOf(pid, runA.id)).toBe(2);
      expect(await slotsOf(pid, runB.id)).toBe(1);
    });

    it('stats.idleRun carries the count of the idle run own runner, not the default runner count', async () => {
      const { pid, b } = await sizedProject();
      await insertRun({ status: 'idle', runnerId: b.id, runnerName: 'slots-b' }, pid);
      const res = expectContract(
        'runs.stats',
        await get(`/api/projects/${pid}/runs/stats?since=2026-01-01T00:00:00Z`),
      ) as RunStatsDto;
      expect(res.idleRun?.runnerMaxConcurrentRuns).toBe(2);
    });
  });
});

describe('blocked sites', () => {
  const START = Date.parse('2026-01-01T00:00:00.000Z');
  const hostOf = (i: number) => `site-${String(i).padStart(3, '0')}.example.com`;
  const sitesUrl = (runId: string, query = '') => `/api/runs/${runId}/blocked-sites${query}`;
  const sitesOf = async (runId: string, query = '', cookie = alice) =>
    expectContract('runs.blockedSites', await get(sitesUrl(runId, query), cookie)) as BlockedSitePage;

  interface SeededSite {
    host: string;
    at: number;
    kind?: 'site' | 'path';
    project?: string;
    profileKinds?: Record<string, string>;
  }
  const addSites = (runId: string, sites: SeededSite[]) =>
    withOrg(t.db, orgId, (tx) =>
      tx.insert(runBlockedSites).values(
        sites.map((s) => ({
          orgId,
          projectId: s.project ?? projectId,
          runId,
          host: s.host,
          kind: s.kind ?? 'site',
          firstBlockedAt: new Date(START + s.at * 1000),
          profileKinds: s.profileKinds,
        })),
      ),
    );

  it('blocked sites are paged first blocked first, then by host, each once while new ones arrive', async () => {
    const run = await insertRun({ blockedSiteCount: 45 });
    // Inserted newest first, so the order of the answer is not the insertion order; sites 6 and 7 share one time.
    const at = (i: number) => (i === 7 ? 6 : i);
    await addSites(
      run.id,
      Array.from({ length: 45 }, (_, i) => 44 - i).map((i) => ({
        host: hostOf(i),
        at: at(i),
        kind: i === 0 ? ('path' as const) : ('site' as const),
      })),
    );

    const first = await sitesOf(run.id, '?pageSize=20');
    expect(first).toMatchObject({ page: 1, pageSize: 20, total: 45 });
    expect(first.items.slice(0, 2)).toEqual([
      { host: hostOf(0), kind: 'path', profiles: [] },
      { host: hostOf(1), kind: 'site', profiles: [] },
    ]);
    await addSites(run.id, [{ host: 'aaa-late.example.com', at: 100 }]);
    const second = await sitesOf(run.id, '?pageSize=20&page=2');
    const third = await sitesOf(run.id, '?pageSize=20&page=3');

    expect([first, second, third].flatMap((p) => p.items.map((s) => s.host))).toEqual([
      ...Array.from({ length: 45 }, (_, i) => hostOf(i)),
      'aaa-late.example.com',
    ]);
    expect(third.total).toBe(46);
  });

  it('blocked sites of a run with none are an empty page', async () => {
    const run = await insertRun();
    await addSites((await insertRun()).id, [{ host: 'other-run.example.com', at: 0 }]);
    expect(await sitesOf(run.id)).toEqual({ items: [], page: 1, pageSize: 20, total: 0 });
  });

  it('names the phases of each site, in profile order', async () => {
    const run = await insertRun({ blockedSiteCount: 1 });
    await addSites(run.id, [{ host: 'both.example.com', at: 0, profileKinds: { agent: 'path', setup: 'site' } }]);
    const page = await sitesOf(run.id);
    expect(page.total).toBe(1);
    expect(page.items).toEqual([
      {
        host: 'both.example.com',
        kind: 'site',
        profiles: [
          { profile: 'setup', kind: 'site' },
          { profile: 'agent', kind: 'path' },
        ],
      },
    ]);
  });

  it('a site from before profiles has none', async () => {
    const run = await insertRun();
    await addSites(run.id, [{ host: 'old.example.com', at: 0, kind: 'path', profileKinds: {} }]);
    expect((await sitesOf(run.id)).items).toEqual([{ host: 'old.example.com', kind: 'path', profiles: [] }]);
  });

  it('a stored profile it does not know is left out', async () => {
    const run = await insertRun();
    await addSites(run.id, [{ host: 'new.example.com', at: 0, profileKinds: { setup: 'site', 'post-run': 'site' } }]);
    expect((await sitesOf(run.id)).items).toEqual([
      { host: 'new.example.com', kind: 'site', profiles: [{ profile: 'setup', kind: 'site' }] },
    ]);
  });

  it('blocked sites leave out a row filed under another project than the run', async () => {
    const p2 = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const run = await insertRun();
    await addSites(run.id, [
      { host: 'mine.example.com', at: 0 },
      { host: 'other-project.example.com', at: 1, project: p2 },
    ]);
    expect(await sitesOf(run.id)).toMatchObject({ items: [{ host: 'mine.example.com' }], total: 1 });
  });

  it('blocked sites are counted on the run read and not on the run list item', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const run = await insertRun({ blockedSiteCount: 45 }, pid);
    expect(expectContract('runs.get', await get(`/api/runs/${run.id}`))).toMatchObject({ blockedSiteCount: 45 });
    const list = await listRuns('', pid);
    const items = list.json<{ items: Record<string, unknown>[] }>().items;
    expect(items).toHaveLength(1);
    expect(items[0]).not.toHaveProperty('blockedSiteCount');
  });

  describe('blocked sites access', () => {
    const host = 'secret-host.example.com';
    let p2: string;
    let runId: string;
    let p2RunId: string;

    beforeAll(async () => {
      p2 = (await makeProject(t, alice, await installFake(t, alice))).projectId;
      runId = (await insertRun()).id;
      p2RunId = (await insertRun({}, p2)).id;
      const profileKinds = { setup: 'site' };
      await addSites(runId, [{ host, at: 0, profileKinds }]);
      await addSites(p2RunId, [{ host, at: 0, project: p2, profileKinds }]);
    });

    it.each(['owner', 'admin', 'member', 'viewer'] as const)('blocked sites are answered for a %s', async (role) => {
      const scope = role === 'owner' ? { type: 'org' as const } : { type: 'project' as const, projectIds: [projectId] };
      const cookie = await inviteAndLogin(t, orgId, `blocked-${role}`, role, scope);
      expect((await sitesOf(runId, '', cookie)).items).toEqual([
        { host, kind: 'site', profiles: [{ profile: 'setup', kind: 'site' }] },
      ]);
    });

    it('blocked sites are 403 without run:read, for an unknown run id too', async () => {
      const role = await customRole(t, orgId, ['project:read']);
      const cookie = await loginWithRole(t, orgId, 'blocked-norunread', role);
      for (const id of [runId, randomUUID()]) {
        const res = await get(sitesUrl(id), cookie);
        expect(res.statusCode).toBe(403);
        expect(res.body).not.toContain(host);
        expect(res.body).not.toContain('profiles');
      }
    });

    it('blocked sites of a P2 run are 404 for an admin of P1', async () => {
      const cookie = await inviteAndLogin(t, orgId, 'blocked-p1-admin', 'admin', {
        type: 'project',
        projectIds: [projectId],
      });
      const res = await get(sitesUrl(p2RunId), cookie);
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain(host);
      expect(res.body).not.toContain('profiles');
    });

    it('blocked sites are 404 for another org and 401 signed out, naming no host', async () => {
      const other = await get(sitesUrl(runId), bob);
      expect(other.statusCode).toBe(404);
      expect(other.body).not.toContain(host);
      expect(other.body).not.toContain('profiles');
      const anonymous = await get(sitesUrl(runId), '');
      expect(anonymous.statusCode).toBe(401);
      expect(anonymous.body).not.toContain(host);
      expect(anonymous.body).not.toContain('profiles');
    });
  });
});
