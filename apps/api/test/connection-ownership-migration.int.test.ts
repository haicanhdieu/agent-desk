import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MemorySecretStore,
  connectionSecretName,
  connectionWebhookSecretName,
  type SecretStore,
} from '@agentdesk/core';
import {
  connections,
  createDb,
  organization,
  projects,
  providerUserMappings,
  runs,
  user,
  withOrg,
  type Db,
} from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import { and, eq, isNull } from 'drizzle-orm';
import { createLogger } from '../src/common/logger';
import { runBootSteps } from '../src/bootstrap';
import { copyConnectionId, runConnectionOwnershipMigration } from '../src/connections/connection-ownership-migration';

/** Wraps a store: throws on the Nth `put`, and can run a hook before a named secret is written. */
class ThrowingSecretStore implements SecretStore {
  private puts = 0;
  beforePut?: (name: string) => Promise<void>;
  constructor(
    private readonly inner: MemorySecretStore,
    private readonly failOnPut: number | null,
  ) {}
  async put(name: string, data: Record<string, string>): Promise<void> {
    this.puts += 1;
    if (this.failOnPut !== null && this.puts === this.failOnPut) throw new Error('secret store down');
    await this.beforePut?.(name);
    await this.inner.put(name, data);
  }
  get(name: string): Promise<Record<string, string> | null> {
    return this.inner.get(name);
  }
  delete(name: string): Promise<void> {
    return this.inner.delete(name);
  }
  getVersioned(name: string): ReturnType<SecretStore['getVersioned']> {
    return this.inner.getVersioned(name);
  }
  replaceIfVersion(name: string, data: Record<string, string>, version: string): Promise<'replaced' | 'conflict'> {
    return this.inner.replaceIfVersion(name, data, version);
  }
}

let server: TestPg;
let db: Db;
const log = createLogger('silent');
let seq = 0;

beforeAll(async () => {
  server = await startPg();
  // Legacy owner-less rows cannot be inserted while the BEFORE INSERT owner trigger (0065) exists; the step must handle
  // rows that were written before it. Drop the trigger on this throwaway database to seed them.
  const owner = new pg.Client({ connectionString: server.ownerUrl });
  await owner.connect();
  try {
    await owner.query('DROP TRIGGER IF EXISTS connections_require_owner_trigger ON connections');
  } finally {
    await owner.end();
  }
  db = createDb(server.appUrl);
}, 180_000);

afterAll(async () => {
  await db.close();
  await server.stop();
});

async function seedOrg(): Promise<string> {
  seq += 1;
  const id = randomUUID();
  await db.orm.insert(organization).values({ id, name: `org-${seq}`, slug: `org-${seq}-${id}`, createdAt: new Date() });
  return id;
}

async function seedUser(): Promise<string> {
  seq += 1;
  const id = `user-${seq}-${randomUUID()}`;
  await db.orm.insert(user).values({ id, name: `u${seq}`, email: `u${seq}-${id}@example.test`, handle: `h${seq}` });
  return id;
}

/** A legacy connection: no owner. */
async function seedConn(orgId: string, secrets: MemorySecretStore, o: { withSecrets?: boolean } = {}): Promise<string> {
  seq += 1;
  const id = await withOrg(db, orgId, async (tx) => {
    const [row] = await tx
      .insert(connections)
      .values({
        orgId,
        provider: 'fake',
        capabilities: { code: true, board: true },
        externalId: `ext-${seq}`,
        accountName: `acct-${seq}`,
        config: { appId: `app-${seq}` },
        status: 'active',
        webhookReason: 'unreachable',
      })
      .returning({ id: connections.id });
    if (!row) throw new Error('no row');
    return row.id;
  });
  if (o.withSecrets !== false) {
    await secrets.put(connectionSecretName(orgId, id), { privateKey: `key-${id}` });
    await secrets.put(connectionWebhookSecretName(orgId, id), { secret: `hook-${id}` });
  }
  return id;
}

