import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  agents,
  connections,
  createDb,
  inboundEvents,
  pendingTriggers,
  projects,
  providerUserMappings,
  roleAssignments,
  roles,
  rules,
  runs,
  withOrg,
  type Db,
} from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import type { BoardPart, CodePart, ProviderRuntime, Ticket } from '@agentdesk/plugin-sdk';
import {
  copyRoleTemplates,
  createPluginHost,
  createProviderRegistry,
  IGNORED_SIDE_POLLING,
  MemorySecretStore,
  processTicketEvent,
  resolvePendingTrigger,
  stubProviderPackage,
  type DeliverReply,
  runPodConfigFrom,
  type IntakeDeps,
  type IntakeTicketEvent,
} from '../src';
import { botTriggerEvent, seedClaim } from './fixtures/bot-comment';

type Mode = 'webhook' | 'polling' | 'none';

let pgServer: TestPg;
let db: Db;
let admin: pg.Pool;
let seq = 0;

beforeAll(async () => {
  pgServer = await startPg();
  db = createDb(pgServer.appUrl);
  const u = new URL(pgServer.adminUrl);
  u.pathname = '/agentdesk';
  admin = new pg.Pool({ connectionString: u.toString() });
});

afterAll(async () => {
  await admin.end();
  await db.close();
  await pgServer.stop();
});

/** Counts the provider ticket reads, to prove an ignored delivery costs none. */
const ticketFetches = { count: 0 };

const ticket = (n: number): Ticket => ({
  ref: String(n),
  kind: 'issue',
  title: `Ticket ${n}`,
  url: `https://example.test/${n}`,
  labels: [],
  linkedRefs: [],
});

function makeHost() {
  const runtime: Partial<ProviderRuntime> = {
    board: {
      getTicket: async (_c: unknown, i: { ref: string }) => {
        ticketFetches.count += 1;
        return ticket(Number(i.ref));
      },
      comment: async () => ({ commentId: 'posted-1' }),
    } as unknown as BoardPart,
    code: {
      getChangeRequest: async (_c: unknown, i: { ref: string }) => ({ ...ticket(Number(i.ref)), kind: 'pr' }),
      commentOnChangeRequest: async () => ({ commentId: 'posted-cr' }),
      checkoutRef: (t: { kind: string; ref: string }) => (t.kind === 'pr' ? `refs/pull/${t.ref}/head` : 'main'),
    } as unknown as CodePart,
  };
  const registry = createProviderRegistry({
    enabled: ['fake-code', 'fake-board'],
    packages: [stubProviderPackage({ id: 'fake', runtime })],
    deps: () => ({
      config: {},
      fetch: globalThis.fetch,
      now: () => new Date(),
      publicOrigin: 'http://localhost',
      log: { warn: () => undefined },
    }),
    log: { warn: () => undefined },
  });
  return createPluginHost({
    db,
    secrets: new MemorySecretStore(),
    registry,
    clock: { now: () => new Date('2026-11-12T00:00:00Z') },
    log: { warn: () => undefined },
  });
}

