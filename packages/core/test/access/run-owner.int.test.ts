import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connections, createDb, projects, roleAssignments, roles, runs, withOrg, type Db } from '@agentdesk/db';
import { makeProviderUserMapping, startPg, type TestPg } from '@agentdesk/db/testing';
import { copyRoleTemplates, resolveRunOwner, type RunOwnerInput } from '../../src';
import { seedClaim } from '../fixtures/bot-comment';

let pgServer: TestPg;
let db: Db;
let admin: pg.Pool;

beforeAll(async () => {
  pgServer = await startPg();
  db = createDb(pgServer.appUrl);
  const u = new URL(pgServer.adminUrl);
  u.pathname = '/agentdesk';
  admin = new pg.Pool({ connectionString: u.toString() });
}, 180_000);
afterAll(async () => {
  await admin.end();
  await db.close();
  await pgServer.stop();
});

const BOT = 'agent-desk[bot]';
const T0 = '2026-01-01T10:00:00.000Z';
const T1 = '2026-01-01T11:00:00.000Z';

interface World {
  orgId: string;
  connId: string;
  p1: string;
  p2: string;
  b: string;
  v: string;
  roleIds: Record<string, string>;
}

async function makeUser(handle: string): Promise<string> {
  const id = randomUUID();
  await admin.query(`insert into "user" (id, name, email, handle) values ($1, $2, $3, $2)`, [
    id,
    handle,
    `${handle}-${id}@example.test`,
  ]);
  return id;
}

/** An admin maps a provider user id on a connection to an Agent Desk user. */
const mapUser = (w: { orgId: string; connId: string }, userId: string, providerUserId: string) =>
  makeProviderUserMapping(db, w.orgId, { connectionId: w.connId, providerUserId, userId });

async function makeWorld(): Promise<World> {
  const orgId = randomUUID();
  const suffix = randomUUID().slice(0, 8);
  const b = await makeUser('bee');
  const v = await makeUser('vee');
  const { connId, p1, p2, roleIds } = await withOrg(db, orgId, async (tx) => {
    await copyRoleTemplates(tx, orgId);
    // The first project owns the connection: it starts side-less and takes its sides once the connection exists.
    const [first] = await tx
      .insert(projects)
      .values({ orgId, name: 'one', repoPath: '', triggerMode: 'webhook', codeTriggerMode: 'webhook' })
      .returning({ id: projects.id });
    const [conn] = await tx
      .insert(connections)
      .values({
        orgId,
        ownerProjectId: first!.id,
        provider: 'fake',
        externalId: `fake-${orgId}`,
        accountName: 'acme',
        capabilities: { code: true, board: true },
      })
      .returning({ id: connections.id });
    const sides = () => {
      const repoPath = `acme/${randomUUID()}`;
      return { repoPath, boardPath: repoPath, codeConnectionId: conn!.id, boardConnectionId: conn!.id };
    };
    await tx.update(projects).set(sides()).where(eq(projects.id, first!.id));
    const [second] = await tx
      .insert(projects)
      .values({
        orgId,
        name: 'two',
        ...sides(),
        // The tests deliver by webhook, so both sides take webhooks.
        triggerMode: 'webhook',
        codeTriggerMode: 'webhook',
      })
      .returning({ id: projects.id });
    const p1 = first!.id;
    const p2 = second!.id;
    const rows = await tx.select({ id: roles.id, key: roles.key }).from(roles);
    const roleIds = Object.fromEntries(rows.map((r) => [r.key, r.id])) as Record<string, string>;
    await tx.insert(roleAssignments).values([
      { orgId, userId: b, roleId: roleIds.member!, scopeType: 'project', projectId: p1 },
      { orgId, userId: v, roleId: roleIds.viewer!, scopeType: 'org' },
    ]);
    return { connId: conn!.id, p1, p2, roleIds };
  });
  const w = { orgId, connId, p1, p2, b, v, roleIds };
  await mapUser(w, b, `ext-b-${suffix}`);
  await mapUser(w, v, `ext-v-${suffix}`);
  return w;
}