async function seedProject(
  orgId: string,
  name: string,
  sides: { code?: string; board?: string },
  createdAt: Date,
): Promise<string> {
  seq += 1;
  return withOrg(db, orgId, async (tx) => {
    const [row] = await tx
      .insert(projects)
      .values({
        orgId,
        name: `${name}-${seq}`,
        repoPath: sides.code ? `repo/${seq}` : '',
        boardPath: sides.board ? `board/${seq}` : '',
        codeConnectionId: sides.code ?? null,
        boardConnectionId: sides.board ?? null,
        createdAt,
      })
      .returning({ id: projects.id });
    if (!row) throw new Error('no row');
    return row.id;
  });
}

const at = (n: number): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, n));

async function projectRow(orgId: string, id: string) {
  const [row] = await withOrg(db, orgId, (tx) => tx.select().from(projects).where(eq(projects.id, id)));
  if (!row) throw new Error('project gone');
  return row;
}

async function connRows(orgId: string) {
  return withOrg(db, orgId, (tx) => tx.select().from(connections).where(eq(connections.orgId, orgId)));
}

async function ownedBy(orgId: string, projectId: string) {
  return withOrg(db, orgId, (tx) =>
    tx
      .select()
      .from(connections)
      .where(and(eq(connections.orgId, orgId), eq(connections.ownerProjectId, projectId))),
  );
}

const deps = (secrets: SecretStore) => ({ db, secrets, log });

