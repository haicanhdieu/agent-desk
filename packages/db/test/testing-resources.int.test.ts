import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, withOrg, type Db } from '../src';
import { ensurePool, seedAllocations } from '../src/testing-resources';
import { startPg, type TestPg } from './helpers/pg';
import { ORG_A, ORG_B, seedOrg, type SeededOrg } from './helpers/seed';

let pgx: TestPg;
let db: Db;
let a: SeededOrg;
let b: SeededOrg;

beforeAll(async () => {
  pgx = await startPg();
  db = createDb(pgx.appUrl);
  a = await seedOrg(pgx.ownerUrl, ORG_A, { externalId: 'acct-1', repoPath: 'dev/demo' });
  b = await seedOrg(pgx.ownerUrl, ORG_B, { externalId: 'acct-2', repoPath: 'dev/other' });
});

afterAll(async () => {
  await db?.close();
  await pgx?.stop();
});

async function orgLines(): Promise<string[]> {
  const r = await db.orm.execute<{ line: string }>(
    sql`select target_org_id || ':' || dimension || ':' || guaranteed || ':' || maximum || ':' || version || ':' || updated_at as line
        from platform_org_allocations where target_org_id in (${a.orgId}, ${b.orgId}) order by 1`,
  );
  return r.rows.map((x) => x.line);
}

async function projectLines(orgId: string): Promise<string[]> {
  return withOrg(db, orgId, async (tx) => {
    const r = await tx.execute<{ line: string }>(
      sql`select project_id || ':' || dimension || ':' || guaranteed || ':' || maximum || ':' || updated_at as line
          from resource_allocations order by 1`,
    );
    return r.rows.map((x) => x.line);
  });
}

describe('seedAllocations', () => {
  it('gives each org and project ample limits and re-running changes nothing', async () => {
    await seedAllocations(db, { orgId: a.orgId, projectIds: [a.projectId, a.secondProjectId] });
    await seedAllocations(db, { orgId: b.orgId, projectIds: [b.projectId] });
    const orgs = await orgLines();
    const projectsA = await projectLines(a.orgId);
    const projectsB = await projectLines(b.orgId);

    expect(orgs).toHaveLength(4);
    expect(projectsA).toHaveLength(4);
    expect(projectsB).toHaveLength(2);
    for (const line of [...orgs, ...projectsA, ...projectsB]) {
      const [, dimension, guaranteed, maximum] = line.split(':');
      expect(['cpu', 'memory']).toContain(dimension);
      expect(Number(guaranteed)).toBe(0);
      expect(Number(maximum)).toBeGreaterThanOrEqual(1_000_000);
    }

    await seedAllocations(db, { orgId: a.orgId, projectIds: [a.projectId, a.secondProjectId] });
    await seedAllocations(db, { orgId: b.orgId, projectIds: [b.projectId] });
    expect(await orgLines()).toEqual(orgs);
    expect(await projectLines(a.orgId)).toEqual(projectsA);
    expect(await projectLines(b.orgId)).toEqual(projectsB);
  });
});

describe('ensurePool', () => {
  it('sets an explicit pool and keeps a value that is already set', () => {
    const env: Record<string, string | undefined> = {};
    ensurePool(env);
    expect(Number(env.RESOURCE_POOL_CPU_MILLICORES)).toBeGreaterThan(0);
    expect(Number(env.RESOURCE_POOL_MEMORY_MIB)).toBeGreaterThan(0);

    const preset: Record<string, string | undefined> = { RESOURCE_POOL_CPU_MILLICORES: '4000' };
    ensurePool(preset);
    expect(preset.RESOURCE_POOL_CPU_MILLICORES).toBe('4000');
    expect(Number(preset.RESOURCE_POOL_MEMORY_MIB)).toBeGreaterThan(0);
  });
});
