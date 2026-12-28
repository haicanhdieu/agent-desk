import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NetworkProfile, type RunnerNetworkAccess } from '@agentdesk/contracts';
import { createDb, projects, runnerNetworkProfiles, runners, withOrg, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import {
  NEW_RUNNER_NETWORK,
  NO_NETWORK,
  firstSaveRows,
  hasNetworkProfileRows,
  readNetworkProfiles,
  type OldNetworkColumns,
} from '../../src';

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

const FULL: OldNetworkColumns = { networkLevel: 'full', allowedRules: [], allowPackageManagers: true };
const LIMITED: OldNetworkColumns = {
  networkLevel: 'limited',
  allowedRules: ['old.test'],
  allowPackageManagers: false,
};
const NONE: OldNetworkColumns = { networkLevel: 'none', allowedRules: [], allowPackageManagers: true };
const asAccess = (old: OldNetworkColumns) => ({
  level: old.networkLevel,
  allowedRules: old.allowedRules,
  allowPackageManagers: old.allowPackageManagers,
});
const SAVED: RunnerNetworkAccess = { level: 'limited', allowedRules: ['saved.test'], allowPackageManagers: true };

async function seedProject(orgId: string = randomUUID()) {
  const projectId = await withOrg(db, orgId, async (tx) => {
    const [p] = await tx
      .insert(projects)
      .values({ orgId, name: `p-${randomUUID().slice(0, 8)}`, repoPath: '' })
      .returning({ id: projects.id });
    return p!.id;
  });
  return { orgId, projectId };
}

type Project = Awaited<ReturnType<typeof seedProject>>;

/** A runner with the given columns, and a row for each profile named in `rows`. */
async function seedRunner(
  { orgId, projectId }: Project,
  old: OldNetworkColumns,
  rows: Partial<Record<NetworkProfile, RunnerNetworkAccess>> = {},
) {
  return withOrg(db, orgId, async (tx) => {
    const [r] = await tx
      .insert(runners)
      .values({
        orgId,
        projectId,
        name: `r-${randomUUID().slice(0, 8)}`,
        networkLevel: old.networkLevel === 'full' ? 'full' : old.networkLevel === 'none' ? 'none' : 'limited',
        allowedRules: old.allowedRules,
        allowPackageManagers: old.allowPackageManagers,
      })
      .returning({ id: runners.id });
    for (const profileCode of NetworkProfile.options) {
      const access = rows[profileCode];
      if (access)
        await tx.insert(runnerNetworkProfiles).values({ orgId, projectId, runnerId: r!.id, profileCode, ...access });
    }
    return { id: r!.id, ...old };
  });
}

async function readOne<P extends string = NetworkProfile>(
  s: Project,
  runner: OldNetworkColumns & { id: string },
  names?: readonly P[],
) {
  const all = await withOrg(db, s.orgId, (tx) => readNetworkProfiles(tx, s.projectId, [runner], names));
  return all.get(runner.id);
}

const countRows = async (orgId: string) =>
  (await withOrg(db, orgId, (tx) => tx.select().from(runnerNetworkProfiles))).length;

describe('readNetworkProfiles', () => {
  it('a runner with no row reads its columns for both', async () => {
    const s = await seedProject();
    for (const old of [FULL, LIMITED, NONE]) {
      expect(await readOne(s, await seedRunner(s, old))).toEqual({ setup: asAccess(old), agent: asAccess(old) });
    }
  });

  it('with one row the other profile is None, whatever the columns say', async () => {
    const s = await seedProject();
    const setupOnly = await seedRunner(s, FULL, { setup: SAVED });
    const agentOnly = await seedRunner(s, FULL, { agent: SAVED });
    expect(await readOne(s, setupOnly)).toEqual({ setup: SAVED, agent: NO_NETWORK });
    expect(await readOne(s, agentOnly)).toEqual({ setup: NO_NETWORK, agent: SAVED });
    expect(await readOne(s, agentOnly, ['setup'])).toEqual({ setup: NO_NETWORK });
  });

  it('a later profile reads None and never the columns', async () => {
    const s = await seedProject();
    const names = ['setup', 'agent', 'post-run'] as const;
    const saved = await seedRunner(s, FULL, { setup: SAVED, agent: SAVED });
    const unsaved = await seedRunner(s, FULL);
    expect(await readOne(s, saved, names)).toEqual({ setup: SAVED, agent: SAVED, 'post-run': NO_NETWORK });
    expect(await readOne(s, unsaved, names)).toEqual({
      setup: asAccess(FULL),
      agent: asAccess(FULL),
      'post-run': NO_NETWORK,
    });
    expect(await countRows(s.orgId)).toBe(2);
  });

  it('asks only for what it is given', async () => {
    const s = await seedProject();
    const runner = await seedRunner(s, FULL, { setup: SAVED, agent: SAVED });
    expect(await readOne(s, runner, ['setup'])).toStrictEqual({ setup: SAVED });
  });

  it('reads many runners in one query, of this project only', async () => {
    const s = await seedProject();
    const other = await seedProject(s.orgId);
    const first = await seedRunner(s, FULL, { setup: SAVED });
    const second = await seedRunner(s, LIMITED);
    const foreign = await seedRunner(other, FULL, { setup: SAVED, agent: SAVED });
    await withOrg(db, s.orgId, async (tx) => {
      const select = vi.spyOn(tx, 'select');
      const all = await readNetworkProfiles(tx, s.projectId, [first, second, foreign]);
      expect(select).toHaveBeenCalledTimes(1);
      expect(all.get(first.id)).toEqual({ setup: SAVED, agent: NO_NETWORK });
      expect(all.get(second.id)).toEqual({ setup: asAccess(LIMITED), agent: asAccess(LIMITED) });
      expect(all.get(foreign.id)).toEqual({ setup: asAccess(FULL), agent: asAccess(FULL) });
    });
  });
});

describe('hasNetworkProfileRows', () => {
  it('is true only for a runner of this project with a row', async () => {
    const s = await seedProject();
    const other = await seedProject(s.orgId);
    const saved = await seedRunner(s, FULL, { agent: SAVED });
    const unsaved = await seedRunner(s, FULL);
    const has = (projectId: string, id: string) =>
      withOrg(db, s.orgId, (tx) => hasNetworkProfileRows(tx, projectId, id));
    expect(await has(s.projectId, saved.id)).toBe(true);
    expect(await has(s.projectId, unsaved.id)).toBe(false);
    expect(await has(other.projectId, saved.id)).toBe(false);
  });
});

describe('the profiles that are written', () => {
  it('firstSaveRows fills setup and agent only', () => {
    expect(firstSaveRows(LIMITED, ['setup', 'agent', 'post-run'])).toStrictEqual({
      setup: asAccess(LIMITED),
      agent: asAccess(LIMITED),
    });
    expect(firstSaveRows(NONE)).toStrictEqual({ setup: asAccess(NONE), agent: asAccess(NONE) });
  });

  it('a new runner is Limited with no rules and package managers on', () => {
    expect(NEW_RUNNER_NETWORK).toEqual({ level: 'limited', allowedRules: [], allowPackageManagers: true });
  });

  it("the check's list is NetworkProfile.options", async () => {
    const result = await withOrg(db, randomUUID(), (tx) =>
      tx.execute<{ def: string }>(
        sql`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'runner_network_profiles_profile_code_check'`,
      ),
    );
    const listed = [...(result.rows[0]?.def.matchAll(/'([^']*)'/g) ?? [])].map((match) => match[1]);
    expect(listed.sort()).toEqual([...NetworkProfile.options].sort());
  });
});
