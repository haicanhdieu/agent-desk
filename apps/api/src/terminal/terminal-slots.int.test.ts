import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, withOrg, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import { TerminalSlots } from './terminal-slots';

const CAP = 4;
const LONG = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let pg: TestPg;
let dbA: Db;
let dbB: Db;
let replicaA: TerminalSlots;
let replicaB: TerminalSlots;

beforeAll(async () => {
  pg = await startPg();
  // Two pools stand for two api processes on one database.
  dbA = createDb(pg.appUrl);
  dbB = createDb(pg.appUrl);
  replicaA = new TerminalSlots(dbA);
  replicaB = new TerminalSlots(dbB);
});

afterAll(async () => {
  await pg?.stop();
});

const take = (r: TerminalSlots, org: string, key: string, ttl = LONG) =>
  r.acquire({ orgId: org, targetKey: key, connId: randomUUID(), userId: 'u1', max: CAP, ttlMs: ttl });

describe('TerminalSlots', () => {
  it('two replicas racing for one run never hand out more than the cap', async () => {
    const org = randomUUID();
    const key = `run:${randomUUID()}`;
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => take(i % 2 === 0 ? replicaA : replicaB, org, key)),
    );
    expect(results.filter(Boolean)).toHaveLength(CAP);
  });

  it('a lease that was never renewed expires after its window and frees the slot', async () => {
    const org = randomUUID();
    const key = `run:${randomUUID()}`;
    for (let i = 0; i < CAP; i += 1) expect(await take(replicaA, org, key)).toBe(true);
    expect(await take(replicaB, org, key)).toBe(false);
    // The window is the asked one, on the database clock. The time then passes in the rows, not in the test: a slow
    // machine must not let a short window end before the check above.
    const rows = await withOrg(dbA, org, (tx) =>
      tx.execute(
        sql`select distinct extract(epoch from expires_at - created_at)::float8 * 1000 as ms from terminal_leases`,
      ),
    );
    expect(rows.rows).toEqual([{ ms: LONG }]);
    await withOrg(dbA, org, (tx) =>
      tx.execute(sql`update terminal_leases set expires_at = expires_at - make_interval(secs => ${LONG / 1000 + 1})`),
    );
    expect(await take(replicaB, org, key)).toBe(true);
  });

  it('releasing a lease frees its slot at once', async () => {
    const org = randomUUID();
    const key = `run:${randomUUID()}`;
    const ids = Array.from({ length: CAP }, () => randomUUID());
    for (const connId of ids)
      expect(await replicaA.acquire({ orgId: org, targetKey: key, connId, userId: 'u1', max: CAP, ttlMs: LONG })).toBe(
        true,
      );
    expect(await take(replicaB, org, key)).toBe(false);
    await replicaA.release(org, ids[0] ?? '');
    expect(await take(replicaB, org, key)).toBe(true);
  });

  it('a renewed lease keeps its slot past the original window', async () => {
    const org = randomUUID();
    const key = `run:${randomUUID()}`;
    const kept = randomUUID();
    expect(await replicaA.acquire({ orgId: org, targetKey: key, connId: kept, userId: 'u1', max: 1, ttlMs: 150 })).toBe(
      true,
    );
    await replicaA.renew(org, [kept], LONG);
    await sleep(250);
    expect(
      await replicaB.acquire({ orgId: org, targetKey: key, connId: randomUUID(), userId: 'u2', max: 1, ttlMs: LONG }),
    ).toBe(false);
  });

  it('another run, and the same key in another org, have their own slots', async () => {
    const orgA = randomUUID();
    const orgB = randomUUID();
    const key = `run:${randomUUID()}`;
    for (let i = 0; i < CAP; i += 1) await take(replicaA, orgA, key);
    expect(await take(replicaA, orgA, key)).toBe(false);
    expect(await take(replicaA, orgA, `run:${randomUUID()}`)).toBe(true);
    expect(await take(replicaA, orgB, key)).toBe(true);
  });

  it('rows are visible only inside their org (forced row level security)', async () => {
    const orgA = randomUUID();
    const orgB = randomUUID();
    await take(replicaA, orgA, `run:${randomUUID()}`);
    const seenByB = await withOrg(dbB, orgB, (tx) => tx.execute(sql`select count(*)::int as n from terminal_leases`));
    expect((seenByB.rows[0] as { n: number }).n).toBe(0);
    const seenByA = await withOrg(dbB, orgA, (tx) => tx.execute(sql`select count(*)::int as n from terminal_leases`));
    expect((seenByA.rows[0] as { n: number }).n).toBe(1);
  });
});
