import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, projects, runnerNetworkProfiles, runners, runs, withOrg, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import { defaultRunner, intakeRunner, runRunner } from '../../src';

let pgServer: TestPg;
let db: Db;

beforeAll(async () => {
  pgServer = await startPg();
  db = createDb(pgServer.appUrl);
});
afterAll(async () => {
  await db.close();
  await pgServer.stop();
});

const SIZE = { cpuMillicores: 4000, memoryMiB: 8192 };
/** A runner nobody set up: the column defaults. */
const DEFAULT_ACCESS = { level: 'full', allowedRules: [], allowPackageManagers: true };
const LIMITED_ACCESS = { level: 'limited' as const, allowedRules: ['example.com'], allowPackageManagers: false };
const both = <T>(access: T) => ({ setup: access, agent: access });

async function seedProject() {
  const orgId = randomUUID();
  return withOrg(db, orgId, async (tx) => {
    const [p] = await tx
      .insert(projects)
      .values({ orgId, name: `p-${randomUUID().slice(0, 8)}`, repoPath: '' })
      .returning({ id: projects.id });
    const projectId = p!.id;
    const [def] = await tx
      .insert(runners)
      .values({ orgId, projectId, name: 'Default', isDefault: true })
      .returning({ id: runners.id });
    const [large] = await tx
      .insert(runners)
      .values({
        orgId,
        projectId,
        name: 'Large',
        size: SIZE,
        networkLevel: LIMITED_ACCESS.level,
        allowedRules: LIMITED_ACCESS.allowedRules,
        allowPackageManagers: LIMITED_ACCESS.allowPackageManagers,
      })
      .returning({ id: runners.id });
    return { orgId, projectId, defaultId: def!.id, largeId: large!.id };
  });
}

async function seedRun(orgId: string, projectId: string, over: Partial<typeof runs.$inferInsert> = {}) {
  return withOrg(db, orgId, async (tx) => {
    const [r] = await tx
      .insert(runs)
      .values({
        orgId,
        projectId,
        ruleName: 'r',
        checkoutRef: 'main',
        ticketRef: '1',
        ticketSide: 'board',
        ticketKind: 'issue',
        status: 'queued',
        triggerSource: 'webhook',
        ...over,
      })
      .returning({ id: runs.id });
    return r!.id;
  });
}