function harness() {
  const startRun = vi.fn(async (_orgId: string, _runId: string) => {});
  const deps: IntakeDeps = {
    db,
    host: makeHost(),
    startRun,
    deliverReply: vi.fn<DeliverReply>(async () => 'delivered'),
    clock: { now: () => new Date('2026-11-12T00:00:00Z') },
    botLogin: 'agentdesk[bot]',
    pod: runPodConfigFrom({
      RUN_POD_CPU_REQUEST: '500m',
      RUN_POD_CPU_LIMIT: '2',
      RUN_POD_MEMORY_REQUEST: '1Gi',
      RUN_POD_MEMORY_LIMIT: '2Gi',
      RUN_POD_EPHEMERAL_STORAGE_LIMIT: '4Gi',
      RUN_POD_WORKSPACE_SIZE_LIMIT: '2Gi',
      RUN_POD_NODE_SELECTOR: undefined,
      RUN_POD_TOLERATIONS: undefined,
      RUN_POD_RUNTIME_CLASS: undefined,
      RUN_POD_USER_NAMESPACE: false,
    }),
  };
  return { deps, startRun };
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

interface Seed {
  orgId: string;
  projectId: string;
  boardExternalId: string;
  codeExternalId: string;
  boardPath: string;
  repoPath: string;
  author: string;
  ownerId: string;
}

/** A project with a separate code connection, so the two sides may take different modes. */
async function seed(modes: { board: Mode; code: Mode }, like?: Seed): Promise<Seed> {
  seq += 1;
  const author = like?.author ?? `alice-${seq}-${randomUUID().slice(0, 8)}`;
  const ownerId = like?.ownerId ?? (await makeUser(author));
  const orgId = randomUUID();
  const boardExternalId = like?.boardExternalId ?? `fake-board-${orgId}`;
  const codeExternalId = like?.codeExternalId ?? `fake-code-${orgId}`;
  const boardPath = like?.boardPath ?? `acme/board-${seq}`;
  const repoPath = `acme/app-${seq}`;
  const projectId = await withOrg(db, orgId, async (tx) => {
    await copyRoleTemplates(tx, orgId);
    const roleIds: Record<string, string> = {};
    for (const r of await tx.select({ id: roles.id, key: roles.key }).from(roles)) roleIds[r.key] = r.id;
    const [owned] = await tx
      .insert(projects)
      .values({
        orgId,
        name: repoPath,
        repoPath: '',
        boardPath: '',
        triggerMode: modes.board,
        codeTriggerMode: modes.code,
      })
      .returning({ id: projects.id });
    const [board] = await tx
      .insert(connections)
      .values({
        orgId,
        ownerProjectId: owned!.id,
        provider: 'fake',
        externalId: boardExternalId,
        accountName: 'acme',
        capabilities: { code: true, board: true },
      })
      .returning({ id: connections.id });
    const [code] = await tx
      .insert(connections)
      .values({
        orgId,
        ownerProjectId: owned!.id,
        provider: 'fake',
        externalId: codeExternalId,
        accountName: 'acme-code',
        capabilities: { code: true, board: true },
      })
      .returning({ id: connections.id });
    // An admin mapped the author's provider user id on both connections.
    for (const c of [board!, code!]) {
      await tx.insert(providerUserMappings).values({
        orgId,
        connectionId: c.id,
        providerUserId: author,
        label: author,
        userId: ownerId,
        createdBy: ownerId,
      });
    }
    const [p] = await tx
      .update(projects)
      .set({
        repoPath,
        boardPath,
        codeConnectionId: code!.id,
        boardConnectionId: board!.id,
      })
      .where(eq(projects.id, owned!.id))
      .returning({ id: projects.id });
    const [a] = await tx
      .insert(agents)
      .values({ orgId, projectId: p!.id, name: 'default', provider: 'claude', model: 'sonnet', isDefault: true })
      .returning({ id: agents.id });
    await tx.insert(rules).values({
      orgId,
      projectId: p!.id,
      name: 'code-review',
      triggerType: 'command',
      triggerConfig: { command: 'code-review', target: 'any', labelFilter: [] },
      command: 'code-review',
      skillName: 'code-review',
      agentId: a!.id,
      target: 'any',
      labelFilter: [],
    });
    await tx.insert(roleAssignments).values({
      orgId,
      userId: ownerId,
      roleId: roleIds.member!,
      scopeType: 'project',
      projectId: p!.id,
    });
    return p!.id;
  });
  return { orgId, projectId, boardExternalId, codeExternalId, boardPath, repoPath, author, ownerId };
}

/** A second project in the same org as `first`, on the same board connection and board path, with its own modes. */
async function seedSameOrg(first: Seed, modes: { board: Mode; code: Mode }): Promise<Seed> {
  seq += 1;
  const repoPath = `acme/app-${seq}`;
  const projectId = await withOrg(db, first.orgId, async (tx) => {
    // Connections are owned by one project, so the second project holds its own rows for the same installations.
    const [owned] = await tx
      .insert(projects)
      .values({
        orgId: first.orgId,
        name: repoPath,
        repoPath: '',
        boardPath: '',
        triggerMode: modes.board,
        codeTriggerMode: modes.code,
      })
      .returning({ id: projects.id });
    const own = async (externalId: string, accountName: string) => {
      const [c] = await tx
        .insert(connections)
        .values({
          orgId: first.orgId,
          ownerProjectId: owned!.id,
          provider: 'fake',
          externalId,
          accountName,
          capabilities: { code: true, board: true },
        })
        .returning({ id: connections.id });
      await tx.insert(providerUserMappings).values({
        orgId: first.orgId,
        connectionId: c!.id,
        providerUserId: first.author,
        label: first.author,
        userId: first.ownerId,
        createdBy: first.ownerId,
      });
      return c!;
    };
    const boardConn = await own(first.boardExternalId, 'acme');
    const codeConn = await own(first.codeExternalId, 'acme-code');
    const [p] = await tx
      .update(projects)
      .set({
        repoPath,
        boardPath: first.boardPath,
        codeConnectionId: codeConn.id,
        boardConnectionId: boardConn.id,
      })
      .where(eq(projects.id, owned!.id))
      .returning({ id: projects.id });
    const [a] = await tx
      .insert(agents)
      .values({
        orgId: first.orgId,
        projectId: p!.id,
        name: 'default',
        provider: 'claude',
        model: 'sonnet',
        isDefault: true,
      })
      .returning({ id: agents.id });
    await tx.insert(rules).values({
      orgId: first.orgId,
      projectId: p!.id,
      name: 'code-review',
      triggerType: 'command',
      triggerConfig: { command: 'code-review', target: 'any', labelFilter: [] },
      command: 'code-review',
      skillName: 'code-review',
      agentId: a!.id,
      target: 'any',
      labelFilter: [],
    });
    const [member] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.key, 'member'));
    await tx.insert(roleAssignments).values({
      orgId: first.orgId,
      userId: first.ownerId,
      roleId: member!.id,
      scopeType: 'project',
      projectId: p!.id,
    });
    return p!.id;
  });
  return { ...first, projectId, repoPath };
}