describe('connection ownership copy step', () => {
  it('M1: a connection used as code by P1, board by P2 and both by P3, plus repo-only and board-only projects, is repointed on each project own side only', async () => {
    const orgId = await seedOrg();
    const secrets = new MemorySecretStore();
    const c = await seedConn(orgId, secrets);
    const p1 = await seedProject(orgId, 'p1', { code: c }, at(1));
    const p2 = await seedProject(orgId, 'p2', { board: c }, at(2));
    const p3 = await seedProject(orgId, 'p3', { code: c, board: c }, at(3));
    const p4 = await seedProject(orgId, 'p4', { code: c }, at(4));
    const p5 = await seedProject(orgId, 'p5', { board: c }, at(5));

    const result = await runConnectionOwnershipMigration(deps(secrets));

    expect(result).toEqual({ copied: 5, assigned: 0, deleted: 1 });
    const r1 = await projectRow(orgId, p1);
    const r2 = await projectRow(orgId, p2);
    const r3 = await projectRow(orgId, p3);
    const r4 = await projectRow(orgId, p4);
    const r5 = await projectRow(orgId, p5);
    expect(r1.codeConnectionId).toBe(copyConnectionId(c, p1));
    expect(r1.boardConnectionId).toBeNull();
    expect(r2.codeConnectionId).toBeNull();
    expect(r2.boardConnectionId).toBe(copyConnectionId(c, p2));
    expect(r3.codeConnectionId).toBe(copyConnectionId(c, p3));
    expect(r3.boardConnectionId).toBe(copyConnectionId(c, p3));
    expect(r4.codeConnectionId).toBe(copyConnectionId(c, p4));
    expect(r5.boardConnectionId).toBe(copyConnectionId(c, p5));
    const rows = await connRows(orgId);
    expect(rows).toHaveLength(5);
    expect(rows.find((r) => r.id === c)).toBeUndefined();
    for (const [pid, id] of [
      [p1, r1.codeConnectionId],
      [p2, r2.boardConnectionId],
      [p3, r3.codeConnectionId],
      [p4, r4.codeConnectionId],
      [p5, r5.boardConnectionId],
    ] as const) {
      const row = rows.find((r) => r.id === id);
      expect(row?.ownerProjectId).toBe(pid);
      expect(row).toMatchObject({
        provider: 'fake',
        accountName: expect.stringContaining('acct-') as string,
        status: 'active',
        webhookReason: null,
        config: { appId: expect.stringContaining('app-') as string },
      });
    }
  });

  it('M1: one owned row for a project using one connection on both sides', async () => {
    const orgId = await seedOrg();
    const secrets = new MemorySecretStore();
    const c = await seedConn(orgId, secrets);
    const p1 = await seedProject(orgId, 'p1', { code: c, board: c }, at(1));
    const p2 = await seedProject(orgId, 'p2', { code: c }, at(2));
    await runConnectionOwnershipMigration(deps(secrets));
    const r1 = await projectRow(orgId, p1);
    expect(r1.codeConnectionId).toBe(r1.boardConnectionId);
    expect(await ownedBy(orgId, p1)).toHaveLength(1);
    expect(await ownedBy(orgId, p2)).toHaveLength(1);
  });

  it('M2: Secrets are copied under the new names and stay independent', async () => {
    const orgId = await seedOrg();
    const secrets = new MemorySecretStore();
    const c = await seedConn(orgId, secrets);
    const p1 = await seedProject(orgId, 'p1', { code: c }, at(1));
    const p2 = await seedProject(orgId, 'p2', { code: c }, at(2));
    await runConnectionOwnershipMigration(deps(secrets));
    const c1 = copyConnectionId(c, p1);
    const c2 = copyConnectionId(c, p2);
    expect(await secrets.get(connectionSecretName(orgId, c1))).toEqual({ privateKey: `key-${c}` });
    expect(await secrets.get(connectionWebhookSecretName(orgId, c1))).toEqual({ secret: `hook-${c}` });
    expect(await secrets.get(connectionSecretName(orgId, c2))).toEqual({ privateKey: `key-${c}` });
    expect(await secrets.get(connectionSecretName(orgId, c))).toBeNull();
    expect(await secrets.get(connectionWebhookSecretName(orgId, c))).toBeNull();
    await secrets.put(connectionSecretName(orgId, c1), { privateKey: 'replaced' });
    expect(await secrets.get(connectionSecretName(orgId, c2))).toEqual({ privateKey: `key-${c}` });
  });

  it('M2: a copy keeps the source webhook_configured_at, so a configured webhook stays ready', async () => {
    const orgId = await seedOrg();
    const secrets = new MemorySecretStore();
    const c = await seedConn(orgId, secrets);
    const configuredAt = new Date('2026-12-01T00:00:00Z');
    await withOrg(db, orgId, (tx) =>
      tx.update(connections).set({ webhookConfiguredAt: configuredAt }).where(eq(connections.id, c)),
    );
    const p1 = await seedProject(orgId, 'p1', { code: c }, at(1));
    await runConnectionOwnershipMigration(deps(secrets));
    const [copy] = await ownedBy(orgId, p1);
    expect(copy?.webhookConfiguredAt).toEqual(configuredAt);
  });

  it('M3: provider user mappings are copied per project and the old ones go with the old row', async () => {
    const orgId = await seedOrg();
    const secrets = new MemorySecretStore();
    const c = await seedConn(orgId, secrets);
    const p1 = await seedProject(orgId, 'p1', { code: c }, at(1));
    const p2 = await seedProject(orgId, 'p2', { board: c }, at(2));
    const u1 = await seedUser();
    const u2 = await seedUser();
    await withOrg(db, orgId, (tx) =>
      tx.insert(providerUserMappings).values([
        { orgId, connectionId: c, providerUserId: 'pu-1', label: 'one', userId: u1, createdBy: u1 },
        { orgId, connectionId: c, providerUserId: 'pu-2', label: 'two', userId: u2, createdBy: u1 },
      ]),
    );
    await runConnectionOwnershipMigration(deps(secrets));
    for (const p of [p1, p2]) {
      const rows = await withOrg(db, orgId, (tx) =>
        tx
          .select()
          .from(providerUserMappings)
          .where(eq(providerUserMappings.connectionId, copyConnectionId(c, p))),
      );
      expect(rows.map((r) => [r.providerUserId, r.label, r.userId, r.createdBy]).sort()).toEqual([
        ['pu-1', 'one', u1, u1],
        ['pu-2', 'two', u2, u1],
      ]);
    }
    const old = await withOrg(db, orgId, (tx) =>
      tx.select().from(providerUserMappings).where(eq(providerUserMappings.connectionId, c)),
    );
    expect(old).toEqual([]);
  });

  it('M4: a connection linked by one project is assigned in place', async () => {
    const orgId = await seedOrg();
    const secrets = new MemorySecretStore();
    const c = await seedConn(orgId, secrets);
    const p = await seedProject(orgId, 'p', { code: c, board: c }, at(1));
    const result = await runConnectionOwnershipMigration(deps(secrets));
    expect(result).toEqual({ copied: 0, assigned: 1, deleted: 0 });
    const row = await projectRow(orgId, p);
    expect(row.codeConnectionId).toBe(c);
    expect((await ownedBy(orgId, p)).map((r) => r.id)).toEqual([c]);
    expect(await secrets.get(connectionSecretName(orgId, c))).not.toBeNull();
  });

  it('M5: an unlinked connection is deleted with its Secrets', async () => {
    const orgId = await seedOrg();
    const secrets = new MemorySecretStore();
    const c = await seedConn(orgId, secrets);
    const result = await runConnectionOwnershipMigration(deps(secrets));
    expect(result).toEqual({ copied: 0, assigned: 0, deleted: 1 });
    expect(await connRows(orgId)).toEqual([]);
    expect(secrets.names()).toEqual([]);
    expect(await secrets.get(connectionSecretName(orgId, c))).toBeNull();
  });

  it('M6: a second run changes nothing', async () => {
    const orgId = await seedOrg();
    const secrets = new MemorySecretStore();
    const c = await seedConn(orgId, secrets);
    await seedProject(orgId, 'p1', { code: c }, at(1));
    await seedProject(orgId, 'p2', { board: c }, at(2));
    await runConnectionOwnershipMigration(deps(secrets));
    const before = { conns: await connRows(orgId), names: secrets.names().sort() };
    const again = await runConnectionOwnershipMigration(deps(secrets));
    expect(again).toEqual({ copied: 0, assigned: 0, deleted: 0 });
    expect(await connRows(orgId)).toEqual(before.conns);
    expect(secrets.names().sort()).toEqual(before.names);
  });

  it('M7: a Secret write failure aborts with the old row and unprocessed links intact; a re-run reuses the deterministic id', async () => {
    const orgId = await seedOrg();
    const memory = new MemorySecretStore();
    const c = await seedConn(orgId, memory);
    const p1 = await seedProject(orgId, 'p1', { code: c }, at(1));
    const p2 = await seedProject(orgId, 'p2', { code: c }, at(2));
    const p3 = await seedProject(orgId, 'p3', { board: c }, at(3));

    // P1 writes two Secrets (puts 1 and 2); the third put, for P2, fails.
    await expect(runConnectionOwnershipMigration(deps(new ThrowingSecretStore(memory, 3)))).rejects.toThrow(
      'secret store down',
    );
    expect(await connRows(orgId).then((rows) => rows.some((r) => r.id === c))).toBe(true);
    expect((await projectRow(orgId, p2)).codeConnectionId).toBe(c);
    expect((await projectRow(orgId, p3)).boardConnectionId).toBe(c);
    expect(await memory.get(connectionSecretName(orgId, c))).not.toBeNull();
    const firstCopy = (await projectRow(orgId, p1)).codeConnectionId;
    expect(firstCopy).toBe(copyConnectionId(c, p1));

    const result = await runConnectionOwnershipMigration(deps(memory));
    expect(result.deleted).toBe(1);
    expect((await projectRow(orgId, p1)).codeConnectionId).toBe(firstCopy);
    expect((await ownedBy(orgId, p1)).map((r) => r.id)).toEqual([firstCopy]);
    expect((await projectRow(orgId, p2)).codeConnectionId).toBe(copyConnectionId(c, p2));
    expect((await projectRow(orgId, p3)).boardConnectionId).toBe(copyConnectionId(c, p3));
    expect(await memory.get(connectionSecretName(orgId, c))).toBeNull();
  });

  it('a source Secret that is missing is copied as nothing and logged; the copy still exists', async () => {
    const orgId = await seedOrg();
    const secrets = new MemorySecretStore();
    const c = await seedConn(orgId, secrets, { withSecrets: false });
    const p1 = await seedProject(orgId, 'p1', { code: c }, at(1));
    const p2 = await seedProject(orgId, 'p2', { code: c }, at(2));
    await runConnectionOwnershipMigration(deps(secrets));
    expect(secrets.names()).toEqual([]);
    expect((await ownedBy(orgId, p1)).map((r) => r.id)).toEqual([copyConnectionId(c, p1)]);
    expect((await ownedBy(orgId, p2)).map((r) => r.id)).toEqual([copyConnectionId(c, p2)]);
  });

  it('M8: other orgs are processed on their own and an already owned connection is untouched', async () => {
    const orgA = await seedOrg();
    const orgB = await seedOrg();
    const secrets = new MemorySecretStore();
    const ca = await seedConn(orgA, secrets);
    const cb = await seedConn(orgB, secrets);
    const pa1 = await seedProject(orgA, 'a1', { code: ca }, at(1));
    const pa2 = await seedProject(orgA, 'a2', { code: ca }, at(2));
    const pb1 = await seedProject(orgB, 'b1', { code: cb }, at(1));
    // An org-B connection that already has an owner.
    const owned = await withOrg(db, orgB, async (tx) => {
      const [row] = await tx
        .insert(connections)
        .values({
          orgId: orgB,
          provider: 'fake',
          capabilities: { code: true, board: true },
          externalId: 'already-owned',
          accountName: 'owned',
          ownerProjectId: pb1,
        })
        .returning({ id: connections.id });
      if (!row) throw new Error('no row');
      return row.id;
    });
    await secrets.put(connectionSecretName(orgB, owned), { privateKey: 'stay' });

    await runConnectionOwnershipMigration(deps(secrets));

    const a = await connRows(orgA);
    expect(a.map((r) => r.ownerProjectId).sort()).toEqual([pa1, pa2].sort());
    expect(a.every((r) => r.orgId === orgA)).toBe(true);
    const b = await connRows(orgB);
    expect(b.map((r) => r.id).sort()).toEqual([owned, cb].sort());
    expect(b.find((r) => r.id === owned)?.ownerProjectId).toBe(pb1);
    expect(await secrets.get(connectionSecretName(orgB, owned))).toEqual({ privateKey: 'stay' });
    // Without the tenant set, RLS shows the app role nothing of either org.
    const bare = await db.orm.select().from(connections);
    expect(bare).toEqual([]);
  });

  it('M10: run history is unchanged', async () => {
    const orgId = await seedOrg();
    const secrets = new MemorySecretStore();
    const c = await seedConn(orgId, secrets);
    const p1 = await seedProject(orgId, 'p1', { code: c }, at(1));
    await seedProject(orgId, 'p2', { code: c }, at(2));
    await withOrg(db, orgId, (tx) =>
      tx.insert(runs).values({
        orgId,
        projectId: p1,
        command: '/run',
        ticketRef: '#1',
        ticketKind: 'issue',
        checkoutRef: 'main',
        triggerSource: 'manual',
      }),
    );
    const before = await withOrg(db, orgId, (tx) => tx.select().from(runs).where(eq(runs.projectId, p1)));
    await runConnectionOwnershipMigration(deps(secrets));
    const after = await withOrg(db, orgId, (tx) => tx.select().from(runs).where(eq(runs.projectId, p1)));
    expect(after).toEqual(before);
    expect(after).toHaveLength(1);
  });

  it('M11: two replicas starting together run the step once', async () => {
    const orgId = await seedOrg();
    const secrets = new MemorySecretStore();
    const c = await seedConn(orgId, secrets);
    await seedProject(orgId, 'p1', { code: c }, at(1));
    await seedProject(orgId, 'p2', { code: c }, at(2));
    await seedProject(orgId, 'p3', { board: c }, at(3));
    const second = createDb(server.appUrl);
    try {
      const results = await Promise.all([
        runConnectionOwnershipMigration(deps(secrets)),
        runConnectionOwnershipMigration({ db: second, secrets, log }),
      ]);
      expect(results.reduce((n, r) => n + r.copied, 0)).toBe(3);
      expect(results.reduce((n, r) => n + r.deleted, 0)).toBe(1);
      const rows = await connRows(orgId);
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.ownerProjectId !== null)).toBe(true);
    } finally {
      await second.close();
    }
  });

  it('a project deleted between listing and copy is skipped', async () => {
    const orgId = await seedOrg();
    const memory = new MemorySecretStore();
    const c = await seedConn(orgId, memory);
    const p1 = await seedProject(orgId, 'p1', { code: c }, at(1));
    const p2 = await seedProject(orgId, 'p2', { code: c }, at(2));
    const p3 = await seedProject(orgId, 'p3', { board: c }, at(3));
    const store = new ThrowingSecretStore(memory, null);
    const gone = connectionSecretName(orgId, copyConnectionId(c, p2));
    store.beforePut = async (name) => {
      if (name === gone) await withOrg(db, orgId, (tx) => tx.delete(projects).where(eq(projects.id, p2)));
    };

    await runConnectionOwnershipMigration(deps(store));

    const rows = await connRows(orgId);
    expect(rows.map((r) => r.ownerProjectId).sort()).toEqual([p1, p3].sort());
    expect(rows.some((r) => r.id === copyConnectionId(c, p2))).toBe(false);
    expect(memory.names().some((n) => n.includes(copyConnectionId(c, p2)))).toBe(false);
    expect(await memory.get(connectionSecretName(orgId, c))).toBeNull();
    const leftovers = await withOrg(db, orgId, (tx) =>
      tx
        .select()
        .from(connections)
        .where(and(eq(connections.orgId, orgId), isNull(connections.ownerProjectId))),
    );
    expect(leftovers).toEqual([]);
  });
});

