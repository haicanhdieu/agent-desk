import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connections, createDb, projects, roleAssignments, roles, runs, withOrg, type Db } from '@agentdesk/db';
import { makeProviderUserMapping, startPg, type TestPg } from '@agentdesk/db/testing';
import { copyRoleTemplates, resolveRunOwner, type RunOwnerInput } from '../../src';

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
const T2 = '2026-01-01T12:00:00.000Z';
const T3 = '2026-01-01T13:00:00.000Z';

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
  event: { author: 'someone', authorId, ticketRef: 'acme/app#1', createdAt: T1 },
});
const bot = (projectId: string, ticketRef: string, createdAt: string): Input => ({
  projectId,
  botLogin: BOT,
  event: { author: BOT, authorId: 'bot-1', ticketRef, createdAt },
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

  it('BR-30: a bot comment has no mapped user', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    const r = await resolve(w, bot(w.p1, 'acme/app#1', T1));
    expect(r).toMatchObject({ kind: 'owner', userId: w.b });
    expect(r).not.toHaveProperty('mappedUserId');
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
  it('uses the single active run on the ticket as origin', async () => {
    const w = await makeWorld();
    const origin = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#2', ownerUserId: w.v, startedAt: T0 });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', T1))).toEqual({
      kind: 'owner',
      userId: w.b,
      originRunId: origin,
    });
  });

  it('falls back to the single active run in the project when none is on the ticket', async () => {
    const w = await makeWorld();
    const origin = await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#9', ownerUserId: w.b, startedAt: T0 });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', T1))).toEqual({
      kind: 'owner',
      userId: w.b,
      originRunId: origin,
    });
  });

  it('ignores a bot comment with two candidate runs on the ticket', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#2', ownerUserId: w.b, startedAt: T0 });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', T1))).toEqual({
      kind: 'ignored',
      outcome: 'ignored_owner_unlinked',
      detail: 'bot comment has no single originating run',
    });
  });

  it('ignores a bot comment with no run on the ticket and two in the project', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#8', ownerUserId: w.b, startedAt: T0 });
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#9', ownerUserId: w.b, startedAt: T0 });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', T1))).toMatchObject({
      kind: 'ignored',
      outcome: 'ignored_owner_unlinked',
      detail: 'bot comment has no single originating run',
    });
  });

  it('ignores a bot comment with no candidate run at all', async () => {
    const w = await makeWorld();
    expect(await resolve(w, bot(w.p1, 'acme/app#1', T1))).toMatchObject({
      kind: 'ignored',
      outcome: 'ignored_owner_unlinked',
    });
  });

  it('never takes an origin from another project', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p2, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', T1))).toMatchObject({
      kind: 'ignored',
      outcome: 'ignored_owner_unlinked',
    });
  });

  it('ignores an origin run that has no owner', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: null, startedAt: T0 });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', T1))).toEqual({
      kind: 'ignored',
      outcome: 'ignored_owner_unlinked',
      detail: 'originating run has no owner',
    });
  });

  it('ignores an origin whose owner lost the project assignment', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    await withOrg(db, w.orgId, (tx) => tx.delete(roleAssignments).where(eq(roleAssignments.userId, w.b)));
    expect(await resolve(w, bot(w.p1, 'acme/app#1', T1))).toMatchObject({
      kind: 'ignored',
      outcome: 'ignored_owner_not_permitted',
    });
  });

  it('does not take a run that finished before the comment, nor one that started after it', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0, finishedAt: T1 });
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T3 });
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: null });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', T2))).toMatchObject({
      kind: 'ignored',
      outcome: 'ignored_owner_unlinked',
    });
  });

  it("a bot comment at the origin's started_at or finished_at still matches it", async () => {
    const w = await makeWorld();
    const origin = await addRun(w, {
      projectId: w.p1,
      ticketRef: 'acme/app#1',
      ownerUserId: w.b,
      startedAt: T0,
      finishedAt: T1,
    });
    for (const at of [T0, T1]) {
      expect(await resolve(w, bot(w.p1, 'acme/app#1', at))).toEqual({
        kind: 'owner',
        userId: w.b,
        originRunId: origin,
      });
    }
  });

  it('ignores a bot comment whose time cannot be parsed', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', 'not a time'))).toMatchObject({
      kind: 'ignored',
      outcome: 'ignored_owner_unlinked',
    });
  });

  it.each([
    '1',
    'Jan 1, 2026 GMT+0100',
    '2026/01/01 10:00 GMT',
    '2026-02-30T00:00:00Z',
    '2026-02-31T10:00:00Z',
    '2026-04-31T00:00:00Z',
    '2026-02-29T10:00:00Z',
    '2026-13-01T00:00:00Z',
  ])('ignores, without throwing, a bot comment time JS parses but Postgres rejects: %s', async (at) => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: 'acme/app#1', ownerUserId: w.b, startedAt: T0 });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', at))).toMatchObject({
      kind: 'ignored',
      outcome: 'ignored_owner_unlinked',
    });
  });

  it('accepts the leap day 2024-02-29 as a bot comment time', async () => {
    const w = await makeWorld();
    const origin = await addRun(w, {
      projectId: w.p1,
      ticketRef: 'acme/app#1',
      ownerUserId: w.b,
      startedAt: '2024-01-01T00:00:00.000Z',
    });
    expect(await resolve(w, bot(w.p1, 'acme/app#1', '2024-02-29T10:00:00Z'))).toEqual({
      kind: 'owner',
      userId: w.b,
      originRunId: origin,
    });
  });

  it('treats a comment by the bot login as a bot comment even with a linked author id', async () => {
    const w = await makeWorld();
    const input = bot(w.p1, 'acme/app#1', T1);
    input.event.authorId = await extId(w.v);
    // no run to originate from: must not fall through to the human path and resolve the viewer
    expect(await resolve(w, input)).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_unlinked' });
  });
});