const boardEvent = (s: Seed): IntakeTicketEvent => {
  const id = randomUUID();
  return {
    provider: 'fake',
    side: 'board',
    deliveryId: `d-${id}`,
    commentId: `c-${id}`,
    externalId: s.boardExternalId,
    path: s.boardPath,
    ticketRef: '7',
    ticketKind: 'issue',
    body: '/code-review fast',
    author: s.author,
    authorId: s.author,
    authorTrusted: true,
    createdAt: '2026-11-12T00:00:00Z',
  };
};

const codeEvent = (s: Seed): IntakeTicketEvent => ({
  ...boardEvent(s),
  side: 'code',
  externalId: s.codeExternalId,
  path: s.repoPath,
  ticketKind: 'pr',
});

const inboundOf = (s: Seed) =>
  withOrg(db, s.orgId, (tx) => tx.select().from(inboundEvents).where(eq(inboundEvents.projectId, s.projectId)));
const runsOf = (s: Seed) =>
  withOrg(db, s.orgId, (tx) => tx.select({ id: runs.id }).from(runs).where(eq(runs.projectId, s.projectId)));

describe('intake gate: webhook deliveries for a Polling side', () => {
  it('exports the outcome name', () => {
    expect(IGNORED_SIDE_POLLING).toBe('ignored_side_polling');
  });

  it('a webhook to a Polling board side is ignored with side board and no run', async () => {
    const s = await seed({ board: 'polling', code: 'webhook' });
    const { deps, startRun } = harness();
    const result = await processTicketEvent(deps, boardEvent(s), 'webhook');
    expect(result.outcome).toBe('ignored_side_polling');
    expect(startRun).not.toHaveBeenCalled();
    expect(await runsOf(s)).toHaveLength(0);
    const rows = await inboundOf(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'ignored_side_polling', detail: 'side uses polling', side: 'board' });
  });

  it('a webhook to a Polling board side makes no provider ticket call', async () => {
    const s = await seed({ board: 'polling', code: 'webhook' });
    const { deps } = harness();
    ticketFetches.count = 0;
    const result = await processTicketEvent(deps, boardEvent(s), 'webhook');
    expect(result.outcome).toBe('ignored_side_polling');
    expect(ticketFetches.count).toBe(0);
  });

  it('a webhook to a Polling code side of a mixed project is ignored with side code', async () => {
    const s = await seed({ board: 'webhook', code: 'polling' });
    const { deps, startRun } = harness();
    const result = await processTicketEvent(deps, codeEvent(s), 'webhook');
    expect(result.outcome).toBe('ignored_side_polling');
    expect(startRun).not.toHaveBeenCalled();
    expect(await runsOf(s)).toHaveLength(0);
    expect((await inboundOf(s))[0]).toMatchObject({ outcome: 'ignored_side_polling', side: 'code' });
  });

  it('a webhook to a side with no automatic trigger is ignored with no run and no ticket call', async () => {
    const s = await seed({ board: 'none', code: 'none' });
    const { deps, startRun } = harness();
    ticketFetches.count = 0;
    expect((await processTicketEvent(deps, boardEvent(s), 'webhook')).outcome).toBe('ignored_side_no_trigger');
    expect((await processTicketEvent(deps, codeEvent(s), 'webhook')).outcome).toBe('ignored_side_no_trigger');
    expect(ticketFetches.count).toBe(0);
    expect(startRun).not.toHaveBeenCalled();
    expect(await runsOf(s)).toHaveLength(0);
    expect((await inboundOf(s))[0]).toMatchObject({ detail: 'side has no automatic trigger' });
  });

  it('a webhook to a Webhook side still creates a run, and the inbound row records the side', async () => {
    const s = await seed({ board: 'webhook', code: 'polling' });
    const { deps, startRun } = harness();
    const result = await processTicketEvent(deps, boardEvent(s), 'webhook');
    expect(result.outcome).toBe('run_created');
    expect(startRun).toHaveBeenCalledTimes(1);
    expect((await inboundOf(s))[0]).toMatchObject({ outcome: 'run_created', side: 'board' });
  });

  it('#772: a command or /reply read by a poll of a side with no automatic trigger starts and answers nothing', async () => {
    const s = await seed({ board: 'none', code: 'none' });
    const { deps, startRun } = harness();
    expect((await processTicketEvent(deps, boardEvent(s), 'poll')).outcome).toBe('ignored_side_no_trigger');
    const reply = { ...codeEvent(s), body: '/reply yes' };
    expect((await processTicketEvent(deps, reply, 'poll')).outcome).toBe('ignored_side_no_trigger');
    expect(deps.deliverReply).not.toHaveBeenCalled();
    expect(startRun).not.toHaveBeenCalled();
    expect(await runsOf(s)).toHaveLength(0);
  });

  it('the poll channel for a Polling side still creates a run', async () => {
    const s = await seed({ board: 'polling', code: 'polling' });
    const { deps, startRun } = harness();
    const result = await processTicketEvent(deps, boardEvent(s), 'poll');
    expect(result.outcome).toBe('run_created');
    expect(startRun).toHaveBeenCalledTimes(1);
    expect((await inboundOf(s))[0]).toMatchObject({ side: 'board' });
  });

  it('fan-out: one Polling and one Webhook project on the same board gives one ignored row and one run', async () => {
    const polling = await seed({ board: 'polling', code: 'polling' });
    const hooked = await seed({ board: 'webhook', code: 'webhook' }, polling);
    const { deps, startRun } = harness();
    await processTicketEvent(deps, boardEvent(polling), 'webhook');
    expect(startRun).toHaveBeenCalledTimes(1);
    expect(await runsOf(polling)).toHaveLength(0);
    expect(await runsOf(hooked)).toHaveLength(1);
    expect((await inboundOf(polling))[0]).toMatchObject({ outcome: 'ignored_side_polling', side: 'board' });
    expect((await inboundOf(hooked))[0]).toMatchObject({ outcome: 'run_created', side: 'board' });
  });

  it('TC-31.1: two projects of one org on the same board, one Polling and one Webhook, get one ignored row and one run from one delivery', async () => {
    const polling = await seed({ board: 'polling', code: 'polling' });
    const hooked = await seedSameOrg(polling, { board: 'webhook', code: 'webhook' });
    const { deps, startRun } = harness();
    await processTicketEvent(deps, boardEvent(polling), 'webhook');
    expect(await runsOf(polling)).toHaveLength(0);
    expect(await runsOf(hooked)).toHaveLength(1);
    expect(startRun).toHaveBeenCalledTimes(1);
    expect((await inboundOf(polling))[0]).toMatchObject({ outcome: 'ignored_side_polling', side: 'board' });
    expect((await inboundOf(hooked))[0]).toMatchObject({ outcome: 'run_created', side: 'board' });
  });
});