async function addRun(
  w: World,
  o: {
    projectId: string;
    ticketRef: string;
    ownerUserId: string | null;
    startedAt: string | null;
    finishedAt?: string | null;
  },
): Promise<string> {
  return withOrg(db, w.orgId, async (tx) => {
    const [r] = await tx
      .insert(runs)
      .values({
        orgId: w.orgId,
        projectId: o.projectId,
        command: '/dev',
        ticketRef: o.ticketRef,
        ticketKind: 'issue',
        checkoutRef: 'main',
        triggerSource: 'webhook',
        ownerUserId: o.ownerUserId,
        startedAt: o.startedAt ? new Date(o.startedAt) : null,
        finishedAt: o.finishedAt ? new Date(o.finishedAt) : null,
      })
      .returning({ id: runs.id });
    return r!.id;
  });
}

type Input = Omit<RunOwnerInput, 'connectionId'>;
/** Resolves on the world's connection unless another connection id is given. */
const resolve = (w: World, input: Input, connectionId: string = w.connId) =>
  withOrg(db, w.orgId, (tx) => resolveRunOwner(tx, { ...input, connectionId }));
const human = (projectId: string, authorId: string | undefined): Input => ({
  projectId,
  botLogin: BOT,
  event: { author: 'someone', authorId, ticketRef: 'acme/app#1', commentId: 'h-1' },
});
const bot = (projectId: string, ticketRef: string, commentId: string): Input => ({
  projectId,
  botLogin: BOT,
  event: { author: BOT, authorId: 'bot-1', ticketRef, commentId },
});
const extId = async (userId: string) =>
  (
    await admin.query<{ provider_user_id: string }>(
      `select provider_user_id from provider_user_mappings where user_id = $1 order by created_at, id`,
      [userId],
    )
  ).rows[0]!.provider_user_id;

describe('resolveRunOwner: human commenter', () => {
  it('returns the linked commenter as owner when they hold run:create on the project', async () => {
    const w = await makeWorld();
    expect(await resolve(w, human(w.p1, await extId(w.b)))).toEqual({
      kind: 'owner',
      userId: w.b,
      originRunId: null,
      mappedUserId: w.b,
    });
  });

  it('ignores a linked commenter without run:create (viewer)', async () => {
    const w = await makeWorld();
    const r = await resolve(w, human(w.p1, await extId(w.v)));
    expect(r).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_not_permitted' });
  });

  it('ignores a commenter whose grant covers another project only', async () => {
    const w = await makeWorld();
    const r = await resolve(w, human(w.p2, await extId(w.b)));
    expect(r).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_not_permitted' });
  });

  it('a person mapped from two provider users is found from either', async () => {
    const w = await makeWorld();
    const second = `ext-second-${randomUUID()}`;
    await mapUser(w, w.b, second);
    for (const id of [await extId(w.b), second]) {
      expect(await resolve(w, human(w.p1, id))).toEqual({
        kind: 'owner',
        userId: w.b,
        originRunId: null,
        mappedUserId: w.b,
      });
    }
  });

  it('BR-18: a sign-in account row without a mapping does not identify the author', async () => {
    const w = await makeWorld();
    const author = `plain-${randomUUID()}`;
    await admin.query(
      `insert into account (id, account_id, provider_id, user_id, updated_at) values ($1, $2, 'fake', $3, now())`,
      [randomUUID(), author, w.b],
    );
    const r = await resolve(w, human(w.p1, author));
    expect(r).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_unlinked' });
  });

  it('BR-18: a person with run:create is not found from an account no admin mapped to them', async () => {
    const w = await makeWorld();
    const mapped = await extId(w.b);
    expect(await resolve(w, human(w.p1, mapped))).toMatchObject({ kind: 'owner', userId: w.b });
    const r = await resolve(w, human(w.p1, `${mapped}-other-account`));
    expect(r).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_unlinked' });
  });

  it('BR-11, BR-17: the same provider user id on another connection is not used', async () => {
    const w = await makeWorld();
    const other = await withOrg(db, w.orgId, async (tx) => {
      const [c] = await tx
        .insert(connections)
        .values({
          orgId: w.orgId,
          ownerProjectId: w.p1,
          provider: 'fake',
          externalId: `fake-other-${randomUUID()}`,
          accountName: 'other',
          capabilities: { code: true, board: true },
        })
        .returning({ id: connections.id });
      return c!.id;
    });
    const r = await resolve(w, human(w.p1, await extId(w.b)), other);
    expect(r).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_unlinked' });
  });

  it('BR-17: a mapping in another org is not used', async () => {
    const w = await makeWorld();
    const x = await makeWorld();
    const r = await resolve(w, human(w.p1, await extId(x.b)));
    expect(r).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_unlinked' });
  });

  it('BR-30: a mapped viewer reports the mapped user on the refusal', async () => {
    const w = await makeWorld();
    expect(await resolve(w, human(w.p1, await extId(w.v)))).toMatchObject({
      kind: 'ignored',
      outcome: 'ignored_owner_not_permitted',
      mappedUserId: w.v,
    });
  });

  it('ignores an author id nobody is linked to', async () => {
    const w = await makeWorld();
    const r = await resolve(w, human(w.p1, 'no-such-id'));
    expect(r).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_unlinked' });
  });

  it('ignores an event without an author id', async () => {
    const w = await makeWorld();
    const r = await resolve(w, human(w.p1, undefined));
    expect(r).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_unlinked' });
  });

  it('ignores an empty author id', async () => {
    const w = await makeWorld();
    const r = await resolve(w, human(w.p1, ''));
    expect(r).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_unlinked' });
  });
});