describe('resolveRunOwner: bot comment on a PR with linked issues', () => {
  const onPr = (projectId: string, linkedIssueRefs: string[], createdAt = T2): Input => ({
    ...bot(projectId, '209', createdAt),
    linkedIssueRefs,
  });

  it('uses the owner of the linked issue run even when two other runs are active in the project', async () => {
    const w = await makeWorld();
    const origin = await addRun(w, { projectId: w.p1, ticketRef: '208', ownerUserId: w.b, startedAt: T0 });
    await addRun(w, { projectId: w.p1, ticketRef: '207', ownerUserId: w.b, startedAt: T0 });
    expect(await resolve(w, onPr(w.p1, ['208']))).toEqual({ kind: 'owner', userId: w.b, originRunId: origin });
  });

  it('matches a provider ref written as #N, the form stored in runs.ticket_ref after migration 0055', async () => {
    const w = await makeWorld();
    const origin = await addRun(w, { projectId: w.p1, ticketRef: '#400', ownerUserId: w.b, startedAt: T0 });
    await addRun(w, { projectId: w.p1, ticketRef: '#401', ownerUserId: w.v, startedAt: T0 });
    await addRun(w, { projectId: w.p1, ticketRef: '#402', ownerUserId: w.v, startedAt: T0 });
    expect(await resolve(w, onPr(w.p1, ['#400']))).toEqual({ kind: 'owner', userId: w.b, originRunId: origin });
  });

  it('takes the latest run when the linked issue has several runs of one owner', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: '208', ownerUserId: w.b, startedAt: T0, finishedAt: T1 });
    const latest = await addRun(w, {
      projectId: w.p1,
      ticketRef: '208',
      ownerUserId: w.b,
      startedAt: T1,
      finishedAt: '2026-01-01T11:30:00.000Z',
    });
    expect(await resolve(w, onPr(w.p1, ['208']))).toEqual({ kind: 'owner', userId: w.b, originRunId: latest });
  });

  it('takes the nearest run when the linked issues have runs of two owners', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: '206', ownerUserId: w.v, startedAt: T0 });
    const nearest = await addRun(w, { projectId: w.p1, ticketRef: '208', ownerUserId: w.b, startedAt: T1 });
    expect(await resolve(w, onPr(w.p1, ['206', '208']))).toEqual({ kind: 'owner', userId: w.b, originRunId: nearest });
  });

  it('lets the nearest run decide even when its owner may not run (the viewer)', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: '206', ownerUserId: w.b, startedAt: T0 });
    await addRun(w, { projectId: w.p1, ticketRef: '208', ownerUserId: w.v, startedAt: T1 });
    expect(await resolve(w, onPr(w.p1, ['206', '208']))).toMatchObject({
      kind: 'ignored',
      outcome: 'ignored_owner_not_permitted',
    });
  });

  it('does not take a linked issue run of another project', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p2, ticketRef: '208', ownerUserId: w.b, startedAt: T0 });
    expect(await resolve(w, onPr(w.p1, ['208']))).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_unlinked' });
  });

  it('does not take a linked issue run that started after the comment', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: '208', ownerUserId: w.b, startedAt: T3 });
    expect(await resolve(w, onPr(w.p1, ['208']))).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_unlinked' });
  });

  it('does not take a linked issue run that has no owner', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: '208', ownerUserId: null, startedAt: T0 });
    expect(await resolve(w, onPr(w.p1, ['208']))).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_unlinked' });
  });

  it('ignores refs that are not plain issue numbers', async () => {
    const w = await makeWorld();
    // finished before the comment, so only the linked-issue lookup could ever match it
    await addRun(w, { projectId: w.p1, ticketRef: '208', ownerUserId: w.b, startedAt: T0, finishedAt: T1 });
    expect(await resolve(w, onPr(w.p1, ['208 OR 1=1', '-1', '', '0208x']))).toMatchObject({
      kind: 'ignored',
      outcome: 'ignored_owner_unlinked',
    });
  });

  it('the linked issue wins over a single active run on the ticket', async () => {
    const w = await makeWorld();
    await addRun(w, { projectId: w.p1, ticketRef: '209', ownerUserId: w.v, startedAt: T1 });
    const linked = await addRun(w, { projectId: w.p1, ticketRef: '208', ownerUserId: w.b, startedAt: T0 });
    expect(await resolve(w, onPr(w.p1, ['208']))).toEqual({ kind: 'owner', userId: w.b, originRunId: linked });
  });

  it('with no linked issue match, the single active run on the ticket applies', async () => {
    const w = await makeWorld();
    const onTicket = await addRun(w, { projectId: w.p1, ticketRef: '209', ownerUserId: w.b, startedAt: T1 });
    await addRun(w, { projectId: w.p1, ticketRef: '300', ownerUserId: w.v, startedAt: T1 });
    expect(await resolve(w, onPr(w.p1, ['208']))).toEqual({ kind: 'owner', userId: w.b, originRunId: onTicket });
  });

  it('falls back to the project-wide single active run when the linked issue has no run', async () => {
    const w = await makeWorld();
    const elsewhere = await addRun(w, { projectId: w.p1, ticketRef: '300', ownerUserId: w.b, startedAt: T0 });
    expect(await resolve(w, onPr(w.p1, ['208']))).toEqual({ kind: 'owner', userId: w.b, originRunId: elsewhere });
  });
});