describe('pending trigger: the poll channel', () => {
  /** A running run of the commenter on ticket 7, the run that will claim the bot's comment. */
  const claimerRun = (s: Seed) =>
    withOrg(db, s.orgId, async (tx) => {
      const [r] = await tx
        .insert(runs)
        .values({
          orgId: s.orgId,
          projectId: s.projectId,
          command: 'origin',
          ticketRef: '7',
          ticketKind: 'issue',
          checkoutRef: 'main',
          triggerSource: 'webhook',
          status: 'running',
          ownerUserId: s.ownerId,
        })
        .returning({ id: runs.id });
      return r!.id;
    });
  const triggersOf = (s: Seed) =>
    withOrg(db, s.orgId, (tx) => tx.select().from(pendingTriggers).where(eq(pendingTriggers.projectId, s.projectId)));

  it('BR-10: a poll delivery after the claim starts the run at once', async () => {
    const s = await seed({ board: 'polling', code: 'polling' });
    const { deps, startRun } = harness();
    const e = botTriggerEvent(boardEvent(s), '2026-11-12T00:00:00Z');
    const claimer = await claimerRun(s);
    await seedClaim(db, { orgId: s.orgId, projectId: s.projectId, runId: claimer, commentId: e.commentId });
    expect((await processTicketEvent(deps, e, 'poll')).outcome).toBe('run_created');
    expect(startRun).toHaveBeenCalledTimes(1);
    expect(await triggersOf(s)).toHaveLength(0);
  });

  it('#772: a command held from a poll starts nothing once its side has no automatic trigger', async () => {
    const s = await seed({ board: 'polling', code: 'polling' });
    const { deps, startRun } = harness();
    const e = botTriggerEvent(boardEvent(s), '2026-11-12T00:00:00Z');
    expect((await processTicketEvent(deps, e, 'poll')).outcome).toBe('pending_owner');
    await withOrg(db, s.orgId, (tx) =>
      tx.update(projects).set({ triggerMode: 'none' }).where(eq(projects.id, s.projectId)),
    );
    const claimer = await claimerRun(s);
    await seedClaim(db, { orgId: s.orgId, projectId: s.projectId, runId: claimer, commentId: e.commentId });
    const [held] = await triggersOf(s);
    await resolvePendingTrigger(deps, { orgId: s.orgId, projectId: s.projectId, pendingTriggerId: held!.id });
    expect(startRun).not.toHaveBeenCalled();
    expect(await runsOf(s)).toHaveLength(1);
    expect((await triggersOf(s))[0]).toMatchObject({ status: 'refused' });
    expect((await inboundOf(s))[0]).toMatchObject({
      outcome: 'ignored_side_no_trigger',
      detail: 'side has no automatic trigger',
    });
  });

  it('N17: an edited bot comment fed twice on the poll channel under one comment id holds once and starts at most one run', async () => {
    const s = await seed({ board: 'polling', code: 'polling' });
    const { deps } = harness();
    const first = botTriggerEvent(boardEvent(s), '2026-11-12T00:00:00Z');
    expect((await processTicketEvent(deps, first, 'poll')).outcome).toBe('pending_owner');
    const [held] = await triggersOf(s);
    const edited = { ...first, deliveryId: `d-${randomUUID()}`, body: '/code-review other' };
    expect((await processTicketEvent(deps, edited, 'poll')).outcome).toBe('duplicate_comment');
    const rows = await triggersOf(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'waiting', args: 'fast' });
    expect(rows[0]?.holdUntil?.getTime()).toBe(held?.holdUntil?.getTime());
    expect(await runsOf(s)).toHaveLength(0);

    // The same after the trigger started: the claim arrives, one redelivery starts it, the next starts nothing more.
    const claimer = await claimerRun(s);
    await seedClaim(db, { orgId: s.orgId, projectId: s.projectId, runId: claimer, commentId: first.commentId });
    const again = { ...first, deliveryId: `d-${randomUUID()}` };
    expect((await processTicketEvent(deps, again, 'poll')).outcome).toBe('duplicate_comment');
    expect((await triggersOf(s))[0]).toMatchObject({ status: 'started' });
    expect(await runsOf(s)).toHaveLength(2);
    const third = { ...edited, deliveryId: `d-${randomUUID()}` };
    expect((await processTicketEvent(deps, third, 'poll')).outcome).toBe('duplicate_comment');
    expect(await triggersOf(s)).toHaveLength(1);
    expect(await runsOf(s)).toHaveLength(2);
  });
});