describe('run repository stamp', () => {
  it('M12: a run stamped with the source connection follows its project to the copy; unstamped runs stay unstamped', async () => {
    const orgId = await seedOrg();
    const secrets = new MemorySecretStore();
    const c = await seedConn(orgId, secrets);
    const p1 = await seedProject(orgId, 'p1', { code: c }, at(1));
    const p2 = await seedProject(orgId, 'p2', { code: c }, at(2));
    const base = {
      orgId,
      command: '/run',
      ticketRef: '#1',
      ticketKind: 'issue',
      checkoutRef: 'main',
      triggerSource: 'manual',
    };
    const [stamped1, unstamped1, stamped2] = await withOrg(db, orgId, (tx) =>
      tx
        .insert(runs)
        .values([
          { ...base, projectId: p1, codeConnectionId: c, repoPath: 'org/one' },
          { ...base, projectId: p1 },
          { ...base, projectId: p2, codeConnectionId: c, repoPath: 'org/two' },
        ])
        .returning({ id: runs.id }),
    );
    if (!stamped1 || !unstamped1 || !stamped2) throw new Error('no rows');

    await runConnectionOwnershipMigration(deps(secrets));

    const rows = await withOrg(db, orgId, (tx) => tx.select().from(runs));
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(stamped1.id)).toMatchObject({ codeConnectionId: copyConnectionId(c, p1), repoPath: 'org/one' });
    expect(byId.get(stamped2.id)).toMatchObject({ codeConnectionId: copyConnectionId(c, p2), repoPath: 'org/two' });
    expect(byId.get(unstamped1.id)).toMatchObject({ codeConnectionId: null, repoPath: null });
  });
});

describe('runBootSteps', () => {
  it('M12: resolves only when the step ends, and rejects when the step throws', async () => {
    const stubDb = {} as Db;
    const stubSecrets = new MemorySecretStore();
    const app = {
      get: (token: unknown): unknown =>
        typeof token === 'symbol' && token.description === 'DB' ? stubDb : stubSecrets,
    };
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let settled = false;
    const boot = runBootSteps(app, log, () => gate).then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    release();
    await boot;
    expect(settled).toBe(true);

    await expect(runBootSteps(app, log, () => Promise.reject(new Error('copy failed')))).rejects.toThrow('copy failed');
  });
});
