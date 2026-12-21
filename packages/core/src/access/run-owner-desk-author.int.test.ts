import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connections, createDb, projects, roleAssignments, roles, runs, withOrg, type Db } from '@agentdesk/db';
import { makeProviderUserMapping, startPg, type TestPg } from '@agentdesk/db/testing';
import { copyRoleTemplates } from './copy-role-templates';
import { seedClaim } from '../../test/fixtures/bot-comment';
import { resolveRunOwner } from './run-owner';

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

const BOT = 'agentdesk[bot]';
const START = '2026-01-01T10:00:00.000Z';
const COMMENT = 'c-desk-1';

/** One project with a run that claimed COMMENT, owned by a member who holds run:create. */
async function makeWorld() {
  const orgId = randomUUID();
  const ownerId = randomUUID();
  await admin.query(`insert into "user" (id, name, email, handle) values ($1, 'owner', $2, 'owner')`, [
    ownerId,
    `owner-${ownerId}@example.test`,
  ]);
  const { connId, projectId, runId } = await withOrg(db, orgId, async (tx) => {
    await copyRoleTemplates(tx, orgId);
    const [project] = await tx
      .insert(projects)
      .values({ orgId, name: 'one', repoPath: '', triggerMode: 'webhook', codeTriggerMode: 'webhook' })
      .returning({ id: projects.id });
    const [conn] = await tx
      .insert(connections)
      .values({
        orgId,
        ownerProjectId: project!.id,
        provider: 'fake',
        externalId: `fake-${orgId}`,
        accountName: 'acme',
        capabilities: { code: true, board: true },
      })
      .returning({ id: connections.id });
    const [member] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.key, 'member'));
    await tx
      .insert(roleAssignments)
      .values({ orgId, userId: ownerId, roleId: member!.id, scopeType: 'project', projectId: project!.id });
    const [run] = await tx
      .insert(runs)
      .values({
        orgId,
        projectId: project!.id,
        command: '/dev',
        ticketRef: 'ABC-1',
        ticketKind: 'issue',
        checkoutRef: 'main',
        triggerSource: 'webhook',
        ownerUserId: ownerId,
        startedAt: new Date(START),
      })
      .returning({ id: runs.id });
    return { connId: conn!.id, projectId: project!.id, runId: run!.id };
  });
  await seedClaim(db, { orgId, projectId, runId, commentId: COMMENT });
  return { orgId, ownerId, connId, projectId };
}

describe('resolveRunOwner: who the desk is', () => {
  it('a commenter named like the bot whose account is not the desk is not given the owner of the claiming run', async () => {
    const w = await makeWorld();
    const result = await withOrg(db, w.orgId, (tx) =>
      resolveRunOwner(tx, {
        projectId: w.projectId,
        connectionId: w.connId,
        botLogin: BOT,
        event: { author: BOT, authorId: 'someone-else', authorIsDesk: false, ticketRef: 'ABC-1', commentId: COMMENT },
      }),
    );
    expect(result).toMatchObject({ kind: 'ignored', outcome: 'ignored_owner_unlinked' });
  });

  it('the desk account (known by id) takes the owner of the live run', async () => {
    const w = await makeWorld();
    const result = await withOrg(db, w.orgId, (tx) =>
      resolveRunOwner(tx, {
        projectId: w.projectId,
        connectionId: w.connId,
        botLogin: BOT,
        event: { author: 'Desk', authorId: 'bot-account', authorIsDesk: true, ticketRef: 'ABC-1', commentId: COMMENT },
      }),
    );
    expect(result).toMatchObject({ kind: 'owner', userId: w.ownerId });
  });

  it('a provider that says nothing about the desk account keeps matching the bot login', async () => {
    const w = await makeWorld();
    await makeProviderUserMapping(db, w.orgId, { connectionId: w.connId, providerUserId: 'u1', userId: w.ownerId });
    const result = await withOrg(db, w.orgId, (tx) =>
      resolveRunOwner(tx, {
        projectId: w.projectId,
        connectionId: w.connId,
        botLogin: BOT,
        event: { author: BOT, authorId: 'u1', ticketRef: 'ABC-1', commentId: COMMENT },
      }),
    );
    expect(result).toMatchObject({ kind: 'owner', userId: w.ownerId, originRunId: expect.any(String) });
  });
});