describe('resolveRunOwner: bot-written trigger', () => {
  const claim = (w: World, runId: string, commentId: string, projectId: string = w.p1) =>
    seedClaim(db, { orgId: w.orgId, projectId, runId, commentId });

  it('BR-1: the one run that claimed the comment is the origin, and its owner is the owner', async () => {
    const w = await makeWorld();
    const origin = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    await claim(w, origin, 'c1');
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toEqual({
      kind: 'owner',
      userId: w.b,
      originRunId: origin,
      claims: 1,
    });
  });

  it('BR-8: a claiming run that has finished is still the owner', async () => {
    const w = await makeWorld();
    const origin = await addRun(w, {
      projectId: w.p1,
      ticketRef: 'acme/app#1',
      ownerUserId: w.b,
      startedAt: T0,
      finishedAt: T1,
    });
    await claim(w, origin, 'c1');
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toMatchObject({
      kind: 'owner',
      userId: w.b,
      originRunId: origin,
    });
  });

  it('a comment no run claimed is unclaimed, whatever runs are live', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toEqual({ kind: 'unclaimed', claims: 0 });
  });

  // Human decision on #646: when several runs claim a comment, the latest claim wins (this replaces the old
  // "several claims are unlinked" rule, so the two former BR-6 cases are rewritten, not weakened).
  it('when two runs claim the same comment the latest claim wins', async () => {
    const w = await makeWorld();
    const first = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    const second = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#2', ownerUserId: w.v, startedAt: T0 });
    await seedClaim(db, { orgId: w.orgId, projectId: w.p1, runId: first, commentId: 'c1', createdAt: T0 });
    await seedClaim(db, { orgId: w.orgId, projectId: w.p1, runId: second, commentId: 'c1', createdAt: T1 });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toMatchObject({
      kind: 'ignored',
      outcome: 'ignored_owner_not_permitted',
      claims: 2,
    });
    const third = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#3', ownerUserId: w.b, startedAt: T0 });
    await seedClaim(db, {
      orgId: w.orgId,
      projectId: w.p1,
      runId: third,
      commentId: 'c1',
      createdAt: '2026-01-01T12:00:00.000Z',
    });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toEqual({
      kind: 'owner',
      userId: w.b,
      originRunId: third,
      claims: 3,
    });
  });

  it('an older claim does not override a newer one', async () => {
    const w = await makeWorld();
    const older = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.v, startedAt: T0 });
    const newer = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#2', ownerUserId: w.b, startedAt: T0 });
    // Inserted newest first: the order of insertion does not decide, the claim time does.
    await seedClaim(db, { orgId: w.orgId, projectId: w.p1, runId: newer, commentId: 'c1', createdAt: T1 });
    await seedClaim(db, { orgId: w.orgId, projectId: w.p1, runId: older, commentId: 'c1', createdAt: T0 });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toMatchObject({
      kind: 'owner',
      userId: w.b,
      originRunId: newer,
      claims: 2,
    });
  });

  it('two claims at the same time go to the higher run id', async () => {
    const w = await makeWorld();
    const ids = [
      await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 }),
      await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#2', ownerUserId: w.b, startedAt: T0 }),
    ].sort();
    for (const runId of ids) {
      await seedClaim(db, { orgId: w.orgId, projectId: w.p1, runId, commentId: 'c1', createdAt: T0 });
    }
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toMatchObject({ originRunId: ids[1], claims: 2 });
  });

  it('the winning claimer without an owner is unlinked', async () => {
    const w = await makeWorld();
    const older = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    const newer = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#2', ownerUserId: null, startedAt: T0 });
    await seedClaim(db, { orgId: w.orgId, projectId: w.p1, runId: older, commentId: 'c1', createdAt: T0 });
    await seedClaim(db, { orgId: w.orgId, projectId: w.p1, runId: newer, commentId: 'c1', createdAt: T1 });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toEqual({
      kind: 'ignored',
      outcome: 'ignored_owner_unlinked',
      detail: 'claiming run has no owner',
      claims: 2,
    });
  });

  it('a claim by a run of another project or org never wins over a claim in this project', async () => {
    const w = await makeWorld();
    const x = await makeWorld();
    const mine = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    const elsewhere = await addRun(w, { projectId: w.p2, ticketRef: 'acme/app#1', ownerUserId: w.v, startedAt: T0 });
    const theirs = await addRun(x, { projectId: x.p1, ticketRef: 'acme/app#1', ownerUserId: x.v, startedAt: T0 });
    await seedClaim(db, { orgId: w.orgId, projectId: w.p1, runId: mine, commentId: 'c1', createdAt: T0 });
    await seedClaim(db, { orgId: w.orgId, projectId: w.p2, runId: elsewhere, commentId: 'c1', createdAt: T1 });
    await seedClaim(db, { orgId: x.orgId, projectId: x.p1, runId: theirs, commentId: 'c1', createdAt: T1 });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toEqual({
      kind: 'owner',
      userId: w.b,
      originRunId: mine,
      claims: 1,
    });
  });

  it('a claiming run with no owner is unlinked', async () => {
    const w = await makeWorld();
    const origin = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: null, startedAt: T0 });
    await claim(w, origin, 'c1');
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toEqual({
      kind: 'ignored',
      outcome: 'ignored_owner_unlinked',
      detail: 'claiming run has no owner',
      claims: 1,
    });
  });

  describe('a multi-post claim carries the digests of the command words in its call', () => {
    const digest = (word: string) => createHash('sha256').update(word, 'utf8').digest('hex');
    const botCmd = (projectId: string, commentId: string, body: string): Input => ({
      projectId,
      botLogin: BOT,
      event: { author: BOT, authorId: 'bot-1', ticketRef: 'acme/app#1', commentId, body },
    });
    const multiClaim = (w: World, runId: string, commentId: string, words: string[], projectId: string = w.p1) =>
      seedClaim(db, { orgId: w.orgId, projectId, runId, commentId, commandDigests: words.map(digest) });

    it('a multi-post claim counts for the command whose word was in the call', async () => {
      const w = await makeWorld();
      const origin = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
      await multiClaim(w, origin, 'c1', ['dev-review']);
      expect(await resolve(w, botCmd(w.p1, 'c1', '/dev-review please look'))).toEqual({
        kind: 'owner',
        userId: w.b,
        originRunId: origin,
        claims: 1,
      });
    });

    it('a multi-post claim does not count for another command', async () => {
      const w = await makeWorld();
      const origin = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
      await multiClaim(w, origin, 'c1', ['dev-review']);
      expect(await resolve(w, botCmd(w.p1, 'c1', '/dev-build'))).toEqual({ kind: 'unclaimed', claims: 0 });
      expect(await resolve(w, botCmd(w.p1, 'c1', 'no command here'))).toEqual({ kind: 'unclaimed', claims: 0 });
    });

    it('a claim for another command does not make the comment ambiguous or win by being newer', async () => {
      const w = await makeWorld();
      const poster = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
      const reader = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#2', ownerUserId: w.v, startedAt: T0 });
      await seedClaim(db, {
        orgId: w.orgId,
        projectId: w.p1,
        runId: poster,
        commentId: 'c1',
        createdAt: T0,
        commandDigests: [digest('dev-review')],
      });
      await seedClaim(db, {
        orgId: w.orgId,
        projectId: w.p1,
        runId: reader,
        commentId: 'c1',
        createdAt: T1,
        commandDigests: [digest('other')],
      });
      expect(await resolve(w, botCmd(w.p1, 'c1', '/dev-review'))).toEqual({
        kind: 'owner',
        userId: w.b,
        originRunId: poster,
        claims: 1,
      });
    });

    it('a claim without digests still counts for any command', async () => {
      const w = await makeWorld();
      const origin = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
      await seedClaim(db, { orgId: w.orgId, projectId: w.p1, runId: origin, commentId: 'c1' });
      expect(await resolve(w, botCmd(w.p1, 'c1', '/dev-review'))).toMatchObject({ kind: 'owner', originRunId: origin });
    });

    it('a multi-post claim in another org never counts', async () => {
      const w = await makeWorld();
      const x = await makeWorld();
      const theirs = await addRun(x, { projectId: x.p1, ticketRef: 'acme/app#1', ownerUserId: x.b, startedAt: T0 });
      await multiClaim(x, theirs, 'c1', ['dev-review']);
      expect(await resolve(w, botCmd(w.p1, 'c1', '/dev-review'))).toEqual({ kind: 'unclaimed', claims: 0 });
    });

    it('a multi-post claim by a run of another project never counts', async () => {
      const w = await makeWorld();
      const elsewhere = await addRun(w, { projectId: w.p2, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
      await multiClaim(w, elsewhere, 'c1', ['dev-review'], w.p2);
      expect(await resolve(w, botCmd(w.p1, 'c1', '/dev-review'))).toEqual({ kind: 'unclaimed', claims: 0 });
    });

    it('a multi-post claimer whose owner lost run:create is not permitted', async () => {
      const w = await makeWorld();
      const origin = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.v, startedAt: T0 });
      await multiClaim(w, origin, 'c1', ['dev-review']);
      expect(await resolve(w, botCmd(w.p1, 'c1', '/dev-review'))).toMatchObject({
        kind: 'ignored',
        outcome: 'ignored_owner_not_permitted',
      });
    });
  });

  it('BR-9: a claim by a run of another project never counts', async () => {
    const w = await makeWorld();
    const elsewhere = await addRun(w, { projectId: w.p2, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    await claim(w, elsewhere, 'c1', w.p2);
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toEqual({ kind: 'unclaimed', claims: 0 });
  });

  it('BR-9: a claim in another org never counts', async () => {
    const w = await makeWorld();
    const x = await makeWorld();
    const theirs = await addRun(x, { projectId: x.p1, ticketRef: 'acme/app#1', ownerUserId: x.b, startedAt: T0 });
    await seedClaim(db, { orgId: x.orgId, projectId: x.p1, runId: theirs, commentId: 'c1' });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toEqual({ kind: 'unclaimed', claims: 0 });
  });

  it('BR-3: a claiming run whose owner lost run:create is not permitted', async () => {
    const w = await makeWorld();
    const origin = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    await claim(w, origin, 'c1');
    await withOrg(db, w.orgId, (tx) => tx.delete(roleAssignments).where(eq(roleAssignments.userId, w.b)));
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toMatchObject({
      kind: 'ignored',
      outcome: 'ignored_owner_not_permitted',
    });
  });

  it('BR-3: a claiming run owned by a viewer is not permitted', async () => {
    const w = await makeWorld();
    const origin = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.v, startedAt: T0 });
    await claim(w, origin, 'c1');
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toMatchObject({
      kind: 'ignored',
      outcome: 'ignored_owner_not_permitted',
    });
  });

  it("BR-21: another person's run live on the ticket does not change the owner: the claiming run's owner wins", async () => {
    const w = await makeWorld();
    const claimer = await addRun(w, {
      projectId: w.p1,
      ticketRef: 'acme/app#2',
      ownerUserId: w.b,
      startedAt: T0,
      finishedAt: T1,
    });
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.v, startedAt: T0 });
    await claim(w, claimer, 'c1');
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toMatchObject({
      kind: 'owner',
      userId: w.b,
      originRunId: claimer,
    });
  });

  it('BR-22: a linked issue with a run but no claim is refused', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: '208', ownerUserId: w.b, startedAt: T0 });
    expect(await resolve(w, bot(w.p1, '209', 'c1'))).toEqual({ kind: 'unclaimed', claims: 0 });
  });

  it('BR-23: the single live run in the project, with no claim, is refused', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#9', ownerUserId: w.b, startedAt: T0 });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toEqual({ kind: 'unclaimed', claims: 0 });
  });

  it('BR-23: the single run live on the ticket, with no claim, is refused', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).toEqual({ kind: 'unclaimed', claims: 0 });
  });

  it('BR-30: a bot comment has no mapped user', async () => {
    const w = await makeWorld();
    const origin = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    await claim(w, origin, 'c1');
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'c1'))).not.toHaveProperty('mappedUserId');
  });

  it('treats a comment by the bot login as a bot comment even with a linked author id', async () => {
    const w = await makeWorld();
    const input = bot(w.p1, 'acme/app#1', 'c1');
    input.event.authorId = await extId(w.v);
    // no claim: must not fall through to the human path and resolve the viewer
    expect(await resolve(w, input)).toEqual({ kind: 'unclaimed', claims: 0 });
  });
});