describe('runner resolution', () => {
  it('defaultRunner gives the default and null for a project with no runner row', async () => {
    const s = await seedProject();
    expect(await withOrg(db, s.orgId, (tx) => defaultRunner(tx, s.projectId))).toEqual({
      id: s.defaultId,
      name: 'Default',
      size: null,
      networkProfiles: both(DEFAULT_ACCESS),
    });
    const bare = randomUUID();
    const projectId = await withOrg(db, bare, async (tx) => {
      const [p] = await tx
        .insert(projects)
        .values({ orgId: bare, name: 'bare', repoPath: '' })
        .returning({ id: projects.id });
      return p!.id;
    });
    expect(await withOrg(db, bare, (tx) => defaultRunner(tx, projectId))).toBeNull();
  });

  it('intakeRunner with no runnerId gives the default', async () => {
    const s = await seedProject();
    const r = await withOrg(db, s.orgId, (tx) => intakeRunner(tx, { projectId: s.projectId, runnerId: null }));
    expect(r).toEqual({ id: s.defaultId, name: 'Default', size: null, networkProfiles: both(DEFAULT_ACCESS) });
  });

  it('intakeRunner with a runner of the project gives that runner and its size', async () => {
    const s = await seedProject();
    const r = await withOrg(db, s.orgId, (tx) => intakeRunner(tx, { projectId: s.projectId, runnerId: s.largeId }));
    expect(r).toEqual({ id: s.largeId, name: 'Large', size: SIZE, networkProfiles: both(LIMITED_ACCESS) });
  });

  it('intakeRunner with a runner of another project throws', async () => {
    const s = await seedProject();
    const other = await seedProject();
    await expect(
      withOrg(db, other.orgId, (tx) => intakeRunner(tx, { projectId: other.projectId, runnerId: s.largeId })),
    ).rejects.toThrow('no runner to run on: the rule runner is not in this project');
    await expect(
      withOrg(db, s.orgId, (tx) => intakeRunner(tx, { projectId: s.projectId, runnerId: other.largeId })),
    ).rejects.toThrow('no runner to run on: the rule runner is not in this project');
  });

  it('runRunner records the default once for a run with none, and keeps it after the default moves (N5)', async () => {
    const s = await seedProject();
    const runId = await seedRun(s.orgId, s.projectId);
    const first = await withOrg(db, s.orgId, (tx) =>
      runRunner(tx, { id: runId, projectId: s.projectId, runnerId: null, runnerName: null }),
    );
    expect(first).toEqual({ id: s.defaultId, name: 'Default', size: null, networkProfiles: both(DEFAULT_ACCESS) });
    const [row] = await withOrg(db, s.orgId, (tx) => tx.select().from(runs).where(eq(runs.id, runId)));
    expect(row).toMatchObject({ runnerId: s.defaultId, runnerName: 'Default' });

    await withOrg(db, s.orgId, async (tx) => {
      await tx.update(runners).set({ isDefault: false }).where(eq(runners.id, s.defaultId));
      await tx.update(runners).set({ isDefault: true }).where(eq(runners.id, s.largeId));
    });
    const second = await withOrg(db, s.orgId, (tx) =>
      runRunner(tx, { id: runId, projectId: s.projectId, runnerId: row!.runnerId, runnerName: row!.runnerName }),
    );
    expect(second).toEqual({ id: s.defaultId, name: 'Default', size: null, networkProfiles: both(DEFAULT_ACCESS) });
  });

  it('runRunner gives null for a run whose runner was deleted', async () => {
    const s = await seedProject();
    const runId = await seedRun(s.orgId, s.projectId, { runnerId: s.largeId, runnerName: 'Large' });
    await withOrg(db, s.orgId, (tx) => tx.delete(runners).where(eq(runners.id, s.largeId)));
    const [row] = await withOrg(db, s.orgId, (tx) => tx.select().from(runs).where(eq(runs.id, runId)));
    expect(row).toMatchObject({ runnerId: null, runnerName: 'Large' });
    const r = await withOrg(db, s.orgId, (tx) =>
      runRunner(tx, { id: runId, projectId: s.projectId, runnerId: null, runnerName: 'Large' }),
    );
    expect(r).toBeNull();
  });

  it('a picked, a default and a recorded runner carry their saved profiles', async () => {
    const s = await seedProject();
    const saved = {
      setup: { level: 'limited' as const, allowedRules: ['setup.test'], allowPackageManagers: true },
      agent: { level: 'none' as const, allowedRules: [], allowPackageManagers: false },
    };
    await withOrg(db, s.orgId, async (tx) => {
      for (const runnerId of [s.defaultId, s.largeId]) {
        for (const profileCode of ['setup', 'agent'] as const) {
          await tx
            .insert(runnerNetworkProfiles)
            .values({ orgId: s.orgId, projectId: s.projectId, runnerId, profileCode, ...saved[profileCode] });
        }
      }
    });
    const runId = await seedRun(s.orgId, s.projectId, { runnerId: s.largeId, runnerName: 'Large' });
    const found = await withOrg(db, s.orgId, async (tx) => [
      await intakeRunner(tx, { projectId: s.projectId, runnerId: s.largeId }),
      await defaultRunner(tx, s.projectId),
      await runRunner(tx, { id: runId, projectId: s.projectId, runnerId: s.largeId, runnerName: 'Large' }),
    ]);
    expect(found.map((r) => r?.networkProfiles)).toEqual([saved, saved, saved]);
  });
});