describe('resolveRunOwner: the source of a claim', () => {
  const T2 = '2026-01-01T12:00:00.000Z';

  /** A run whose owner is `ownerUserId` (B, who may start runs in p1, by default). */
  const run = (w: World, ticketRef: string, ownerUserId: string = w.b, projectId: string = w.p1) =>
    addRun(w, { projectId, ticketRef, ownerUserId, startedAt: T0 });
  const claim = (
    w: World,
    runId: string,
    o: { source: 'broker' | 'hook'; awaitsBroker?: boolean; createdAt?: string; projectId?: string },
  ) => seedClaim(db, { orgId: w.orgId, projectId: w.p1, runId, commentId: 'c1', ...o });
  const input = (w: World) => bot(w.p1, 'acme/app#1', 'c1');

  it.each(['broker first', 'hook first'])('a broker claim beats the hook claim of another run (%s)', async (order) => {
    const w = await makeWorld();
    const brokerRun = await run(w, 'acme/app#1');
    const hookRun = await run(w, 'acme/app#2');
    // The hook claim is the later one, so only its source makes it lose.
    const claims = [
      () => claim(w, brokerRun, { source: 'broker', createdAt: T0 }),
      () => claim(w, hookRun, { source: 'hook', createdAt: T1 }),
    ];
    for (const add of order === 'broker first' ? claims : claims.reverse()) await add();
    expect(await resolve(w, input(w))).toEqual({ kind: 'owner', userId: w.b, originRunId: brokerRun, claims: 2 });
  });

  it('two broker claims: the latest wins', async () => {
    const w = await makeWorld();
    const older = await run(w, 'acme/app#1');
    const newer = await run(w, 'acme/app#2');
    await claim(w, newer, { source: 'broker', createdAt: T1 });
    await claim(w, older, { source: 'broker', createdAt: T0 });
    expect(await resolve(w, input(w))).toMatchObject({ kind: 'owner', originRunId: newer, claims: 2 });
  });

  it('a broker claim wins at once over a waiting hook claim', async () => {
    const w = await makeWorld();
    const brokerRun = await run(w, 'acme/app#1');
    const hookRun = await run(w, 'acme/app#2');
    await claim(w, hookRun, { source: 'hook', awaitsBroker: true, createdAt: T1 });
    await claim(w, brokerRun, { source: 'broker', createdAt: T0 });
    expect(await resolve(w, input(w))).toMatchObject({ kind: 'owner', originRunId: brokerRun });
  });

  it('a waiting hook claim is unclaimed until the hold is over', async () => {
    const w = await makeWorld();
    const hookRun = await run(w, 'acme/app#1');
    await claim(w, hookRun, { source: 'hook', awaitsBroker: true });
    expect(await resolve(w, input(w))).toEqual({ kind: 'unclaimed', claims: 0 });
    expect(await resolve(w, { ...input(w), holdOver: true })).toEqual({
      kind: 'owner',
      userId: w.b,
      originRunId: hookRun,
      claims: 1,
    });
  });

  it('a waiting hook claim holds back a later hook claim that does not wait', async () => {
    const w = await makeWorld();
    const waiting = await run(w, 'acme/app#1');
    const direct = await run(w, 'acme/app#2');
    await claim(w, waiting, { source: 'hook', awaitsBroker: true, createdAt: T0 });
    await claim(w, direct, { source: 'hook', createdAt: T2 });
    expect(await resolve(w, input(w))).toEqual({ kind: 'unclaimed', claims: 0 });
    expect(await resolve(w, { ...input(w), holdOver: true })).toMatchObject({ originRunId: direct, claims: 2 });
  });

  it('a hook claim of a run without the broker counts at once', async () => {
    const w = await makeWorld();
    const hookRun = await run(w, 'acme/app#1');
    await claim(w, hookRun, { source: 'hook', awaitsBroker: false });
    expect(await resolve(w, input(w))).toMatchObject({ kind: 'owner', originRunId: hookRun });
  });

  it('a broker claim whose owner lost run:create is not permitted, even when a hook claim of a permitted owner exists', async () => {
    const w = await makeWorld();
    const brokerRun = await run(w, 'acme/app#1', w.v);
    const hookRun = await run(w, 'acme/app#2');
    await claim(w, brokerRun, { source: 'broker', createdAt: T0 });
    await claim(w, hookRun, { source: 'hook', createdAt: T1 });
    expect(await resolve(w, input(w))).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_not_permitted' });
  });

  it('a broker claim in another project never counts', async () => {
    const w = await makeWorld();
    const mine = await run(w, 'acme/app#1');
    const elsewhere = await run(w, 'acme/app#2', w.b, w.p2);
    await claim(w, mine, { source: 'hook', createdAt: T0 });
    await claim(w, elsewhere, { source: 'broker', createdAt: T1, projectId: w.p2 });
    expect(await resolve(w, input(w))).toMatchObject({ kind: 'owner', originRunId: mine, claims: 1 });
  });

  it('a broker claim in another org never counts', async () => {
    const w = await makeWorld();
    const x = await makeWorld();
    const mine = await run(w, 'acme/app#1');
    const theirs = await run(x, 'acme/app#1', x.b);
    await claim(w, mine, { source: 'hook', createdAt: T0 });
    await seedClaim(db, { orgId: x.orgId, projectId: x.p1, runId: theirs, commentId: 'c1', source: 'broker' });
    expect(await resolve(w, input(w))).toMatchObject({ kind: 'owner', originRunId: mine, claims: 1 });
  });
});
