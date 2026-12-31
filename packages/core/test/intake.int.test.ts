import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { and, eq, sql } from 'drizzle-orm';
import {
  agents,
  connections,
  createDb,
  inboundEvents,
  pendingTriggers,
  platformPromptTemplates,
  projects,
  providerUserMappings,
  roleAssignments,
  roles,
  runners,
  rules,
  runs,
  withOrg,
  type Db,
} from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import type { BoardPart, CodePart, ProviderRuntime, Ticket } from '@agentdesk/plugin-sdk';
import {
  DEFAULT_SCHEDULE_PROMPT_TEMPLATE,
  DEFAULT_TICKET_PROMPT_TEMPLATE,
  FINAL_RUN_STATUSES,
} from '@agentdesk/contracts';
import {
  copyRoleTemplates,
  createPluginHost,
  FakePluginAvailability,
  createProviderRegistry,
  isUniqueViolation,
  adoptPendingTrigger,
  MemorySecretStore,
  OWNER_UNDETECTED_NOTICE,
  processSpawnerFiring,
  processTicketEvent,
  REPLY_TYPED_NOTICE,
  resolvePendingTrigger,
  runPodConfigFrom,
  settleWaitingPendingTriggers,
  spawnerPauseReason,
  startRunWorkflow,
  stubProviderPackage,
  sweepOutbox,
  type DeliverReply,
  type IntakeDeps,
  type PluginAvailability,
  type IntakeTicketEvent as TicketEvent,
  type SpawnerFiringDeps,
  type SpawnerFiringInput,
  type WorkflowStarter,
} from '../src';
import { botTriggerEvent, seedClaim, seedPendingTrigger } from './fixtures/bot-comment';
import { replyEvent } from './fixtures/reply-event';

/** The run pod limits the intake reads: 2 CPU and 2Gi, the `RUN_POD_*` defaults. */
const POD = runPodConfigFrom({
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
});
const POD_DEFAULT_SIZE = { cpuMillicores: 2000, memoryMiB: 2048 };

let pgServer: TestPg;
let db: Db;
let admin: pg.Pool;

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

interface Seed {
  orgId: string;
  projectId: string;
  externalId: string;
  /** External id of the code connection when `separateCode` is set; otherwise unused. */
  codeExternalId: string;
  repoPath: string;
  /** Login of the linked commenter (account ('fake', author)); unique per seed, so the link is never ambiguous. */
  author: string;
  /** The Agent Desk user linked to `author`. */
  ownerId: string;
  /** Role ids of the org's built-in roles. */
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

let seq = 0;
async function seed(
  over: {
    labelFilter?: string[];
    maxRunsPerTicket?: number;
    prompt?: string;
    model?: string | null;
    effort?: string | null;
    agentModel?: string;
    /** Role the linked commenter holds on the project; `none` links the account but grants nothing. */
    role?: 'member' | 'viewer' | 'none';
    /** Extra provider user ids that also link to the commenter (account ids). */
    extraAccountIds?: string[];
    /** A new org that links the same installation and repo as `like`, with the same commenter (ADR-0106). */
    like?: Seed;
    /** Status of the board connection row (`revoked` reads as needs_reconnect). */
    connectionStatus?: string;
    /** The code connection is a second connection (own external id) instead of the board connection. */
    separateCode?: boolean;
  } = {},
): Promise<Seed> {
  seq += 1;
  const author = over.like?.author ?? `alice-${seq}-${randomUUID().slice(0, 8)}`;
  const ownerId = over.like?.ownerId ?? (await makeUser(author));
  const orgId = randomUUID();
  const externalId = over.like?.externalId ?? `fake-${orgId}`;
  const repoPath = over.like?.repoPath ?? `acme/app-${seq}`;
  const codeExternalId = `fake-code-${orgId}`;
  const roleIds: Record<string, string> = {};
  const projectId = await withOrg(db, orgId, async (tx) => {
    await copyRoleTemplates(tx, orgId);
    for (const r of await tx.select({ id: roles.id, key: roles.key }).from(roles)) roleIds[r.key] = r.id;
    // The project is created with no sides first: a connection belongs to a project, and the sides are set after.
    const [p] = await tx
      .insert(projects)
      .values({
        orgId,
        name: repoPath,
        repoPath: '',
        // These tests exercise the webhook channel, so both sides take webhooks.
        triggerMode: 'webhook',
        codeTriggerMode: 'webhook',
        ...(over.maxRunsPerTicket ? { maxRunsPerTicket: over.maxRunsPerTicket } : {}),
      })
      .returning({ id: projects.id });
    const [conn] = await tx
      .insert(connections)
      .values({
        orgId,
        ownerProjectId: p!.id,
        provider: 'fake',
        externalId,
        accountName: 'acme',
        capabilities: { code: true, board: true },
        ...(over.connectionStatus !== undefined ? { status: over.connectionStatus } : {}),
      })
      .returning({ id: connections.id });
    const [codeConn] = over.separateCode
      ? await tx
          .insert(connections)
          .values({
            orgId,
            ownerProjectId: p!.id,
            provider: 'fake',
            externalId: codeExternalId,
            accountName: 'acme-code',
            capabilities: { code: true, board: true },
          })
          .returning({ id: connections.id })
      : [conn];
    // An admin mapped each of the commenter's provider user ids on every connection of the project.
    for (const c of new Set([conn!.id, codeConn!.id])) {
      for (const providerUserId of [author, ...(over.extraAccountIds ?? [])]) {
        await tx.insert(providerUserMappings).values({
          orgId,
          connectionId: c,
          providerUserId,
          userId: ownerId,
          label: author,
          createdBy: ownerId,
        });
      }
    }
    await tx
      .update(projects)
      .set({ repoPath, boardPath: repoPath, codeConnectionId: codeConn!.id, boardConnectionId: conn!.id })
      .where(eq(projects.id, p!.id));
    const [a] = await tx
      .insert(agents)
      .values({
        orgId,
        projectId: p!.id,
        name: 'default',
        provider: 'claude',
        model: over.agentModel ?? 'sonnet',
        isDefault: true,
      })
      .returning({ id: agents.id });
    await tx.insert(rules).values({
      orgId,
      projectId: p!.id,
      name: 'code-review',
      triggerType: 'command',
      triggerConfig: { command: 'code-review', target: 'any', labelFilter: over.labelFilter ?? [] },
      command: 'code-review',
      ...(over.prompt !== undefined ? { skillName: null, prompt: over.prompt } : { skillName: 'code-review' }),
      agentId: a!.id,
      target: 'any',
      labelFilter: over.labelFilter ?? [],
      model: over.model ?? null,
      effort: over.effort ?? null,
    });
    const role = over.role ?? 'member';
    if (role !== 'none') {
      await tx.insert(roleAssignments).values({
        orgId,
        userId: ownerId,
        roleId: roleIds[role]!,
        scopeType: 'project',
        projectId: p!.id,
      });
    }
    return p!.id;
  });
  return { orgId, projectId, externalId, codeExternalId, repoPath, author, ownerId, roleIds };
}

const ticket = (n: number): Ticket => ({
  ref: String(n),
  kind: 'issue',
  title: `Ticket ${n}`,
  url: `http://fake.invalid/issues/${n}`,
  labels: [{ name: 'bug', color: 'ff0000' }],
  linkedRefs: [],
});

/** A real plugin host over one stub `fake` provider whose board and code parts are the given doubles. */
function makeHost(
  parts: { board?: BoardPart; code: CodePart },
  installed = true,
  /** `boardOff` leaves the board capability off while the runtime still has the part. */
  off: { boardOff?: boolean; availability?: PluginAvailability } = {},
) {
  const runtime: Partial<ProviderRuntime> = { board: parts.board, code: parts.code };
  const registry = createProviderRegistry({
    enabled: installed ? ['fake-code', ...(off.boardOff ? [] : ['fake-board'])] : [],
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
    ...(off.availability ? { availability: off.availability } : {}),
  });
}

function harness(
  over: Partial<IntakeDeps> = {},
  getTicketImpl?: (ref: string) => Promise<Ticket>,
  opts: { installed?: boolean; noBoardPart?: boolean; boardOff?: boolean; availability?: PluginAvailability } = {},
) {
  const impl = getTicketImpl ?? (async (r: string) => ticket(Number(r)));
  const getTicket = vi.fn(async (_ctx: unknown, i: { boardPath: string; ref: string }) => impl(i.ref));
  const comment = vi.fn(async (_ctx: unknown, _i: { boardPath: string; ref: string; text: string }) => ({
    commentId: 'posted-1',
  }));
  const getChangeRequest = vi.fn(async (_ctx: unknown, i: { repoPath: string; ref: string }) => impl(i.ref));
  const commentOnChangeRequest = vi.fn(async (_ctx: unknown, _i: { repoPath: string; ref: string; text: string }) => ({
    commentId: 'posted-cr',
  }));
  // Only the methods the intake calls are given; the rest of each part is never reached.
  const board = { getTicket, comment } as unknown as BoardPart;
  const code = {
    getChangeRequest,
    commentOnChangeRequest,
    checkoutRef: (t: { kind: string; ref: string }) => (t.kind === 'pr' ? `refs/pull/${t.ref}/head` : 'main'),
  } as unknown as CodePart;
  const host = makeHost(opts.noBoardPart ? { code } : { board, code }, opts.installed ?? true, opts);
  const startRun = vi.fn(async (_orgId: string, _runId: string) => {});
  const deliverReply = vi.fn<DeliverReply>(async () => 'delivered');
  const deps: IntakeDeps = {
    db,
    host,
    startRun,
    deliverReply,
    clock: { now: () => new Date('2026-11-12T00:00:00Z') },
    botLogin: 'agentdesk[bot]',
    pod: POD,
    ...over,
  };
  return { deps, startRun, getTicket, comment, getChangeRequest, commentOnChangeRequest, deliverReply };
}

const eventFor = (s: Seed, over: Partial<TicketEvent> = {}): TicketEvent => {
  const id = randomUUID();
  return {
    provider: 'fake',
    side: 'board',
    deliveryId: `d-${id}`,
    commentId: `c-${id}`,
    externalId: s.externalId,
    path: s.repoPath,
    ticketRef: '7',
    ticketKind: 'issue',
    body: '/code-review fast',
    author: s.author,
    authorId: s.author,
    authorTrusted: true,
    createdAt: '2026-11-12T00:00:00Z',
    ...over,
  };
};

const runsOf = (s: Seed) => withOrg(db, s.orgId, (tx) => tx.select().from(runs).where(eq(runs.projectId, s.projectId)));
const inboundOf = (s: Seed) =>
  withOrg(db, s.orgId, (tx) => tx.select().from(inboundEvents).where(eq(inboundEvents.projectId, s.projectId)));

describe('processTicketEvent', () => {
  it('creates a queued run with ticket snapshot columns and starts it once', async () => {
    const s = await seed();
    const h = harness();
    const r = await processTicketEvent(h.deps, eventFor(s), 'webhook');
    expect(r.outcome).toBe('run_created');
    const [run] = await runsOf(s);
    expect(run).toMatchObject({
      id: r.runId,
      number: 1,
      status: 'queued',
      command: 'code-review',
      args: 'fast',
      triggerType: 'command',
      triggerConfig: { command: 'code-review', args: 'fast' },
      ruleName: 'code-review',
      skillName: 'code-review',
      ticketRef: '7',
      ticketKind: 'issue',
      ticketTitle: 'Ticket 7',
      ticketUrl: 'http://fake.invalid/issues/7',
      ticketLabels: [{ name: 'bug', color: 'ff0000' }],
      checkoutRef: 'main',
      triggerSource: 'webhook',
      triggeredBy: s.author,
      triggeredByExternalId: s.author,
      workflowId: null,
    });
    expect(h.getTicket).toHaveBeenCalledTimes(1); // router had no need for it, the snapshot did
    expect(h.startRun).toHaveBeenCalledExactlyOnceWith(s.orgId, r.runId);
    expect((await inboundOf(s))[0]).toMatchObject({ outcome: 'run_created', orgId: s.orgId, projectId: s.projectId });
  });

  it('a comment from account #2 in P2 creates a run owned by the person', async () => {
    const second = `ext-${randomUUID()}`;
    const s = await seed({ extraAccountIds: [second] });
    const h = harness();
    const e = eventFor(s, { authorId: second, author: 'alice-second' });
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('run_created');
    expect((await runsOf(s))[0]).toMatchObject({ ownerUserId: s.ownerId, triggeredByExternalId: second });
  });

  it('stores the provider user id of the person who triggered the run', async () => {
    const providerUserId = `ext-${randomUUID()}`;
    const s = await seed({ extraAccountIds: [providerUserId] });
    const h = harness();
    await processTicketEvent(h.deps, eventFor(s, { authorId: providerUserId }), 'webhook');
    expect((await runsOf(s))[0]).toMatchObject({ triggeredBy: s.author, triggeredByExternalId: providerUserId });
  });

  it('the same delivery twice is a duplicate with one run', async () => {
    const s = await seed();
    const h = harness();
    const e = eventFor(s);
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('run_created');
    expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'duplicate' });
    expect(await runsOf(s)).toHaveLength(1);
    expect(h.startRun).toHaveBeenCalledTimes(1);
  });

  it('Review Focus 1: same comment via webhook then poll yields one run and one start', async () => {
    const s = await seed();
    const h = harness();
    const first = eventFor(s, { commentId: 'shared-comment' });
    const second = eventFor(s, { commentId: 'shared-comment' });
    expect(first.deliveryId).not.toBe(second.deliveryId);
    expect((await processTicketEvent(h.deps, first, 'webhook')).outcome).toBe('run_created');
    expect((await processTicketEvent(h.deps, second, 'poll')).outcome).toBe('duplicate_comment');
    expect(await runsOf(s)).toHaveLength(1);
    expect(h.startRun).toHaveBeenCalledTimes(1);
    expect((await inboundOf(s)).map((r) => r.outcome).sort()).toEqual(['duplicate_comment', 'run_created']);
  });

  it('Review Focus 4: ignored events keep command, author and ticket_ref', async () => {
    const s = await seed();
    const h = harness();
    const noCmd = eventFor(s, { body: 'hi\n/code-review' });
    const contrib = eventFor(s, { authorTrusted: false, author: 'mallory' });
    expect((await processTicketEvent(h.deps, noCmd, 'webhook')).outcome).toBe('ignored_no_command');
    expect((await processTicketEvent(h.deps, contrib, 'webhook')).outcome).toBe('ignored_unauthorized');
    const rows = await inboundOf(s);
    const byOutcome = (o: string) => rows.find((r) => r.outcome === o);
    expect(byOutcome('ignored_no_command')).toMatchObject({ author: s.author, ticketRef: '7', command: 'hi' });
    expect(byOutcome('ignored_unauthorized')).toMatchObject({
      author: 'mallory',
      ticketRef: '7',
      command: 'code-review',
    });
    expect(byOutcome('ignored_unauthorized')?.detail).toContain('not trusted');
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it('records an unknown project once with a null org, and replays are duplicates', async () => {
    const s = await seed();
    const h = harness();
    const e = eventFor(s, { externalId: 'fake-nobody' });
    expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'ignored_unknown_project' });
    expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'duplicate' });
    const rows = await admin.query('select outcome, org_id, project_id from inbound_events where delivery_id = $1', [
      e.deliveryId,
    ]);
    expect(rows.rows).toEqual([{ outcome: 'ignored_unknown_project', org_id: null, project_id: null }]);
  });

  it('a delivery id recorded by another org does not hide the event from this org', async () => {
    const a = await seed();
    const b = await seed();
    const h = harness();
    const e = eventFor(a);
    await processTicketEvent(h.deps, e, 'webhook');
    expect((await processTicketEvent(h.deps, { ...eventFor(b), deliveryId: e.deliveryId }, 'webhook')).outcome).toBe(
      'run_created',
    );
    expect(await runsOf(b)).toHaveLength(1);
  });

  it('skips resolution when the project is known', async () => {
    const s = await seed();
    const h = harness();
    const e = eventFor(s, { externalId: 'whatever', path: 'elsewhere/x' });
    const r = await processTicketEvent(h.deps, e, 'poll', { orgId: s.orgId, projectId: s.projectId });
    expect(r.outcome).toBe('run_created');
    expect((await runsOf(s))[0]?.triggerSource).toBe('polling');
  });

  it('guards: max runs per ticket and an active run of the same skill', async () => {
    const s = await seed({ maxRunsPerTicket: 1 });
    const h = harness();
    expect((await processTicketEvent(h.deps, eventFor(s), 'webhook')).outcome).toBe('run_created');
    expect((await processTicketEvent(h.deps, eventFor(s), 'webhook')).outcome).toBe('ignored_max_runs');
    const t = await seed();
    expect((await processTicketEvent(h.deps, eventFor(t), 'webhook')).outcome).toBe('run_created');
    expect((await processTicketEvent(h.deps, eventFor(t), 'webhook')).outcome).toBe('ignored_active_run');
    await withOrg(db, t.orgId, (tx) =>
      tx.update(runs).set({ status: 'succeeded' }).where(eq(runs.projectId, t.projectId)),
    );
    expect((await processTicketEvent(h.deps, eventFor(t), 'webhook')).outcome).toBe('run_created');
  });

  it('a prompt rule copies its prompt onto the run with a null skill name', async () => {
    const s = await seed({ prompt: 'Triage this.\nAdd labels.' });
    const r = await processTicketEvent(harness().deps, eventFor(s), 'webhook');
    expect(r.outcome).toBe('run_created');
    const [run] = await runsOf(s);
    const [rule] = await withOrg(db, s.orgId, (tx) => tx.select().from(rules).where(eq(rules.projectId, s.projectId)));
    expect(run).toMatchObject({ prompt: 'Triage this.\nAdd labels.', skillName: null, ruleId: rule?.id });
  });

  it('a rule that names an effort freezes it on the run', async () => {
    const s = await seed({ effort: 'high' });
    const { deps } = harness();
    await processTicketEvent(deps, eventFor(s), 'webhook');
    expect((await runsOf(s))[0]?.effort).toBe('high');
  });

  it('a rule with no effort leaves the run effort null', async () => {
    const s = await seed({ effort: null });
    const { deps } = harness();
    await processTicketEvent(deps, eventFor(s), 'webhook');
    expect((await runsOf(s))[0]?.effort).toBeNull();
  });

  it('a rule that names a model freezes it on the run', async () => {
    const s = await seed({ model: 'haiku', agentModel: 'sonnet' });
    const { deps } = harness();
    await processTicketEvent(deps, eventFor(s), 'webhook');
    expect((await runsOf(s))[0]?.model).toBe('haiku');
  });

  it('a rule that follows the default copies the agent default model at intake', async () => {
    const s = await seed({ model: null, agentModel: 'opus' });
    const { deps } = harness();
    await processTicketEvent(deps, eventFor(s), 'webhook');
    expect((await runsOf(s))[0]?.model).toBe('opus');
  });

  it('a run already queued keeps its model when the default changes', async () => {
    const s = await seed({ model: null, agentModel: 'sonnet' });
    const { deps } = harness();
    await processTicketEvent(deps, eventFor(s), 'webhook');
    await withOrg(db, s.orgId, (tx) =>
      tx.update(agents).set({ model: 'opus' }).where(eq(agents.projectId, s.projectId)),
    );
    expect((await runsOf(s))[0]?.model).toBe('sonnet');
  });

  it('guards: an active run of the same prompt rule', async () => {
    const t = await seed({ prompt: 'Triage this.' });
    const h = harness();
    expect((await processTicketEvent(h.deps, eventFor(t), 'webhook')).outcome).toBe('run_created');
    expect((await processTicketEvent(h.deps, eventFor(t), 'webhook')).outcome).toBe('ignored_active_run');
    await withOrg(db, t.orgId, (tx) =>
      tx.update(runs).set({ status: 'succeeded' }).where(eq(runs.projectId, t.projectId)),
    );
    expect((await processTicketEvent(h.deps, eventFor(t), 'webhook')).outcome).toBe('run_created');
  });

  it('label-filtered rules use the fetched ticket', async () => {
    const s = await seed({ labelFilter: ['bug'] });
    const h = harness();
    expect((await processTicketEvent(h.deps, eventFor(s), 'webhook')).outcome).toBe('run_created');
    const t = await seed({ labelFilter: ['docs'] });
    expect((await processTicketEvent(h.deps, eventFor(t), 'webhook')).outcome).toBe('ignored_labels');
  });

  it('numbers runs 1..5 per project under concurrent inserts', async () => {
    const s = await seed();
    const h = harness();
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => processTicketEvent(h.deps, eventFor(s, { ticketRef: String(100 + n) }), 'webhook')),
    );
    expect(results.every((r) => r.outcome === 'run_created')).toBe(true);
    const numbers = (await runsOf(s)).map((r) => r.number).sort();
    expect(numbers).toEqual([1, 2, 3, 4, 5]);
    expect(h.startRun).toHaveBeenCalledTimes(5);
  });
});

/** Sets the org's status through the admin pool, creating the organization row when the seed has none. */
async function setOrgStatus(orgId: string, status: 'active' | 'suspended'): Promise<void> {
  await admin.query(
    `insert into organization (id, name, slug, created_at, status, suspended_at)
     values ($1, $1, $1, now(), $2, case when $2 = 'suspended' then now() end)
     on conflict (id) do update set status = excluded.status, suspended_at = excluded.suspended_at`,
    [orgId, status],
  );
}

describe('processSpawnerFiring', () => {
  const CRON = '0 9 * * *';
  const ZONE = 'Asia/Saigon';
  const T0 = new Date('2026-11-12T02:00:00.000Z');
  const T1 = new Date('2026-11-13T02:00:00.000Z');

  function spawnerHarness(opts: { installed?: boolean } = {}) {
    const startRun = vi.fn(async (_orgId: string, _runId: string) => {});
    const warn = vi.fn();
    const info = vi.fn();
    const code = {
      checkoutRef: (t: { kind: string; ref: string; defaultBranch?: string }) =>
        t.kind === 'pr' ? `refs/pull/${t.ref}/head` : (t.defaultBranch ?? 'main'),
    } as unknown as CodePart;
    const host = makeHost({ board: {} as BoardPart, code }, opts.installed ?? true);
    const deps: SpawnerFiringDeps = { db, host, startRun, pod: POD, log: { warn, info } };
    return { deps, startRun, warn, info };
  }

  async function addSpawner(
    s: Seed,
    over: {
      name?: string;
      enabled?: boolean;
      owner?: string | null;
      type?: 'schedule' | 'command';
      noConfig?: boolean;
      prompt?: string;
    } = {},
  ): Promise<string> {
    const type = over.type ?? 'schedule';
    const name = over.name ?? `Nightly ${randomUUID().slice(0, 8)}`;
    const [row] = await withOrg(db, s.orgId, (tx) =>
      tx
        .insert(rules)
        .values({
          orgId: s.orgId,
          projectId: s.projectId,
          name,
          triggerType: type,
          triggerConfig: over.noConfig
            ? null
            : type === 'schedule'
              ? { cron: CRON, timeZone: ZONE }
              : { command: `cmd-${randomUUID().slice(0, 8)}`, target: 'any', labelFilter: [] },
          command: null,
          ownerUserId: over.owner === undefined ? s.ownerId : over.owner,
          ...(over.prompt !== undefined ? { skillName: null, prompt: over.prompt } : { skillName: 'update-docs' }),
          enabled: over.enabled ?? true,
        })
        .returning({ id: rules.id }),
    );
    return row!.id;
  }

  const fire = (
    h: ReturnType<typeof spawnerHarness>,
    s: Seed,
    spawnerId: string,
    over: Partial<SpawnerFiringInput> = {},
  ) =>
    processSpawnerFiring(h.deps, {
      orgId: s.orgId,
      projectId: s.projectId,
      spawnerId,
      scheduledFor: T0,
      source: 'schedule',
      ...over,
    });

  const grant = (s: Seed, userId: string, role: 'member' | 'viewer') =>
    withOrg(db, s.orgId, (tx) =>
      tx
        .insert(roleAssignments)
        .values({ orgId: s.orgId, userId, roleId: s.roleIds[role]!, scopeType: 'project', projectId: s.projectId }),
    );

  const finishRuns = (s: Seed) =>
    withOrg(db, s.orgId, (tx) => tx.update(runs).set({ status: 'succeeded' }).where(eq(runs.projectId, s.projectId)));

  it('BR-23, BR-26: starts a ticketless run on the default branch, with the trigger snapshot and frozen names', async () => {
    const s = await seed();
    await withOrg(db, s.orgId, (tx) =>
      tx.update(projects).set({ defaultBranch: 'develop' }).where(eq(projects.id, s.projectId)),
    );
    const id = await addSpawner(s, { name: 'Nightly docs' });
    const h = spawnerHarness();

    const r = await fire(h, s, id);

    expect(r).toEqual({ outcome: 'started', runId: expect.any(String) });
    const [run] = await runsOf(s);
    expect(run).toMatchObject({
      id: (r as { runId: string }).runId,
      orgId: s.orgId,
      projectId: s.projectId,
      ruleId: id,
      ruleName: 'Nightly docs',
      triggerSource: 'schedule',
      triggerType: 'schedule',
      triggerConfig: { cron: CRON, timeZone: ZONE, scheduledFor: '2026-11-12T02:00:00Z' },
      command: null,
      args: null,
      ticketRef: null,
      ticketKind: null,
      ticketTitle: null,
      ticketUrl: null,
      ticketSide: 'code',
      ticketLabels: [],
      checkoutRef: 'develop',
      status: 'queued',
      ownerUserId: s.ownerId,
      triggeredBy: s.author,
      triggeredByExternalId: null,
      skillName: 'update-docs',
      prompt: null,
      promptTemplate: DEFAULT_SCHEDULE_PROMPT_TEMPLATE,
      agentName: 'default',
      model: 'sonnet',
      // No runner in the project: no size is recorded either.
      runnerId: null,
      runnerSize: null,
    });
    expect(h.startRun).toHaveBeenCalledTimes(1);
    expect(h.startRun).toHaveBeenCalledWith(s.orgId, run!.id);
  });

  it('BR-23: a custom-prompt spawner copies its prompt onto the run', async () => {
    const s = await seed();
    const id = await addSpawner(s, { prompt: 'Tidy the docs.' });
    await fire(spawnerHarness(), s, id);
    expect(await runsOf(s)).toMatchObject([{ skillName: null, prompt: 'Tidy the docs.' }]);
  });

  it('BR-29: the run keeps the spawner name and the person name when they change afterwards', async () => {
    const s = await seed();
    const id = await addSpawner(s, { name: 'Before' });
    await fire(spawnerHarness(), s, id);
    await withOrg(db, s.orgId, (tx) => tx.update(rules).set({ name: 'After' }).where(eq(rules.id, id)));
    await admin.query(`update "user" set name = 'Renamed' where id = $1`, [s.ownerId]);
    expect(await runsOf(s)).toMatchObject([{ ruleName: 'Before', triggerConfig: { cron: CRON } }]);
    expect((await runsOf(s))[0]!.triggeredBy).toBe(s.author);
  });

  it('logs the outcome with ids only', async () => {
    const s = await seed();
    const id = await addSpawner(s);
    const h = spawnerHarness();
    await fire(h, s, id);
    expect(h.info).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: s.orgId,
        projectId: s.projectId,
        spawnerId: id,
        scheduledFor: '2026-11-12T02:00:00Z',
        outcome: 'started',
      }),
      'spawner fired',
    );
    await fire(h, s, id, { scheduledFor: T1 });
    expect(h.info).toHaveBeenCalledWith(
      expect.objectContaining({ spawnerId: id, outcome: 'skipped', reason: 'active_run' }),
      'spawner firing skipped',
    );
  });

  describe('skips (BR-25, BR-32)', () => {
    it('an Off spawner starts nothing and is not caught up later', async () => {
      const s = await seed();
      const id = await addSpawner(s, { enabled: false });
      const h = spawnerHarness();
      expect(await fire(h, s, id)).toEqual({ outcome: 'skipped', reason: 'off' });
      expect(await runsOf(s)).toHaveLength(0);
      expect(h.startRun).not.toHaveBeenCalled();
    });

    it('a command spawner is not a schedule', async () => {
      const s = await seed();
      const id = await addSpawner(s, { type: 'command' });
      expect(await fire(spawnerHarness(), s, id)).toEqual({ outcome: 'skipped', reason: 'not_schedule' });
      expect(await runsOf(s)).toHaveLength(0);
    });

    it('a spawner that is gone, or has no trigger_config, is skipped as gone', async () => {
      const s = await seed();
      const noConfig = await addSpawner(s, { noConfig: true });
      const h = spawnerHarness();
      expect(await fire(h, s, randomUUID())).toEqual({ outcome: 'skipped', reason: 'gone' });
      expect(await fire(h, s, noConfig)).toEqual({ outcome: 'skipped', reason: 'gone' });
      expect(await runsOf(s)).toHaveLength(0);
    });

    it('a project that is gone is skipped as gone', async () => {
      const s = await seed();
      const id = await addSpawner(s);
      expect(await fire(spawnerHarness(), s, id, { projectId: randomUUID() })).toEqual({
        outcome: 'skipped',
        reason: 'gone',
      });
    });

    it('a spawner of org A never creates a run in org B', async () => {
      const a = await seed();
      const b = await seed();
      const id = await addSpawner(a);
      const h = spawnerHarness();
      expect(await fire(h, b, id, { projectId: a.projectId })).toEqual({ outcome: 'skipped', reason: 'gone' });
      expect(await fire(h, b, id)).toEqual({ outcome: 'skipped', reason: 'gone' });
      expect(await runsOf(a)).toHaveLength(0);
      expect(await runsOf(b)).toHaveLength(0);
      expect(h.startRun).not.toHaveBeenCalled();
    });

    it('BR-30: a run of the spawner that is not final skips the next firing; a final one does not', async () => {
      const s = await seed();
      const id = await addSpawner(s);
      const h = spawnerHarness();
      expect((await fire(h, s, id)).outcome).toBe('started');
      expect(await fire(h, s, id, { scheduledFor: T1 })).toEqual({ outcome: 'skipped', reason: 'active_run' });
      expect(await runsOf(s)).toHaveLength(1);
      await finishRuns(s);
      expect((await fire(h, s, id, { scheduledFor: T1 })).outcome).toBe('started');
      expect(await runsOf(s)).toHaveLength(2);
    });

    it.each(FINAL_RUN_STATUSES)('BR-30: a %s run does not hold the next firing back', async (status) => {
      const s = await seed();
      const id = await addSpawner(s);
      const h = spawnerHarness();
      expect((await fire(h, s, id)).outcome).toBe('started');
      await withOrg(db, s.orgId, (tx) => tx.update(runs).set({ status }).where(eq(runs.projectId, s.projectId)));
      expect((await fire(h, s, id, { scheduledFor: T1 })).outcome).toBe('started');
    });
  });

  describe('paused (BR-28), each starts nothing', () => {
    it.each([
      ['org suspended', 'org_suspended'],
      ['connection needs reconnecting', 'connection'],
      ['owner removed from the project', 'owner_cannot_run'],
      ['owner without run:create', 'owner_cannot_run'],
      ['owner removed from the spawner', 'owner_cannot_run'],
      ['plugin not installed', 'connection'],
    ] as const)('%s', async (cause, reason) => {
      const s = await seed({
        ...(cause === 'connection needs reconnecting' ? { connectionStatus: 'revoked' } : {}),
        ...(cause === 'owner without run:create' ? { role: 'viewer' as const } : {}),
        ...(cause === 'owner removed from the project' ? { role: 'none' as const } : {}),
      });
      const id = await addSpawner(s, { owner: cause === 'owner removed from the spawner' ? null : s.ownerId });
      if (cause === 'org suspended') await setOrgStatus(s.orgId, 'suspended');
      const h = spawnerHarness({ installed: cause !== 'plugin not installed' });

      expect(await fire(h, s, id)).toEqual({ outcome: 'paused', reason });

      expect(await runsOf(s)).toHaveLength(0);
      expect(h.startRun).not.toHaveBeenCalled();
    });

    it('clears when the cause is fixed: the next firing starts a run', async () => {
      const s = await seed();
      const id = await addSpawner(s);
      await setOrgStatus(s.orgId, 'suspended');
      const h = spawnerHarness();
      expect(await fire(h, s, id)).toEqual({ outcome: 'paused', reason: 'org_suspended' });
      await setOrgStatus(s.orgId, 'active');
      expect((await fire(h, s, id, { scheduledFor: T1 })).outcome).toBe('started');
    });

    it('an owner with run:create gets a run owned by them, not by the person who saved the project', async () => {
      const s = await seed({ role: 'none' });
      const other = await makeUser(`bob-${randomUUID().slice(0, 8)}`);
      await grant(s, other, 'member');
      const id = await addSpawner(s, { owner: other });
      expect((await fire(spawnerHarness(), s, id)).outcome).toBe('started');
      expect(await runsOf(s)).toMatchObject([{ ownerUserId: other }]);
    });

    it('spawnerPauseReason: the owner is not checked for a command spawner', async () => {
      const s = await seed({ role: 'none' });
      const h = spawnerHarness();
      const reasonFor = (triggerType: 'command' | 'schedule') =>
        withOrg(db, s.orgId, (tx) =>
          spawnerPauseReason(tx, {
            orgId: s.orgId,
            projectId: s.projectId,
            triggerType,
            ownerUserId: s.ownerId,
            registry: h.deps.host.registry,
          }),
        );
      expect(await reasonFor('command')).toBeNull();
      expect(await reasonFor('schedule')).toBe('owner_cannot_run');
    });
  });

  describe('once per firing (BR-27)', () => {
    it('the same scheduledFor twice gives one run and outcome duplicate', async () => {
      const s = await seed();
      const id = await addSpawner(s);
      const h = spawnerHarness();
      expect((await fire(h, s, id)).outcome).toBe('started');
      expect(await fire(h, s, id)).toEqual({ outcome: 'duplicate' });
      await finishRuns(s);
      expect(await fire(h, s, id)).toEqual({ outcome: 'duplicate' });
      expect(await runsOf(s)).toHaveLength(1);
      expect(h.startRun).toHaveBeenCalledTimes(1);
    });

    it('a firing and a Run now at once give one run (row lock)', async () => {
      const s = await seed();
      const id = await addSpawner(s);
      const h = spawnerHarness();
      const results = await Promise.all([
        fire(h, s, id),
        fire(h, s, id, { source: 'manual', scheduledFor: null, actorUserId: s.ownerId }),
      ]);
      expect(results.map((r) => r.outcome).sort()).toEqual(['skipped', 'started']);
      expect(await runsOf(s)).toHaveLength(1);
      expect(h.startRun).toHaveBeenCalledTimes(1);
    });

    it('two equal firings at once give one run', async () => {
      const s = await seed();
      const id = await addSpawner(s);
      const h = spawnerHarness();
      const results = await Promise.all([fire(h, s, id), fire(h, s, id)]);
      expect(results.map((r) => r.outcome).sort()).toEqual(['duplicate', 'started']);
      expect(await runsOf(s)).toHaveLength(1);
    });
  });

  describe('Run now (BR-33)', () => {
    const manual = (actorUserId: string): Partial<SpawnerFiringInput> => ({
      source: 'manual',
      scheduledFor: null,
      actorUserId,
    });

    it('on an Off spawner starts a run owned by the presser, with no scheduledFor', async () => {
      const s = await seed();
      const presser = await makeUser(`carol-${randomUUID().slice(0, 8)}`);
      await grant(s, presser, 'member');
      const id = await addSpawner(s, { enabled: false });
      const h = spawnerHarness();

      const r = await fire(h, s, id, manual(presser));

      expect(r.outcome).toBe('started');
      const [run] = await runsOf(s);
      expect(run).toMatchObject({
        triggerSource: 'manual',
        triggerType: 'schedule',
        ownerUserId: presser,
        triggeredBy: expect.stringContaining('carol-'),
        ruleName: expect.any(String),
      });
      expect(run!.triggerConfig).toEqual({ cron: CRON, timeZone: ZONE });
    });

    it('a second Run now after the first ended is not a duplicate', async () => {
      const s = await seed();
      const id = await addSpawner(s);
      const h = spawnerHarness();
      expect((await fire(h, s, id, manual(s.ownerId))).outcome).toBe('started');
      expect(await fire(h, s, id, manual(s.ownerId))).toEqual({ outcome: 'skipped', reason: 'active_run' });
      await finishRuns(s);
      expect((await fire(h, s, id, manual(s.ownerId))).outcome).toBe('started');
      expect(await runsOf(s)).toHaveLength(2);
    });

    it('the presser replaces the owner: a presser without run:create is paused, whatever the owner holds', async () => {
      const s = await seed();
      const viewer = await makeUser(`dave-${randomUUID().slice(0, 8)}`);
      await grant(s, viewer, 'viewer');
      const id = await addSpawner(s);
      expect(await fire(spawnerHarness(), s, id, manual(viewer))).toEqual({
        outcome: 'paused',
        reason: 'owner_cannot_run',
      });
      expect(await runsOf(s)).toHaveLength(0);
    });

    it('is still paused by a suspended org', async () => {
      const s = await seed();
      const id = await addSpawner(s);
      await setOrgStatus(s.orgId, 'suspended');
      expect(await fire(spawnerHarness(), s, id, manual(s.ownerId))).toEqual({
        outcome: 'paused',
        reason: 'org_suspended',
      });
    });
  });

  describe('processSpawnerFiring: prompt template snapshot', () => {
    const save = (purpose: 'ticket-execution' | 'schedule-execution', template: string) =>
      db.orm
        .insert(platformPromptTemplates)
        .values({ purpose, template, updatedBy: 'seed-admin' })
        .onConflictDoUpdate({ target: platformPromptTemplates.purpose, set: { template } });
    const clear = () => db.orm.delete(platformPromptTemplates);
    afterEach(async () => {
      await clear();
    });

    describe.each(['schedule', 'manual'] as const)('source %s', (source) => {
      async function spawner() {
        const s = await seed();
        const id = await addSpawner(s);
        const h = spawnerHarness();
        let tick = 0;
        /** Fires once, returns the stored run id, and ends the run so the next firing can start. */
        const start = async () => {
          const scheduledFor = new Date(T0.getTime() + tick++ * 86_400_000);
          const over: Partial<SpawnerFiringInput> =
            source === 'manual' ? { source, scheduledFor: null, actorUserId: s.ownerId } : { source, scheduledFor };
          const r = await fire(h, s, id, over);
          if (r.outcome !== 'started') throw new Error(`not started: ${r.outcome}`);
          await finishRuns(s);
          return r.runId;
        };
        const templateOf = async (runId: string) => (await runsOf(s)).find((r) => r.id === runId)?.promptTemplate;
        return { start, templateOf };
      }

      it('stores the built-in default when nothing is saved', async () => {
        await clear();
        const { start, templateOf } = await spawner();
        expect(await templateOf(await start())).toBe(DEFAULT_SCHEDULE_PROMPT_TEMPLATE);
      });

      it('stores the saved schedule template as is', async () => {
        await save('schedule-execution', 'Scheduled marker A for {{repository}}.');
        const { start, templateOf } = await spawner();
        expect(await templateOf(await start())).toBe('Scheduled marker A for {{repository}}.');
      });

      it('a later save leaves the first run and reaches the second', async () => {
        await save('schedule-execution', 'Scheduled marker A for {{repository}}.');
        const { start, templateOf } = await spawner();
        const first = await start();
        await save('schedule-execution', 'Scheduled marker B for {{repository}}.');
        const second = await start();
        expect(await templateOf(first)).toBe('Scheduled marker A for {{repository}}.');
        expect(await templateOf(second)).toBe('Scheduled marker B for {{repository}}.');
      });

      it('after the row is deleted the first run keeps its text and a new run has the default', async () => {
        await save('schedule-execution', 'Scheduled marker A for {{repository}}.');
        const { start, templateOf } = await spawner();
        const first = await start();
        await clear();
        const second = await start();
        expect(await templateOf(first)).toBe('Scheduled marker A for {{repository}}.');
        expect(await templateOf(second)).toBe(DEFAULT_SCHEDULE_PROMPT_TEMPLATE);
      });
    });

    it('with both purposes saved, a ticket run stores the ticket text and a firing the schedule text', async () => {
      await save('ticket-execution', 'Ticket text {{ticket_url}}');
      await save('schedule-execution', 'Schedule text {{repository}}');
      const s = await seed();
      await processTicketEvent(harness().deps, eventFor(s, { ticketRef: '7' }), 'webhook');
      const r = await fire(spawnerHarness(), s, await addSpawner(s));
      expect(r.outcome).toBe('started');
      const stored = await runsOf(s);
      expect(stored.find((run) => run.ticketRef === '7')?.promptTemplate).toBe('Ticket text {{ticket_url}}');
      expect(stored.find((run) => run.triggerType === 'schedule')?.promptTemplate).toBe('Schedule text {{repository}}');
    });
  });
});

describe('processTicketEvent: agent resolution (BR-26, BR-34, BR-36, BR-37, BR-42)', () => {
  const setRuleAgent = (s: Seed, agentId: string | null) =>
    withOrg(db, s.orgId, (tx) => tx.update(rules).set({ agentId }).where(eq(rules.projectId, s.projectId)));
  const addAgentTo = (s: Seed, name: string, model: string) =>
    withOrg(db, s.orgId, async (tx) => {
      const [a] = await tx
        .insert(agents)
        .values({ orgId: s.orgId, projectId: s.projectId, name, provider: 'claude', model, isDefault: false })
        .returning({ id: agents.id });
      return a!.id;
    });
  const defaultAgent = (s: Seed) =>
    withOrg(db, s.orgId, async (tx) => {
      const [a] = await tx.select({ id: agents.id }).from(agents).where(eq(agents.projectId, s.projectId));
      return a!.id;
    });

  it('a rule with no agent runs on the default at that moment and stores its name and model', async () => {
    const s = await seed({ model: null, agentModel: 'opus' });
    await setRuleAgent(s, null);
    const defId = await defaultAgent(s);
    const r = await processTicketEvent(harness().deps, eventFor(s), 'webhook');
    expect(r.outcome).toBe('run_created');
    expect((await runsOf(s))[0]).toMatchObject({ agentId: defId, agentName: 'default', model: 'opus' });
  });

  it('a rule naming agent B runs on B', async () => {
    const s = await seed({ model: null });
    const b = await addAgentTo(s, 'agent-b', 'haiku');
    await setRuleAgent(s, b);
    await processTicketEvent(harness().deps, eventFor(s), 'webhook');
    expect((await runsOf(s))[0]).toMatchObject({ agentId: b, agentName: 'agent-b', model: 'haiku' });
  });

  it('changing the default or the rule afterwards leaves the queued run on A', async () => {
    const s = await seed({ model: null });
    await setRuleAgent(s, null);
    const a = await defaultAgent(s);
    await processTicketEvent(harness().deps, eventFor(s), 'webhook');
    const b = await addAgentTo(s, 'agent-b', 'haiku');
    await withOrg(db, s.orgId, async (tx) => {
      await tx.update(agents).set({ isDefault: false }).where(eq(agents.id, a));
      await tx.update(agents).set({ isDefault: true }).where(eq(agents.id, b));
      await tx.update(rules).set({ agentId: b }).where(eq(rules.projectId, s.projectId));
    });
    expect((await runsOf(s))[0]).toMatchObject({ agentId: a, agentName: 'default' });
  });

  it("a rule's own model still wins over the agent's", async () => {
    const s = await seed({ model: 'haiku', agentModel: 'opus' });
    await setRuleAgent(s, null);
    await processTicketEvent(harness().deps, eventFor(s), 'webhook');
    expect((await runsOf(s))[0]?.model).toBe('haiku');
  });

  it('a missing default is a routing error and writes no run', async () => {
    const s = await seed({ model: null });
    await setRuleAgent(s, null);
    await withOrg(db, s.orgId, (tx) =>
      tx.update(agents).set({ isDefault: false }).where(eq(agents.projectId, s.projectId)),
    );
    const r = await processTicketEvent(harness().deps, eventFor(s), 'webhook');
    expect(r.outcome).toBe('error');
    expect(await runsOf(s)).toHaveLength(0);
  });

  it('a rule whose agent belongs to another project is never run', async () => {
    const s = await seed({ model: null });
    const other = await seed({ model: null });
    const foreign = await withOrg(db, other.orgId, async (tx) => {
      const [a] = await tx.select({ id: agents.id }).from(agents).where(eq(agents.projectId, other.projectId));
      return a!.id;
    });
    await setRuleAgent(s, foreign);
    const r = await processTicketEvent(harness().deps, eventFor(s), 'webhook');
    expect(r.outcome).toBe('error');
    expect(await runsOf(s)).toHaveLength(0);
    expect(await runsOf(other)).toHaveLength(0);
  });

  it('a rule whose agent belongs to another project of the same org is never run', async () => {
    const s = await seed({ model: null });
    const sibling = await withOrg(db, s.orgId, async (tx) => {
      const [conn] = await tx.select({ id: connections.id }).from(connections);
      const [np] = await tx
        .insert(projects)
        .values({
          orgId: s.orgId,
          name: 'sibling',
          repoPath: `acme/sibling-${randomUUID()}`,
          codeConnectionId: conn!.id,
          boardConnectionId: conn!.id,
        })
        .returning({ id: projects.id });
      const [a] = await tx
        .insert(agents)
        .values({
          orgId: s.orgId,
          projectId: np!.id,
          name: 'sibling-agent',
          provider: 'claude',
          model: 'haiku',
          isDefault: true,
        })
        .returning({ id: agents.id });
      return a!.id;
    });
    await setRuleAgent(s, sibling);
    const r = await processTicketEvent(harness().deps, eventFor(s), 'webhook');
    expect(r.outcome).toBe('error');
    expect(await runsOf(s)).toHaveLength(0);
  });

  it('a rename after queue leaves runs.agent_name unchanged', async () => {
    const s = await seed({ model: null });
    await processTicketEvent(harness().deps, eventFor(s), 'webhook');
    await withOrg(db, s.orgId, (tx) =>
      tx.update(agents).set({ name: 'renamed' }).where(eq(agents.projectId, s.projectId)),
    );
    expect((await runsOf(s))[0]?.agentName).toBe('default');
  });
});

describe('processTicketEvent: one installation linked by several orgs (ADR-0106)', () => {
  it('one delivery starts a run in every org that has a project for the repo, each in its own org', async () => {
    const a = await seed();
    const b = await seed({ like: a });
    const h = harness();
    const r = await processTicketEvent(h.deps, eventFor(a), 'webhook');
    expect(r.outcome).toBe('run_created');
    const [runA] = await runsOf(a);
    const [runB] = await runsOf(b);
    expect(runA).toMatchObject({ orgId: a.orgId, projectId: a.projectId, status: 'queued' });
    expect(runB).toMatchObject({ orgId: b.orgId, projectId: b.projectId, status: 'queued' });
    expect(h.startRun).toHaveBeenCalledTimes(2);
    expect(h.startRun).toHaveBeenCalledWith(a.orgId, runA!.id);
    expect(h.startRun).toHaveBeenCalledWith(b.orgId, runB!.id);
    // Each org sees only its own delivery row.
    expect(await inboundOf(a)).toHaveLength(1);
    expect(await inboundOf(b)).toHaveLength(1);
    expect(await withOrg(db, a.orgId, (tx) => tx.select().from(inboundEvents))).toHaveLength(1);
  });

  it('a replayed delivery is a duplicate in every org: no new runs', async () => {
    const a = await seed();
    const b = await seed({ like: a });
    const h = harness();
    const e = eventFor(a);
    await processTicketEvent(h.deps, e, 'webhook');
    expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'duplicate' });
    expect(await runsOf(a)).toHaveLength(1);
    expect(await runsOf(b)).toHaveLength(1);
    expect(h.startRun).toHaveBeenCalledTimes(2);
  });

  it('a failure in the first org does not stop the others, and the retry finishes only the failed org', async () => {
    const a = await seed();
    const b = await seed({ like: a });
    const failA = vi.fn(async (orgId: string, _runId: string) => {
      if (orgId === a.orgId) throw new Error('temporal down');
    });
    const h = harness({ startRun: failA });
    const e = eventFor(a);
    await expect(processTicketEvent(h.deps, e, 'webhook')).rejects.toThrow('temporal down');
    expect(await runsOf(b)).toHaveLength(1);
    expect(failA).toHaveBeenCalledWith(b.orgId, (await runsOf(b))[0]!.id);
    // The run row of the failing org is committed (the outbox sweep starts it); a replay does not duplicate anything.
    expect(await runsOf(a)).toHaveLength(1);
    expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'duplicate' });
    expect(await runsOf(a)).toHaveLength(1);
    expect(await runsOf(b)).toHaveLength(1);
  });

  it('a commenter who may not run commands in one org starts a run in the other only', async () => {
    const a = await seed();
    const b = await seed({ like: a, role: 'none' });
    const h = harness();
    const r = await processTicketEvent(h.deps, eventFor(a), 'webhook');
    expect(r.outcome).toBe('run_created');
    expect(await runsOf(a)).toHaveLength(1);
    expect(await runsOf(b)).toHaveLength(0);
    expect((await inboundOf(b))[0]?.outcome).toMatch(/^ignored_owner/);
    expect(h.startRun).toHaveBeenCalledExactlyOnceWith(a.orgId, (await runsOf(a))[0]!.id);
  });

  it('a suspended org ignores the event while the other org still runs it', async () => {
    const a = await seed();
    const b = await seed({ like: a });
    await setOrgStatus(b.orgId, 'suspended');
    const h = harness();
    expect((await processTicketEvent(h.deps, eventFor(a), 'webhook')).outcome).toBe('run_created');
    expect(await runsOf(b)).toHaveLength(0);
    expect((await inboundOf(b))[0]?.outcome).toBe('ignored_org_suspended');
  });
});

describe('processTicketEvent: a project with a side not set', () => {
  it.each(['repository', 'board'] as const)(
    'a delivery for a project with no %s starts no run, replies nothing and records nothing',
    async (missing) => {
      // Without a board, only a comment of a board elsewhere has nowhere to go: a repository issue starts a run (BR-3).
      const s = await seed({ separateCode: missing === 'board' });
      await withOrg(db, s.orgId, (tx) =>
        tx
          .update(projects)
          .set(
            missing === 'repository'
              ? { codeConnectionId: null, repoPath: '' }
              : { boardConnectionId: null, boardPath: '' },
          )
          .where(eq(projects.id, s.projectId)),
      );
      const h = harness();
      const r = await processTicketEvent(h.deps, eventFor(s), 'webhook');
      expect(r.outcome).toBe('ignored_unknown_project');
      expect(await runsOf(s)).toHaveLength(0);
      expect(await inboundOf(s)).toHaveLength(0);
      expect(h.startRun).not.toHaveBeenCalled();
      expect(h.getTicket).not.toHaveBeenCalled();
      expect(h.comment).not.toHaveBeenCalled();
      expect(h.commentOnChangeRequest).not.toHaveBeenCalled();
      expect(h.deliverReply).not.toHaveBeenCalled();
    },
  );
});

describe('processTicketEvent: suspended organization (BR-39, BR-42)', () => {
  it.each(['webhook', 'poll'] as const)(
    'a command on a suspended org is recorded as ignored_org_suspended and starts no run (%s)',
    async (channel) => {
      const s = await seed();
      await setOrgStatus(s.orgId, 'suspended');
      const h = harness();
      const r = await processTicketEvent(h.deps, eventFor(s), channel);
      expect(r).toEqual({ outcome: 'ignored_org_suspended' });
      expect(await runsOf(s)).toHaveLength(0);
      expect(h.startRun).not.toHaveBeenCalled();
      expect(h.getTicket).not.toHaveBeenCalled();
      expect(await inboundOf(s)).toMatchObject([
        { outcome: 'ignored_org_suspended', channel, orgId: s.orgId, projectId: s.projectId },
      ]);
    },
  );

  it('the same command on an active org creates a run', async () => {
    const s = await seed();
    await setOrgStatus(s.orgId, 'active');
    const r = await processTicketEvent(harness().deps, eventFor(s), 'webhook');
    expect(r.outcome).toBe('run_created');
  });

  it('a suspended org does not change another org: only its own events are ignored', async () => {
    const a = await seed();
    const b = await seed();
    await setOrgStatus(a.orgId, 'suspended');
    await setOrgStatus(b.orgId, 'active');
    expect((await processTicketEvent(harness().deps, eventFor(a), 'webhook')).outcome).toBe('ignored_org_suspended');
    expect((await processTicketEvent(harness().deps, eventFor(b), 'webhook')).outcome).toBe('run_created');
  });

  it('after reactivation the earlier comment starts nothing and a new comment starts a run', async () => {
    const s = await seed();
    await setOrgStatus(s.orgId, 'suspended');
    const h = harness();
    const earlier = eventFor(s);
    await processTicketEvent(h.deps, earlier, 'poll');
    await setOrgStatus(s.orgId, 'active');
    expect(await processTicketEvent(h.deps, earlier, 'poll')).toEqual({ outcome: 'duplicate' });
    expect(await runsOf(s)).toHaveLength(0);
    expect((await processTicketEvent(h.deps, eventFor(s), 'poll')).outcome).toBe('run_created');
    expect(await runsOf(s)).toHaveLength(1);
  });
});

describe('processTicketEvent: run owner', () => {
  const ORIGIN_START = '2026-11-11T23:00:00Z';
  const BOT_AT = '2026-11-12T00:00:00Z';

  /** A running run of the commenter on ticket 7 with no skill, so it does not trip the active-run guard. */
  const originRun = (s: Seed, over: { ownerUserId?: string | null; ticketRef?: string } = {}) =>
    withOrg(db, s.orgId, async (tx) => {
      const [r] = await tx
        .insert(runs)
        .values({
          orgId: s.orgId,
          projectId: s.projectId,
          command: 'origin',
          ticketRef: over.ticketRef ?? '7',
          ticketKind: 'issue',
          checkoutRef: 'main',
          triggerSource: 'webhook',
          status: 'running',
          ownerUserId: over.ownerUserId === undefined ? s.ownerId : over.ownerUserId,
          startedAt: new Date(ORIGIN_START),
        })
        .returning({ id: runs.id });
      return r!.id;
    });
  const outcomes = async (s: Seed) => (await inboundOf(s)).map((r) => r.outcome);
  /** The run says it posted the comment `e` (a claim stored by the worker from the pod log). */
  const claim = (s: Seed, runId: string, e: { commentId: string }) =>
    seedClaim(db, { orgId: s.orgId, projectId: s.projectId, runId, commentId: e.commentId });

  it('the run belongs to the linked commenter and has no origin run', async () => {
    const s = await seed();
    const h = harness();
    expect((await processTicketEvent(h.deps, eventFor(s), 'webhook')).outcome).toBe('run_created');
    expect((await runsOf(s))[0]).toMatchObject({ ownerUserId: s.ownerId, originRunId: null });
  });

  it('logs the owner decision at info with ids only', async () => {
    const s = await seed();
    const log = { warn: vi.fn(), info: vi.fn() };
    const h = harness({ log });
    const e = eventFor(s);
    await processTicketEvent(h.deps, e, 'webhook');
    expect(log.info).toHaveBeenCalledWith(
      {
        deliveryId: e.deliveryId,
        projectId: s.projectId,
        channel: 'webhook',
        origin: 'human',
        outcome: 'owner',
        ownerUserId: s.ownerId,
        providerUserId: s.author,
        pending: false,
      },
      'intake run owner decided',
    );
  });

  it('a commenter that is not linked starts no run and the board is not called', async () => {
    const s = await seed();
    const h = harness();
    const e = eventFor(s, { author: 'stranger', authorId: `stranger-${randomUUID()}` });
    expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'ignored_owner_unlinked' });
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.getTicket).not.toHaveBeenCalled();
    expect(await inboundOf(s)).toMatchObject([
      { outcome: 'ignored_owner_unlinked', author: 'stranger', command: 'code-review' },
    ]);
  });

  it('a commenter without a provider user id is unlinked', async () => {
    const s = await seed();
    const h = harness();
    const e = { ...eventFor(s), authorId: undefined };
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('ignored_owner_unlinked');
    expect(await runsOf(s)).toHaveLength(0);
  });

  it('BR-18: an account mapped in another org does not start a run here, even for a user with run:create', async () => {
    const s = await seed();
    const elsewhere = await seed();
    const h = harness();
    const e = eventFor(s, { author: elsewhere.author, authorId: elsewhere.author });
    expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'ignored_owner_unlinked' });
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.getTicket).not.toHaveBeenCalled();
  });

  it('BR-11: the mapping of the other connection is not used (code side mapped, board side not)', async () => {
    const s = await seed({ separateCode: true });
    await withOrg(db, s.orgId, async (tx) => {
      const [board] = await tx
        .select({ id: connections.id })
        .from(connections)
        .where(eq(connections.externalId, s.externalId));
      await tx.delete(providerUserMappings).where(eq(providerUserMappings.connectionId, board!.id));
    });
    const h = harness();
    // An issue: the board is that repository, so it belongs to the board (BR-4); a pull request would not (BR-2).
    const onBoard = eventFor(s, { ticketRef: '8', ticketKind: 'issue' });
    expect(await processTicketEvent(h.deps, onBoard, 'webhook')).toEqual({ outcome: 'ignored_owner_unlinked' });
    const onCode = eventFor(s, { side: 'code', externalId: s.codeExternalId, ticketRef: '8', ticketKind: 'pr' });
    expect((await processTicketEvent(h.deps, onCode, 'webhook')).outcome).toBe('run_created');
    expect(await runsOf(s)).toMatchObject([{ ticketSide: 'code', ownerUserId: s.ownerId }]);
  });

  it('a board account that is not the code connection starts a run for its mapped user even when the plugin calls it the desk (#493)', async () => {
    const s = await seed({ separateCode: true });
    const h = harness();
    const e = { ...eventFor(s), authorIsDesk: true };
    const r = await processTicketEvent(h.deps, e, 'webhook');
    expect(r.outcome).toBe('run_created');
    expect(await runsOf(s)).toMatchObject([{ ticketSide: 'board', ownerUserId: s.ownerId, originRunId: null }]);
  });

  it('a desk-flagged board comment from an unmapped account on a separate board starts nothing (#493)', async () => {
    const s = await seed({ separateCode: true });
    const h = harness();
    const e = { ...eventFor(s, { authorId: `nobody-${randomUUID()}` }), authorIsDesk: true };
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('ignored_owner_unlinked');
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.getTicket).not.toHaveBeenCalled();
  });

  it('a desk-flagged board comment from a mapped viewer on a separate board is not permitted (#493)', async () => {
    const s = await seed({ separateCode: true, role: 'viewer' });
    const h = harness();
    const e = { ...eventFor(s), authorIsDesk: true };
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('ignored_owner_not_permitted');
    expect(await runsOf(s)).toHaveLength(0);
  });

  it('a desk-flagged board comment found by the poll on a separate board starts a run for its mapped user (#493)', async () => {
    const s = await seed({ separateCode: true });
    const h = harness();
    const e = { ...eventFor(s), authorIsDesk: true };
    expect((await processTicketEvent(h.deps, e, 'poll')).outcome).toBe('run_created');
    expect(await runsOf(s)).toMatchObject([{ ticketSide: 'board', ownerUserId: s.ownerId, originRunId: null }]);
  });

  it('a desk-flagged board comment from an account mapped in another org starts nothing here (#493)', async () => {
    const s = await seed({ separateCode: true });
    const elsewhere = await seed({ separateCode: true });
    const h = harness();
    const e = { ...eventFor(s, { author: elsewhere.author, authorId: elsewhere.author }), authorIsDesk: true };
    expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'ignored_owner_unlinked' });
    expect(await runsOf(s)).toHaveLength(0);
    expect(await runsOf(elsewhere)).toHaveLength(0);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it('a desk-flagged board comment from a user granted run:create on another project only starts nothing here (#493)', async () => {
    const s = await seed({ separateCode: true, role: 'none' });
    await withOrg(db, s.orgId, async (tx) => {
      const [conn] = await tx.select({ id: connections.id }).from(connections);
      const [other] = await tx
        .insert(projects)
        .values({
          orgId: s.orgId,
          name: 'elsewhere',
          repoPath: `acme/elsewhere-${randomUUID()}`,
          codeConnectionId: conn!.id,
          boardConnectionId: conn!.id,
        })
        .returning({ id: projects.id });
      await tx.insert(roleAssignments).values({
        orgId: s.orgId,
        userId: s.ownerId,
        roleId: s.roleIds.member!,
        scopeType: 'project',
        projectId: other!.id,
      });
    });
    const h = harness();
    const e = { ...eventFor(s), authorIsDesk: true };
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('ignored_owner_not_permitted');
    expect(await runsOf(s)).toHaveLength(0);
  });

  it('BR-21: a mapping deleted before the comment is judged starts no run', async () => {
    const s = await seed();
    await withOrg(db, s.orgId, (tx) => tx.delete(providerUserMappings));
    const h = harness();
    expect(await processTicketEvent(h.deps, eventFor(s), 'webhook')).toEqual({ outcome: 'ignored_owner_unlinked' });
    expect(await runsOf(s)).toHaveLength(0);
  });

  it('BR-30: the decision row holds the author id and the mapped user', async () => {
    const s = await seed();
    const h = harness();
    await processTicketEvent(h.deps, eventFor(s), 'webhook');
    expect(await inboundOf(s)).toMatchObject([
      { outcome: 'run_created', authorExternalId: s.author, mappedUserId: s.ownerId },
    ]);
  });

  it('BR-30: an unmapped author id is recorded with no mapped user', async () => {
    const s = await seed();
    const h = harness();
    const id = `stranger-${randomUUID()}`;
    await processTicketEvent(h.deps, eventFor(s, { authorId: id }), 'webhook');
    expect(await inboundOf(s)).toMatchObject([
      { outcome: 'ignored_owner_unlinked', authorExternalId: id, mappedUserId: null },
    ]);
  });

  it('BR-30, BR-15: a mapped viewer is recorded with the mapped user and starts no run', async () => {
    const s = await seed({ role: 'viewer' });
    const h = harness();
    await processTicketEvent(h.deps, eventFor(s), 'webhook');
    expect(await inboundOf(s)).toMatchObject([
      { outcome: 'ignored_owner_not_permitted', authorExternalId: s.author, mappedUserId: s.ownerId },
    ]);
  });

  it.each(['viewer', 'none'] as const)('a linked commenter with role %s lacks run:create', async (role) => {
    const s = await seed({ role });
    const h = harness();
    expect(await processTicketEvent(h.deps, eventFor(s), 'webhook')).toEqual({
      outcome: 'ignored_owner_not_permitted',
    });
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.getTicket).not.toHaveBeenCalled();
  });

  it('the owner check comes before rule matching: an unlinked commenter on an unknown command is unlinked', async () => {
    const s = await seed();
    const h = harness();
    const e = eventFor(s, { body: '/no-such-rule', authorId: `nobody-${randomUUID()}` });
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('ignored_owner_unlinked');
  });

  it('a grant on another project of the org does not allow a run here', async () => {
    const s = await seed({ role: 'none' });
    await withOrg(db, s.orgId, async (tx) => {
      const [conn] = await tx.select({ id: connections.id }).from(connections);
      const [other] = await tx
        .insert(projects)
        .values({
          orgId: s.orgId,
          name: 'elsewhere',
          repoPath: `acme/elsewhere-${randomUUID()}`,
          codeConnectionId: conn!.id,
          boardConnectionId: conn!.id,
        })
        .returning({ id: projects.id });
      await tx.insert(roleAssignments).values({
        orgId: s.orgId,
        userId: s.ownerId,
        roleId: s.roleIds.member!,
        scopeType: 'project',
        projectId: other!.id,
      });
    });
    const h = harness();
    expect((await processTicketEvent(h.deps, eventFor(s), 'webhook')).outcome).toBe('ignored_owner_not_permitted');
    expect(await runsOf(s)).toHaveLength(0);
  });

  it("a bot comment claimed by the owner's run starts a run owned by that owner, with origin_run_id set", async () => {
    const s = await seed();
    const originId = await originRun(s);
    const h = harness();
    const e = botTriggerEvent(eventFor(s), BOT_AT);
    await claim(s, originId, e);
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('run_created');
    const chained = (await runsOf(s)).find((r) => r.id !== originId);
    expect(chained).toMatchObject({ ownerUserId: s.ownerId, originRunId: originId, triggeredBy: 'agentdesk[bot]' });
  });

  it('a bot comment while two runs are live starts a run owned by the run that claimed the comment, with origin_run_id = that run (#595)', async () => {
    const s = await seed();
    const other = await makeUser('other-owner');
    const run347 = await originRun(s, { ownerUserId: other, ticketRef: '347' });
    const run348 = await originRun(s, { ticketRef: '348' });
    const h = harness();
    const e = botTriggerEvent(eventFor(s), BOT_AT);
    await claim(s, run348, e);
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('run_created');
    const chained = (await runsOf(s)).find((r) => r.id !== run347 && r.id !== run348);
    expect(chained).toMatchObject({ ownerUserId: s.ownerId, originRunId: run348 });
  });

  it('a bot comment with no originating run is held and starts nothing', async () => {
    const s = await seed();
    const h = harness();
    const e = botTriggerEvent(eventFor(s), BOT_AT);
    expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'pending_owner' });
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it('a desk-flagged board comment on a shared board and code connection with no origin run is held (#493)', async () => {
    const s = await seed();
    const h = harness();
    const e = { ...eventFor(s), authorIsDesk: true };
    expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'pending_owner' });
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it('a desk-flagged board comment on a shared board and code connection keeps the origin run path (#493)', async () => {
    const s = await seed();
    const originId = await originRun(s);
    const h = harness();
    const e = { ...eventFor(s, { createdAt: BOT_AT }), authorIsDesk: true };
    await claim(s, originId, e);
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('run_created');
    const chained = (await runsOf(s)).find((r) => r.id !== originId);
    expect(chained).toMatchObject({ ownerUserId: s.ownerId, originRunId: originId });
  });

  it("the desk's own status notice on a separate board starts nothing and posts nothing (#493)", async () => {
    const s = await seed({ separateCode: true });
    const h = harness();
    const e = { ...eventFor(s, { body: OWNER_UNDETECTED_NOTICE }), authorIsDesk: true };
    await processTicketEvent(h.deps, e, 'webhook');
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.comment).not.toHaveBeenCalled();
    expect(h.deliverReply).not.toHaveBeenCalled();
  });

  describe('a bot comment on a PR that links to issues', () => {
    const prTicket = (linkedRefs: string[]): Ticket => ({ ...ticket(209), kind: 'pr', linkedRefs });
    const prEvent = (s: Seed) => botTriggerEvent(eventFor(s, { ticketRef: '209', ticketKind: 'pr' }), BOT_AT);

    it('is owned by the owner of the run that claimed it while two other runs are active in the project', async () => {
      const s = await seed();
      const claimer = await originRun(s, { ticketRef: '208' });
      const other = await originRun(s, { ticketRef: '207' });
      const h = harness({}, async (ref) => (ref === '209' ? prTicket(['208']) : ticket(Number(ref))));
      const e = prEvent(s);
      await claim(s, claimer, e);
      expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('run_created');
      const chained = (await runsOf(s)).find((r) => r.id !== claimer && r.id !== other);
      expect(chained).toMatchObject({ ownerUserId: s.ownerId, originRunId: claimer, ticketRef: '209' });
    });

    it('a linked issue run with no claim is not its owner, even when it is the only run: the command is held', async () => {
      const s = await seed();
      await originRun(s, { ticketRef: '208' });
      const h = harness({}, async (ref) => (ref === '209' ? prTicket(['208']) : ticket(Number(ref))));
      expect((await processTicketEvent(h.deps, prEvent(s), 'webhook')).outcome).toBe('pending_owner');
      expect(await runsOf(s)).toHaveLength(1);
    });
  });

  describe('the notice for a bot trigger whose owner cannot be detected', () => {
    /** Two runs claim the comment and the latest claimer has no owner, so it is refused at once (no hold). */
    const ambiguous = async (s: Seed, e: { commentId: string }) => {
      await claim(s, await originRun(s), e);
      await claim(s, await originRun(s, { ownerUserId: null }), e);
    };
    it('is posted once on the ticket and starts no run besides the claiming runs', async () => {
      const s = await seed();
      const h = harness();
      const e = botTriggerEvent(eventFor(s), BOT_AT);
      await ambiguous(s, e);
      expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'ignored_owner_unlinked' });
      expect(h.comment).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        boardPath: s.repoPath,
        ref: '7',
        text: OWNER_UNDETECTED_NOTICE,
      });
      expect(await runsOf(s)).toHaveLength(2);
      expect(h.startRun).not.toHaveBeenCalled();
    });

    it('is not posted twice when the same comment arrives again under another delivery id', async () => {
      const s = await seed();
      const h = harness();
      const first = botTriggerEvent(eventFor(s), BOT_AT);
      await ambiguous(s, first);
      await processTicketEvent(h.deps, first, 'webhook');
      const again = { ...first, deliveryId: `d-${randomUUID()}` };
      expect((await processTicketEvent(h.deps, again, 'poll')).outcome).toBe('duplicate_comment');
      expect(h.comment).toHaveBeenCalledTimes(1);
    });

    it('is not posted for a human trigger, for a refused permission, or when a run starts', async () => {
      const stranger = await seed();
      const h1 = harness();
      const human = eventFor(stranger, { author: 'stranger', authorId: `stranger-${randomUUID()}` });
      expect((await processTicketEvent(h1.deps, human, 'webhook')).outcome).toBe('ignored_owner_unlinked');
      expect(h1.comment).not.toHaveBeenCalled();

      const viewer = await seed({ role: 'viewer' });
      const viewerRun = await originRun(viewer);
      const h2 = harness();
      const denied = botTriggerEvent(eventFor(viewer), BOT_AT);
      await claim(viewer, viewerRun, denied);
      expect((await processTicketEvent(h2.deps, denied, 'webhook')).outcome).toBe('ignored_owner_not_permitted');
      expect(h2.comment).not.toHaveBeenCalled();

      const ok = await seed();
      const okRun = await originRun(ok);
      const h3 = harness();
      const claimed = botTriggerEvent(eventFor(ok), BOT_AT);
      await claim(ok, okRun, claimed);
      expect((await processTicketEvent(h3.deps, claimed, 'webhook')).outcome).toBe('run_created');
      expect(h3.comment).not.toHaveBeenCalled();
    });

    it('never changes the outcome when the board comment fails or hangs, and logs only the error name', async () => {
      const s = await seed();
      const warn = vi.fn();
      const h = harness({ log: { warn }, ticketTimeoutMs: 20 });
      h.comment.mockRejectedValueOnce(new Error('secret-looking detail'));
      const failing = botTriggerEvent(eventFor(s), BOT_AT);
      await ambiguous(s, failing);
      expect(await processTicketEvent(h.deps, failing, 'webhook')).toEqual({
        outcome: 'ignored_owner_unlinked',
      });
      expect(warn).toHaveBeenCalledWith({ err: 'Error' }, 'owner notice not posted');

      h.comment.mockImplementationOnce(() => new Promise<{ commentId: string }>(() => {}));
      const hanging = botTriggerEvent(eventFor(s), BOT_AT);
      await ambiguous(s, hanging);
      expect((await processTicketEvent(h.deps, hanging, 'webhook')).outcome).toBe('ignored_owner_unlinked');
      expect(warn).toHaveBeenCalledWith({ err: 'TicketFetchTimeoutError' }, 'owner notice not posted');
    });

    it('is not a command: the notice posted back is ignored and starts nothing', async () => {
      const s = await seed();
      const h = harness();
      const echo = { ...botTriggerEvent(eventFor(s), BOT_AT), body: OWNER_UNDETECTED_NOTICE };
      expect((await processTicketEvent(h.deps, echo, 'webhook')).outcome).toBe('ignored_no_command');
      expect(h.comment).not.toHaveBeenCalled();
    });
  });

  it('a bot comment whose originating run has no owner is unlinked', async () => {
    const s = await seed();
    const ownerless = await originRun(s, { ownerUserId: null });
    const h = harness();
    const e = botTriggerEvent(eventFor(s), BOT_AT);
    await claim(s, ownerless, e);
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('ignored_owner_unlinked');
    expect(await runsOf(s)).toHaveLength(1);
  });

  it('a bot comment whose origin owner lost run:create is not permitted', async () => {
    const s = await seed({ role: 'viewer' });
    const origin = await originRun(s);
    const h = harness();
    const e = botTriggerEvent(eventFor(s), BOT_AT);
    await claim(s, origin, e);
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('ignored_owner_not_permitted');
    expect(await runsOf(s)).toHaveLength(1);
  });

  it('a bot comment claimed by a finished run starts a run owned by its owner', async () => {
    const s = await seed();
    const finished = await withOrg(db, s.orgId, async (tx) => {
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
          status: 'succeeded',
          ownerUserId: s.ownerId,
          startedAt: new Date(ORIGIN_START),
          finishedAt: new Date('2026-11-11T23:30:00Z'),
        })
        .returning({ id: runs.id });
      return r!.id;
    });
    const h = harness();
    const e = botTriggerEvent(eventFor(s), BOT_AT);
    await claim(s, finished, e);
    expect((await processTicketEvent(h.deps, e, 'poll')).outcome).toBe('run_created');
    expect((await runsOf(s)).find((r) => r.id !== finished)).toMatchObject({
      ownerUserId: s.ownerId,
      originRunId: finished,
    });
  });

  it('a chain keeps one owner: run 2 posts, run 3 starts, and the owner is the same person throughout (BR-2)', async () => {
    const s = await seed();
    const run1 = await originRun(s, { ticketRef: '5' });
    const h = harness();
    const first = botTriggerEvent(eventFor(s), BOT_AT);
    await claim(s, run1, first);
    expect((await processTicketEvent(h.deps, first, 'webhook')).outcome).toBe('run_created');
    const run2 = (await runsOf(s)).find((r) => r.id !== run1)!;
    const second = botTriggerEvent(eventFor(s), BOT_AT);
    // Run 2 has posted and ended (the same-skill guard allows one live run), and its claim still names its owner.
    await withOrg(db, s.orgId, (tx) => tx.update(runs).set({ status: 'succeeded' }).where(eq(runs.id, run2.id)));
    await claim(s, run2.id, second);
    expect((await processTicketEvent(h.deps, second, 'webhook')).outcome).toBe('run_created');
    const run3 = (await runsOf(s)).find((r) => r.id !== run1 && r.id !== run2.id)!;
    expect(run2).toMatchObject({ ownerUserId: s.ownerId, originRunId: run1 });
    expect(run3).toMatchObject({ ownerUserId: s.ownerId, originRunId: run2.id });
  });

  it('a refused comment replayed (webhook, then poll) stays refused and is not retried into a run', async () => {
    const s = await seed({ role: 'viewer' });
    const h = harness();
    const first = eventFor(s);
    await processTicketEvent(h.deps, first, 'webhook');
    await processTicketEvent(h.deps, eventFor(s, { commentId: first.commentId }), 'poll');
    expect(await processTicketEvent(h.deps, first, 'webhook')).toEqual({ outcome: 'duplicate' });
    expect(await outcomes(s)).toEqual(['ignored_owner_not_permitted', 'ignored_owner_not_permitted']);
    expect(await runsOf(s)).toHaveLength(0);
  });
});

describe('processTicketEvent races and errors', () => {
  it('same comment, different deliveries, concurrently: exactly one run (20 rounds, both channel mixes)', async () => {
    const s = await seed();
    const h = harness();
    for (let i = 0; i < 20; i += 1) {
      const commentId = `race-${i}`;
      const a = eventFor(s, { commentId, ticketRef: String(500 + i) });
      const b = eventFor(s, { commentId, ticketRef: String(500 + i) });
      const channels: ['webhook' | 'poll', 'webhook' | 'poll'] =
        i % 2 === 0 ? ['webhook', 'poll'] : ['webhook', 'webhook'];
      const results = await Promise.all([
        processTicketEvent(h.deps, a, channels[0]),
        processTicketEvent(h.deps, b, channels[1]),
      ]);
      expect(results.map((r) => r.outcome).sort(), `round ${i}`).toEqual(['duplicate_comment', 'run_created']);
    }
    expect(await runsOf(s)).toHaveLength(20);
    expect(h.startRun).toHaveBeenCalledTimes(20);
  });

  it('isUniqueViolation only matches the named constraint when one is given', () => {
    const err = (constraint: string) => Object.assign(new Error('x'), { cause: { code: '23505', constraint } });
    expect(isUniqueViolation(err('runs_project_trigger_comment_key'), 'runs_project_trigger_comment_key')).toBe(true);
    expect(isUniqueViolation(err('runs_project_number_key'), 'runs_project_trigger_comment_key')).toBe(false);
    expect(isUniqueViolation(err('runs_project_number_key'))).toBe(true);
    expect(isUniqueViolation(new Error('nope'))).toBe(false);
  });

  it('a routing error is recorded as outcome error (name only), creates no run, and does not throw', async () => {
    const s = await seed({ labelFilter: ['bug'] });
    const log = { warn: vi.fn() };
    const h = harness({ log }, async () => {
      throw new TypeError('secret detail that must not be stored');
    });
    const e = eventFor(s);
    expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'error' });
    const rows = await inboundOf(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'error', detail: 'TypeError', author: s.author, ticketRef: '7' });
    expect(JSON.stringify(rows[0])).not.toContain('secret detail');
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.startRun).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      { deliveryId: e.deliveryId, projectId: s.projectId, err: 'TypeError' },
      expect.any(String),
    );
    // a different delivery of the same comment (the poller) can still create the run once the board recovers
    const retry = harness();
    expect((await processTicketEvent(retry.deps, eventFor(s, { commentId: e.commentId }), 'poll')).outcome).toBe(
      'run_created',
    );
  });

  it('a pull request without a known number is not run against refs/pull/0/head', async () => {
    const s = await seed();
    const h = harness({}, async () => {
      throw new Error('board unavailable');
    });
    const r = await processTicketEvent(h.deps, eventFor(s, { ticketRef: 'abc', ticketKind: 'pr' }), 'webhook');
    expect(r.outcome).toBe('ignored_target');
    expect(await runsOf(s)).toHaveLength(0);
  });

  it.each(['#12', '!5'])('a pull request whose ref is %s is handled as given, not ignored', async (ref) => {
    const s = await seed();
    const h = harness({}, async () => ({ ...ticket(12), ref, kind: 'pr' }));
    const r = await processTicketEvent(h.deps, eventFor(s, { ticketRef: ref, ticketKind: 'pr' }), 'webhook');
    expect(r.outcome).toBe('run_created');
    expect(await runsOf(s)).toMatchObject([{ ticketRef: ref, ticketKind: 'pr' }]);
  });
});

describe('processTicketEvent: linked issue refs', () => {
  const prTicket = (n: number, linkedRefs: string[]): Ticket => ({
    ...ticket(n),
    ref: String(n),
    kind: 'pr',
    linkedRefs,
  });
  const prEvent = (s: Seed, n: number): TicketEvent => eventFor(s, { ticketRef: String(n), ticketKind: 'pr' });
  const issueEvent = (s: Seed, n: number): TicketEvent => eventFor(s, { ticketRef: String(n), ticketKind: 'issue' });
  const finishRuns = (s: Seed) =>
    withOrg(db, s.orgId, (tx) => tx.update(runs).set({ status: 'succeeded' }).where(eq(runs.projectId, s.projectId)));

  it('a PR run stores linked_issue_refs from the prefetched ticket', async () => {
    const s = await seed();
    const h = harness({}, async (ref) => prTicket(Number(ref), ['#150', '#142']));
    expect((await processTicketEvent(h.deps, prEvent(s, 148), 'webhook')).outcome).toBe('run_created');
    const [run] = await runsOf(s);
    expect(run?.linkedIssueRefs).toEqual(['#150', '#142']);
  });

  it("an issue run stores '{}' even when its ticket has linkedRefs", async () => {
    const s = await seed();
    const h = harness({}, async (ref) => ({ ...ticket(Number(ref)), linkedRefs: ['5', '6'] }));
    expect((await processTicketEvent(h.deps, eventFor(s), 'webhook')).outcome).toBe('run_created');
    const [run] = await runsOf(s);
    expect(run?.linkedIssueRefs).toEqual([]);
  });

  it('stored refs drop empty and control-character refs, are deduplicated and capped at 10', async () => {
    const s = await seed();
    const more = Array.from({ length: 12 }, (_, i) => `#${200 + i}`);
    const h = harness({}, async (ref) => prTicket(Number(ref), ['', 'a\nb', 'a\0b', ' #7', '#142', '#142', ...more]));
    expect((await processTicketEvent(h.deps, prEvent(s, 148), 'webhook')).outcome).toBe('run_created');
    const [run] = await runsOf(s);
    expect(run?.linkedIssueRefs).toEqual(['#142', ...more.slice(0, 9)]);
  });

  it("a failed lookup still starts the PR run, with '{}'", async () => {
    const s = await seed();
    const log = { warn: vi.fn() };
    const h = harness({ log }, async () => {
      throw new Error('secret ticket text');
    });
    expect((await processTicketEvent(h.deps, prEvent(s, 148), 'webhook')).outcome).toBe('run_created');
    const [run] = await runsOf(s);
    expect(run?.linkedIssueRefs).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith({ err: 'Error' }, expect.any(String));
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('secret ticket text');
  });

  it("a lookup slower than ticketTimeoutMs still starts the PR run, with '{}'", async () => {
    const s = await seed();
    const log = { warn: vi.fn() };
    const h = harness({ log, ticketTimeoutMs: 50 }, () => new Promise<Ticket>(() => undefined));
    expect((await processTicketEvent(h.deps, prEvent(s, 148), 'webhook')).outcome).toBe('run_created');
    const [run] = await runsOf(s);
    expect(run?.linkedIssueRefs).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith({ err: 'TicketFetchTimeoutError' }, expect.any(String));
  });

  it('the run limit stays per ref', async () => {
    const s = await seed({ maxRunsPerTicket: 2 });
    const h = harness({}, async (ref) => (ref === '148' ? prTicket(148, ['142']) : ticket(Number(ref))));
    // issue 142 has 1 run while PR 148, linked to it, reaches its own limit
    expect((await processTicketEvent(h.deps, issueEvent(s, 142), 'webhook')).outcome).toBe('run_created');
    for (let i = 0; i < 2; i++) {
      expect((await processTicketEvent(h.deps, prEvent(s, 148), 'webhook')).outcome).toBe('run_created');
      await finishRuns(s);
    }
    expect((await processTicketEvent(h.deps, prEvent(s, 148), 'webhook')).outcome).toBe('ignored_max_runs');
    expect((await processTicketEvent(h.deps, issueEvent(s, 142), 'webhook')).outcome).toBe('run_created');

    // the reverse: issue 142 at its limit, PR 148 at 1 run
    const t = await seed({ maxRunsPerTicket: 2 });
    expect((await processTicketEvent(h.deps, prEvent(t, 148), 'webhook')).outcome).toBe('run_created');
    for (let i = 0; i < 2; i++) {
      expect((await processTicketEvent(h.deps, issueEvent(t, 142), 'webhook')).outcome).toBe('run_created');
      await finishRuns(t);
    }
    expect((await processTicketEvent(h.deps, issueEvent(t, 142), 'webhook')).outcome).toBe('ignored_max_runs');
    expect((await processTicketEvent(h.deps, prEvent(t, 148), 'webhook')).outcome).toBe('run_created');
  });
});

describe('processTicketEvent: the ticket fetch holds no database connection', () => {
  /** Connections checked out of the app pool right now (the intake runs alone in these tests). */
  const busy = (): number => db.pool.totalCount - db.pool.idleCount;

  it('fetches the ticket before the routing transaction opens, once, for a run', async () => {
    const s = await seed({ labelFilter: ['bug'] });
    const seen: number[] = [];
    const h = harness({}, async (ref) => {
      seen.push(busy());
      return ticket(Number(ref));
    });
    expect((await processTicketEvent(h.deps, eventFor(s), 'webhook')).outcome).toBe('run_created');
    expect(seen).toEqual([0]);
    const [run] = await runsOf(s);
    expect(run).toMatchObject({ ticketTitle: 'Ticket 7', ticketUrl: 'http://fake.invalid/issues/7' });
  });

  it('does not call the provider for events that cannot run (no command, unauthorized, no rule, same comment)', async () => {
    const s = await seed();
    const h = harness();
    await processTicketEvent(h.deps, eventFor(s, { body: 'just chatting' }), 'webhook');
    await processTicketEvent(h.deps, eventFor(s, { authorTrusted: false }), 'webhook');
    await processTicketEvent(h.deps, eventFor(s, { body: '/unknown-cmd' }), 'webhook');
    expect(h.getTicket).not.toHaveBeenCalled();
    const first = eventFor(s);
    expect((await processTicketEvent(h.deps, first, 'webhook')).outcome).toBe('run_created');
    expect(h.getTicket).toHaveBeenCalledTimes(1);
    expect((await processTicketEvent(h.deps, first, 'webhook')).outcome).toBe('duplicate');
    expect((await processTicketEvent(h.deps, eventFor(s, { commentId: first.commentId }), 'poll')).outcome).toBe(
      'duplicate_comment',
    );
    expect(h.getTicket).toHaveBeenCalledTimes(1);
  });

  it('a command spawner with a null trigger_config is not routed and costs no provider call', async () => {
    const s = await seed();
    await withOrg(db, s.orgId, (tx) =>
      tx.update(rules).set({ triggerConfig: null }).where(eq(rules.projectId, s.projectId)),
    );
    const h = harness();
    const result = await processTicketEvent(h.deps, eventFor(s), 'webhook');
    expect(result.outcome).toBe('ignored_no_rule');
    expect(h.getTicket).not.toHaveBeenCalled();
    expect(await runsOf(s)).toHaveLength(0);
  });

  it('a command spawner with an unreadable trigger_config is not routed', async () => {
    const s = await seed();
    await withOrg(db, s.orgId, (tx) =>
      tx.execute(
        sql`update rules set trigger_config = '{"command":"code-review","target":"any","labelFilter":[1]}'::jsonb where project_id = ${s.projectId}`,
      ),
    );
    const h = harness();
    const result = await processTicketEvent(h.deps, eventFor(s), 'webhook');
    expect(result.outcome).toBe('ignored_no_rule');
    expect(await runsOf(s)).toHaveLength(0);
  });

  it('a ticket fetch that hangs is bounded: the run is still created without the snapshot', async () => {
    const s = await seed();
    const h = harness({ ticketTimeoutMs: 50 }, () => new Promise<Ticket>(() => undefined));
    const r = await processTicketEvent(h.deps, eventFor(s), 'webhook');
    expect(r.outcome).toBe('run_created');
    const [run] = await runsOf(s);
    expect(run).toMatchObject({ ticketTitle: null, ticketUrl: null, ticketKind: 'issue', ticketRef: '7' });
  });

  it('a hanging fetch the router needs (label filter) is a routing error, recorded by name', async () => {
    const s = await seed({ labelFilter: ['bug'] });
    const h = harness({ ticketTimeoutMs: 50 }, () => new Promise<Ticket>(() => undefined));
    expect(await processTicketEvent(h.deps, eventFor(s), 'webhook')).toEqual({ outcome: 'error' });
    const [row] = await inboundOf(s);
    expect(row).toMatchObject({ outcome: 'error', detail: 'TicketFetchTimeoutError' });
  });
});

describe('processTicketEvent: prompt template snapshot', () => {
  const saveTemplate = (template: string) =>
    db.orm
      .insert(platformPromptTemplates)
      .values({ purpose: 'ticket-execution', template, updatedBy: 'seed-admin' })
      .onConflictDoUpdate({ target: platformPromptTemplates.purpose, set: { template } });
  const clearTemplates = () => db.orm.delete(platformPromptTemplates);
  const runWith = async (ref: string) => {
    const s = await seed();
    await processTicketEvent(harness().deps, eventFor(s, { ticketRef: ref }), 'webhook');
    return { s, run: (await runsOf(s))[0] };
  };

  it('stores the current built-in default on the run when no template is saved', async () => {
    await clearTemplates();
    expect((await runWith('7')).run?.promptTemplate).toBe(DEFAULT_TICKET_PROMPT_TEMPLATE);
  });

  it('stores the saved template text on the run', async () => {
    await saveTemplate('Solve {ticketUrl} snapshot-a');
    expect((await runWith('7')).run?.promptTemplate).toBe('Solve {ticketUrl} snapshot-a');
    await clearTemplates();
  });

  it('a later save leaves the earlier run unchanged and the next run gets the new text', async () => {
    await saveTemplate('first text');
    const { s, run } = await runWith('7');
    await saveTemplate('second text');
    await processTicketEvent(harness().deps, eventFor(s, { ticketRef: '8' }), 'webhook');
    const runs2 = await runsOf(s);
    expect(runs2.find((r) => r.id === run?.id)?.promptTemplate).toBe('first text');
    expect(runs2.find((r) => r.ticketRef === '8')?.promptTemplate).toBe('second text');
    await clearTemplates();
  });

  it('deleting the row leaves the earlier snapshot unchanged', async () => {
    await saveTemplate('kept text');
    const { s, run } = await runWith('7');
    await clearTemplates();
    expect((await runsOf(s)).find((r) => r.id === run?.id)?.promptTemplate).toBe('kept text');
  });
});

describe('startRunWorkflow and sweepOutbox', () => {
  const starter = (impl: WorkflowStarter['start']) => {
    const start = vi.fn(impl);
    return { start, starter: { start } satisfies WorkflowStarter };
  };

  it('start failure leaves the run queued; the sweep starts it later and records workflow_id', async () => {
    const s = await seed();
    const failing = starter(async () => {
      throw new Error('temporal down');
    });
    const log = { warn: vi.fn() };
    const h = harness({ startRun: (o, r) => startRunWorkflow(failing.starter, db, o, r, log).then(() => {}) });
    const r = await processTicketEvent(h.deps, eventFor(s), 'webhook');
    expect(r.outcome).toBe('run_created');
    expect((await runsOf(s))[0]).toMatchObject({ status: 'queued', workflowId: null });
    expect(log.warn).toHaveBeenCalledTimes(1);

    const ok = starter(async () => ({}));
    // too young: nothing to do (the cut-off is evaluated by the database clock)
    expect(
      await sweepOutbox({ db, starter: ok.starter, host: harness().deps.host, pod: POD, botLogin: 'agentdesk[bot]' }),
    ).toBe(0);
    // "+31 s": age the run in the database instead of sleeping
    await withOrg(db, s.orgId, (tx) =>
      tx
        .update(runs)
        .set({ queuedAt: sql`queued_at - interval '31 seconds'` })
        .where(eq(runs.id, r.runId ?? '')),
    );
    expect(
      await sweepOutbox({ db, starter: ok.starter, host: harness().deps.host, pod: POD, botLogin: 'agentdesk[bot]' }),
    ).toBe(1);
    expect(ok.start).toHaveBeenCalledWith('RunWorkflow', {
      taskQueue: 'agentdesk',
      workflowId: `run-${r.runId}`,
      args: [{ orgId: s.orgId, runId: r.runId }],
    });
    expect((await runsOf(s))[0]?.workflowId).toBe(`run-${r.runId}`);
    expect(
      await sweepOutbox({ db, starter: ok.starter, host: harness().deps.host, pod: POD, botLogin: 'agentdesk[bot]' }),
    ).toBe(0);
  });

  it('a failing workflow_id update is logged, not thrown', async () => {
    const ok = starter(async () => ({}));
    const log = { warn: vi.fn() };
    // a db whose transactions fail; only withOrg's db.orm.transaction is reached
    const broken = { orm: { transaction: async () => Promise.reject(new Error('db down')) } } as unknown as Db;
    expect(await startRunWorkflow(ok.starter, broken, randomUUID(), randomUUID(), log)).toBe(true);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('treats WorkflowExecutionAlreadyStarted as success and records workflow_id', async () => {
    const s = await seed();
    const h = harness();
    const r = await processTicketEvent(h.deps, eventFor(s), 'webhook');
    const dup = starter(async () => {
      throw new WorkflowExecutionAlreadyStartedError('exists', `run-${r.runId}`, 'RunWorkflow');
    });
    expect(await startRunWorkflow(dup.starter, db, s.orgId, r.runId ?? '')).toBe(true);
    expect((await runsOf(s))[0]?.workflowId).toBe(`run-${r.runId}`);
  });
});

describe('processTicketEvent: /reply to a waiting run', () => {
  const IDLE_AT = '2026-11-11T23:00:00Z';
  const REPLY_AT = '2026-11-12T00:00:00Z';

  const waitingRun = (s: Seed, over: Partial<typeof runs.$inferInsert> = {}): Promise<string> =>
    withOrg(db, s.orgId, async (tx) => {
      const [r] = await tx
        .insert(runs)
        .values({
          orgId: s.orgId,
          projectId: s.projectId,
          command: 'code-review',
          ticketRef: '7',
          ticketKind: 'issue',
          checkoutRef: 'main',
          triggerSource: 'webhook',
          status: 'idle',
          idleSince: new Date(IDLE_AT),
          ownerUserId: s.ownerId,
          ...over,
        })
        .returning({ id: runs.id });
      return r!.id;
    });
  const paused = (s: Seed, over: Partial<typeof runs.$inferInsert> = {}) =>
    waitingRun(s, {
      status: 'paused',
      idleSince: null,
      pausedAt: new Date(IDLE_AT),
      pauseReason: 'idle_timeout',
      sessionExpiresAt: new Date('2026-11-20T00:00:00Z'),
      ...over,
    });
  const reply = (s: Seed, text = 'Use Postgres', over: Partial<TicketEvent> = {}) =>
    replyEvent(eventFor(s, { createdAt: REPLY_AT }), text, over);
  const outcomesOf = async (s: Seed) => (await inboundOf(s)).map((r) => r.outcome);

  it('an owner on an idle run delivers the reply once and records reply_delivered', async () => {
    const s = await seed();
    const runId = await waitingRun(s);
    const h = harness();
    const e = reply(s);
    const r = await processTicketEvent(h.deps, e, 'webhook');
    expect(r).toEqual({ outcome: 'reply_delivered', runId });
    expect(h.deliverReply).toHaveBeenCalledExactlyOnceWith(s.orgId, runId, {
      text: 'Use Postgres',
      commentId: e.commentId,
      login: s.author,
    });
    expect(h.startRun).not.toHaveBeenCalled();
    expect(await outcomesOf(s)).toEqual(['reply_delivered']);
  });

  it('a /reply from the board account of a separate board connection answers the waiting run (#493)', async () => {
    const s = await seed({ separateCode: true });
    const runId = await waitingRun(s);
    const h = harness();
    const e = { ...reply(s), authorIsDesk: true };
    expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'reply_delivered', runId });
    expect(h.deliverReply).toHaveBeenCalledTimes(1);
  });

  it('a /reply from an unmapped or unpermitted board account of a separate board connection is not delivered (#493)', async () => {
    const unmapped = await seed({ separateCode: true });
    await waitingRun(unmapped);
    const h1 = harness();
    const stranger = {
      ...reply(unmapped, 'x', { author: 'stranger', authorId: `stranger-${randomUUID()}` }),
      authorIsDesk: true,
    };
    expect((await processTicketEvent(h1.deps, stranger, 'webhook')).outcome).toBe('ignored_owner_unlinked');
    expect(h1.deliverReply).not.toHaveBeenCalled();

    const viewer = await seed({ separateCode: true, role: 'viewer' });
    await waitingRun(viewer);
    const h2 = harness();
    expect((await processTicketEvent(h2.deps, { ...reply(viewer), authorIsDesk: true }, 'webhook')).outcome).toBe(
      'ignored_reply_not_permitted',
    );
    expect(h2.deliverReply).not.toHaveBeenCalled();
  });

  it('BR-30: a reply records the mapped user, whether it is delivered or finds no waiting run', async () => {
    const s = await seed();
    await waitingRun(s);
    const h = harness();
    await processTicketEvent(h.deps, reply(s), 'webhook');
    const lone = await seed();
    await processTicketEvent(h.deps, reply(lone), 'webhook');
    expect(await inboundOf(s)).toMatchObject([
      { outcome: 'reply_delivered', authorExternalId: s.author, mappedUserId: s.ownerId },
    ]);
    expect(await inboundOf(lone)).toMatchObject([
      { outcome: 'ignored_reply_no_run', authorExternalId: lone.author, mappedUserId: lone.ownerId },
    ]);
  });

  it.each(['idle_timeout', 'stopped', 'pod_lost', 'agent_crashed'])(
    'a paused run (%s, session kept) is answered',
    async (pauseReason) => {
      const s = await seed();
      const runId = await paused(s, { pauseReason });
      const h = harness();
      expect((await processTicketEvent(h.deps, reply(s), 'webhook')).outcome).toBe('reply_delivered');
      expect(h.deliverReply).toHaveBeenCalledWith(s.orgId, runId, expect.objectContaining({ text: 'Use Postgres' }));
    },
  );

  it('a reply written after the question began but before the idle timer paused the run is still answered', async () => {
    const s = await seed();
    // Needs you at 22:00, parked at 23:00 (the idle timer); `idle_since` is kept while paused.
    const runId = await paused(s, { idleSince: new Date('2026-11-11T22:00:00Z') });
    const h = harness();
    const e = reply(s, 'early', { createdAt: '2026-11-11T22:30:00Z' });
    expect((await processTicketEvent(h.deps, e, 'poll')).outcome).toBe('reply_delivered');
    expect(h.deliverReply).toHaveBeenCalledWith(s.orgId, runId, expect.objectContaining({ text: 'early' }));
  });

  it('a paused run whose kept session expired is not answered', async () => {
    const s = await seed();
    await paused(s, { sessionExpiresAt: new Date('2026-11-11T23:30:00Z') });
    const h = harness();
    expect((await processTicketEvent(h.deps, reply(s), 'webhook')).outcome).toBe('ignored_reply_no_run');
    expect(h.deliverReply).not.toHaveBeenCalled();
  });

  it('a comment older than the moment the run began waiting is ignored', async () => {
    const s = await seed();
    await waitingRun(s);
    const h = harness();
    const e = reply(s, 'old', { createdAt: '2026-11-11T22:00:00Z' });
    expect((await processTicketEvent(h.deps, e, 'poll')).outcome).toBe('ignored_reply_no_run');
    expect(h.deliverReply).not.toHaveBeenCalled();
  });

  it.each(['running', 'succeeded', 'failed', 'cancelled', 'queued'])('a %s run is not answered', async (status) => {
    const s = await seed();
    await waitingRun(s, { status, idleSince: null });
    const h = harness();
    expect((await processTicketEvent(h.deps, reply(s), 'webhook')).outcome).toBe('ignored_reply_no_run');
    expect(h.deliverReply).not.toHaveBeenCalled();
  });

  it('two waiting runs on one ticket: ambiguous, nothing delivered', async () => {
    const s = await seed();
    await waitingRun(s);
    await paused(s);
    const h = harness();
    expect((await processTicketEvent(h.deps, reply(s), 'webhook')).outcome).toBe('ignored_reply_ambiguous');
    expect(h.deliverReply).not.toHaveBeenCalled();
  });

  it('a waiting run on another ticket is not answered', async () => {
    const s = await seed();
    await waitingRun(s, { ticketRef: '8' });
    const h = harness();
    expect((await processTicketEvent(h.deps, reply(s), 'webhook')).outcome).toBe('ignored_reply_no_run');
  });

  it('an untrusted author is ignored', async () => {
    const s = await seed();
    await waitingRun(s);
    const h = harness();
    const r = await processTicketEvent(h.deps, reply(s, 'x', { authorTrusted: false }), 'webhook');
    expect(r.outcome).toBe('ignored_unauthorized');
    expect(h.deliverReply).not.toHaveBeenCalled();
  });

  it('an unlinked commenter is ignored', async () => {
    const s = await seed();
    await waitingRun(s);
    const h = harness();
    const r = await processTicketEvent(
      h.deps,
      reply(s, 'x', { author: 'stranger', authorId: 'stranger-1' }),
      'webhook',
    );
    expect(r.outcome).toBe('ignored_owner_unlinked');
    expect(h.deliverReply).not.toHaveBeenCalled();
  });

  it('a commenter without a provider user id is ignored', async () => {
    const s = await seed();
    await waitingRun(s);
    const h = harness();
    const { authorId: _drop, ...noId } = reply(s);
    expect((await processTicketEvent(h.deps, noId, 'webhook')).outcome).toBe('ignored_owner_unlinked');
  });

  it('a viewer (no run:update) is ignored', async () => {
    const s = await seed({ role: 'viewer' });
    await waitingRun(s);
    const h = harness();
    expect((await processTicketEvent(h.deps, reply(s), 'webhook')).outcome).toBe('ignored_reply_not_permitted');
    expect(h.deliverReply).not.toHaveBeenCalled();
  });

  it('a linked person with no grant on the project is ignored', async () => {
    const s = await seed({ role: 'none' });
    await waitingRun(s);
    const h = harness();
    expect((await processTicketEvent(h.deps, reply(s), 'webhook')).outcome).toBe('ignored_reply_not_permitted');
  });

  it("run:update held for own runs only: allowed on their own run, refused on someone else's", async () => {
    const s = await seed();
    await admin.query(
      `update role_permissions set condition = 'own' where org_id = $1 and role_id = $2 and permission = 'run:update'`,
      [s.orgId, s.roleIds.member],
    );
    const otherOwner = await makeUser(`bob-${randomUUID().slice(0, 8)}`);
    const theirs = await waitingRun(s, { ownerUserId: otherOwner, ticketRef: '8' });
    const mine = await waitingRun(s, { ticketRef: '9' });
    const h = harness();
    const base = eventFor(s, { createdAt: REPLY_AT });
    expect((await processTicketEvent(h.deps, replyEvent({ ...base, ticketRef: '8' }, 'no'), 'webhook')).outcome).toBe(
      'ignored_reply_not_permitted',
    );
    expect((await processTicketEvent(h.deps, replyEvent({ ...base, ticketRef: '9' }, 'yes'), 'webhook')).outcome).toBe(
      'reply_delivered',
    );
    expect(h.deliverReply).toHaveBeenCalledExactlyOnceWith(s.orgId, mine, expect.objectContaining({ text: 'yes' }));
    expect(theirs).not.toBe(mine);
  });

  it("an any-permission member answers someone else's run", async () => {
    const s = await seed();
    await admin.query(
      `update role_permissions set condition = 'any' where org_id = $1 and role_id = $2 and permission = 'run:update'`,
      [s.orgId, s.roleIds.member],
    );
    const otherOwner = await makeUser(`bob-${randomUUID().slice(0, 8)}`);
    const runId = await waitingRun(s, { ownerUserId: otherOwner });
    const h = harness();
    expect((await processTicketEvent(h.deps, reply(s), 'webhook')).outcome).toBe('reply_delivered');
    expect(h.deliverReply).toHaveBeenCalledWith(s.orgId, runId, expect.anything());
  });

  it('the desk bot is ignored: it must never answer itself', async () => {
    const s = await seed();
    await waitingRun(s);
    const h = harness();
    const e = reply(s, 'x', { author: 'agentdesk[bot]', authorId: 'agentdesk[bot]', authorTrusted: false });
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('ignored_reply_bot');
    expect(h.deliverReply).not.toHaveBeenCalled();
  });

  it('a desk-flagged /reply on a shared board and code connection is still ignored as the bot (#493)', async () => {
    const s = await seed();
    await waitingRun(s);
    const h = harness();
    const e = { ...reply(s), authorIsDesk: true };
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('ignored_reply_bot');
    expect(h.deliverReply).not.toHaveBeenCalled();
  });

  it('an empty /reply is ignored', async () => {
    const s = await seed();
    await waitingRun(s);
    const h = harness();
    const e = eventFor(s, { createdAt: REPLY_AT, body: '/reply   ' });
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('ignored_reply_empty');
    expect(h.deliverReply).not.toHaveBeenCalled();
  });

  it('a comment that is not a reply signals nothing on a paused run', async () => {
    const s = await seed();
    await paused(s);
    const h = harness();
    const e = eventFor(s, { createdAt: REPLY_AT, body: 'Use Postgres' });
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('ignored_no_command');
    expect(h.deliverReply).not.toHaveBeenCalled();
  });

  it("a reply on another project's ticket never touches this project's run", async () => {
    const p1 = await seed();
    const p2 = await seed();
    await waitingRun(p1);
    const h = harness();
    expect((await processTicketEvent(h.deps, reply(p2), 'webhook')).outcome).toBe('ignored_reply_no_run');
    expect(h.deliverReply).not.toHaveBeenCalled();
  });

  it('one installation linked by two orgs: only the org owning the waiting run is delivered', async () => {
    const a = await seed();
    const b = await seed({ like: a });
    const runId = await waitingRun(a);
    const h = harness();
    await processTicketEvent(h.deps, reply(a), 'webhook');
    expect(h.deliverReply).toHaveBeenCalledExactlyOnceWith(a.orgId, runId, expect.anything());
    expect(await outcomesOf(b)).toEqual(['ignored_reply_no_run']);
  });

  it('the same comment through webhook then poll is delivered once', async () => {
    const s = await seed();
    await waitingRun(s);
    const h = harness();
    const e = reply(s);
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('reply_delivered');
    const again = await processTicketEvent(h.deps, { ...e, deliveryId: 'other-delivery' }, 'poll');
    expect(again.outcome).toBe('duplicate_comment');
    expect(h.deliverReply).toHaveBeenCalledTimes(1);
  });

  it('BR-20: a /reply to a waiting run is handed to the workflow, which alone decides about open terminals', async () => {
    const s = await seed();
    const runId = await waitingRun(s);
    const h = harness();
    expect(await processTicketEvent(h.deps, reply(s), 'webhook')).toEqual({ outcome: 'reply_delivered', runId });
    expect(h.deliverReply).toHaveBeenCalledTimes(1);
    expect(await outcomesOf(s)).toEqual(['reply_delivered']);
  });

  it('BR-21: a /reply the workflow refuses because someone typed is recorded as not waiting', async () => {
    const s = await seed();
    const runId = await waitingRun(s);
    const h = harness();
    h.deliverReply.mockResolvedValueOnce('not_waiting');
    expect((await processTicketEvent(h.deps, reply(s), 'webhook')).outcome).toBe('ignored_reply_not_waiting');
    expect(h.deliverReply).toHaveBeenCalledWith(s.orgId, runId, expect.objectContaining({ text: 'Use Postgres' }));
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it('a reply refused because a person typed tells the ticket that the reply failed', async () => {
    const s = await seed();
    await waitingRun(s);
    const h = harness();
    h.deliverReply.mockResolvedValueOnce('typed_into');
    expect((await processTicketEvent(h.deps, reply(s), 'webhook')).outcome).toBe('ignored_reply_not_waiting');
    expect(h.comment).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      boardPath: s.repoPath,
      ref: '7',
      text: REPLY_TYPED_NOTICE,
    });
    expect(REPLY_TYPED_NOTICE).toMatch(/^Agent Desk could not resume the run from your reply/);
    expect(await outcomesOf(s)).toEqual(['ignored_reply_not_waiting']);
  });

  it('a refused comment that arrives again under another delivery id is not told twice', async () => {
    const s = await seed();
    await waitingRun(s);
    const h = harness();
    h.deliverReply.mockResolvedValue('typed_into');
    const e = reply(s);
    await processTicketEvent(h.deps, e, 'webhook');
    await processTicketEvent(h.deps, { ...e, deliveryId: `${e.deliveryId}-again` }, 'poll');
    expect(h.comment).toHaveBeenCalledTimes(1);
    expect(await outcomesOf(s)).toEqual(['ignored_reply_not_waiting', 'ignored_reply_not_waiting']);
  });

  it('a not_waiting answer records ignored_reply_not_waiting', async () => {
    const s = await seed();
    await waitingRun(s);
    const h = harness();
    h.deliverReply.mockResolvedValueOnce('not_waiting');
    expect((await processTicketEvent(h.deps, reply(s), 'webhook')).outcome).toBe('ignored_reply_not_waiting');
    expect(await outcomesOf(s)).toEqual(['ignored_reply_not_waiting']);
    expect(h.comment).not.toHaveBeenCalled();
  });

  it.each(['error result', 'a throwing deliverer'])('%s records error and does not throw', async (kind) => {
    const s = await seed();
    await waitingRun(s);
    const h = harness();
    if (kind === 'error result') h.deliverReply.mockResolvedValueOnce('error');
    else h.deliverReply.mockRejectedValueOnce(new Error('temporal down'));
    expect((await processTicketEvent(h.deps, reply(s), 'webhook')).outcome).toBe('error');
    expect(await outcomesOf(s)).toEqual(['error']);
  });

  it('the reply text is never stored in Postgres, even when the first line is very long', async () => {
    const s = await seed();
    await waitingRun(s);
    const h = harness();
    const secret = `SECRET-${'z'.repeat(1500)}`;
    await processTicketEvent(h.deps, reply(s, secret), 'webhook');
    const rows = await inboundOf(s);
    expect(JSON.stringify(rows)).not.toContain('SECRET-');
    const events = await admin.query(`select * from run_events where org_id = $1`, [s.orgId]);
    expect(JSON.stringify(events.rows)).not.toContain('SECRET-');
  });
});

describe('processTicketEvent: intake on the plugin host, by ticket side', () => {
  const codeEvent = (s: Seed, over: Partial<TicketEvent> = {}) =>
    eventFor(s, { side: 'code', ticketRef: '8', ticketKind: 'pr', ...over });

  it('a board comment creates a run with ticket_side board and the checkout ref from the code plugin', async () => {
    const s = await seed();
    const h = harness();
    const r = await processTicketEvent(h.deps, eventFor(s, { ticketRef: '8' }), 'webhook');
    expect(r.outcome).toBe('run_created');
    expect(await runsOf(s)).toMatchObject([{ ticketSide: 'board', checkoutRef: 'main' }]);
    expect(h.getTicket).toHaveBeenCalledWith(expect.anything(), { boardPath: s.repoPath, ref: '8' });
    expect(h.getChangeRequest).not.toHaveBeenCalled();
  });

  it('same comment twice by webhook then poll creates one run (BR-16)', async () => {
    const s = await seed();
    const h = harness();
    const first = eventFor(s);
    expect((await processTicketEvent(h.deps, first, 'webhook')).outcome).toBe('run_created');
    const polled = { ...first, deliveryId: `d-${randomUUID()}` };
    const r = await processTicketEvent(h.deps, polled, 'poll', { orgId: s.orgId, projectId: s.projectId });
    expect(r.outcome).toBe('duplicate_comment');
    expect(await runsOf(s)).toHaveLength(1);
    expect(h.startRun).toHaveBeenCalledTimes(1);
  });

  it('an untrusted author creates no run (BR-15)', async () => {
    const s = await seed();
    const h = harness();
    const r = await processTicketEvent(h.deps, eventFor(s, { authorTrusted: false }), 'webhook');
    expect(r.outcome).toBe('ignored_unauthorized');
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.getTicket).not.toHaveBeenCalled();
  });

  it('a needs-reconnect board connection records ignored_connection and posts nothing (BR-4, FR-12)', async () => {
    const s = await seed({ connectionStatus: 'revoked' });
    const h = harness();
    const r = await processTicketEvent(h.deps, botTriggerEvent(eventFor(s), '2026-11-12T00:00:00Z'), 'webhook');
    expect(r.outcome).toBe('ignored_connection');
    expect(await inboundOf(s)).toMatchObject([{ outcome: 'ignored_connection', detail: 'needs_reconnect' }]);
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.getTicket).not.toHaveBeenCalled();
    expect(h.comment).not.toHaveBeenCalled();
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it('a pull request command on a repository-only project starts a run (BR-42)', async () => {
    const s = await seed();
    await withOrg(db, s.orgId, (tx) =>
      tx.update(projects).set({ boardConnectionId: null, boardPath: '' }).where(eq(projects.id, s.projectId)),
    );
    const h = harness({}, async (ref) => ({ ...ticket(Number(ref)), kind: 'pr' }));
    const r = await processTicketEvent(h.deps, codeEvent(s), 'webhook');
    expect(r.outcome).toBe('run_created');
    expect(await runsOf(s)).toMatchObject([{ ticketSide: 'code', ticketKind: 'pr', checkoutRef: 'refs/pull/8/head' }]);
    expect(h.getChangeRequest).toHaveBeenCalledWith(expect.anything(), { repoPath: s.repoPath, ref: '8' });
    expect(h.getTicket).not.toHaveBeenCalled();
    expect(h.startRun).toHaveBeenCalledTimes(1);
  });

  it.each(['webhook', 'poll'] as const)(
    'BR-3: an issue command on a repository-only project starts a run on the repository side, by %s',
    async (channel) => {
      const s = await seed();
      await withOrg(db, s.orgId, (tx) =>
        tx.update(projects).set({ boardConnectionId: null, boardPath: '' }).where(eq(projects.id, s.projectId)),
      );
      const h = harness();
      // A code host reports an issue comment on the board side; with no board, it belongs to the repository.
      const known = channel === 'poll' ? { orgId: s.orgId, projectId: s.projectId } : undefined;
      const e = eventFor(s, channel === 'poll' ? { side: 'code' } : {});
      const r = await processTicketEvent(h.deps, e, channel, known);
      expect(r.outcome).toBe('run_created');
      expect(await runsOf(s)).toMatchObject([{ ticketSide: 'code', ticketKind: 'issue', checkoutRef: 'main' }]);
      expect(await inboundOf(s)).toMatchObject([{ side: 'code' }]);
      expect(h.getTicket).toHaveBeenCalledWith(expect.anything(), { boardPath: s.repoPath, ref: '7' });
      expect(h.getChangeRequest).not.toHaveBeenCalled();
    },
  );

  it('a board event on a repository-only project records nothing and calls nothing (BR-42)', async () => {
    const s = await seed();
    await withOrg(db, s.orgId, (tx) =>
      tx.update(projects).set({ boardConnectionId: null, boardPath: '' }).where(eq(projects.id, s.projectId)),
    );
    const h = harness();
    const target = { orgId: s.orgId, projectId: s.projectId };
    const r = await processTicketEvent(h.deps, eventFor(s), 'webhook', target);
    expect(r.outcome).toBe('ignored_unknown_project');
    expect(await inboundOf(s)).toHaveLength(0);
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.getTicket).not.toHaveBeenCalled();
    expect(h.comment).not.toHaveBeenCalled();
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it('a board-only project records nothing and starts no run, even for a code-side event (BR-43)', async () => {
    const s = await seed();
    await withOrg(db, s.orgId, (tx) =>
      tx.update(projects).set({ codeConnectionId: null, repoPath: '' }).where(eq(projects.id, s.projectId)),
    );
    const h = harness({}, async (ref) => ({ ...ticket(Number(ref)), kind: 'pr' }));
    const target = { orgId: s.orgId, projectId: s.projectId };
    for (const event of [eventFor(s), codeEvent(s)]) {
      const r = await processTicketEvent(h.deps, event, 'webhook', target);
      expect(r.outcome).toBe('ignored_unknown_project');
    }
    expect(await inboundOf(s)).toHaveLength(0);
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.getChangeRequest).not.toHaveBeenCalled();
  });

  it('a needs-reconnect board still lets a pull request command start a run (BR-46)', async () => {
    const s = await seed({ separateCode: true, connectionStatus: 'revoked' });
    const h = harness({}, async (ref) => ({ ...ticket(Number(ref)), kind: 'pr' }));
    const r = await processTicketEvent(h.deps, codeEvent(s, { externalId: s.codeExternalId }), 'webhook');
    expect(r.outcome).toBe('run_created');
    expect(await runsOf(s)).toMatchObject([{ ticketSide: 'code', ticketKind: 'pr' }]);
    // The board side itself still takes no intake.
    const board = await processTicketEvent(h.deps, eventFor(s), 'webhook');
    expect(board.outcome).toBe('ignored_connection');
  });

  it('a needs-reconnect code side starts no run (BR-46)', async () => {
    const s = await seed({ separateCode: true });
    await withOrg(db, s.orgId, async (tx) => {
      const [p] = await tx
        .select({ code: projects.codeConnectionId })
        .from(projects)
        .where(eq(projects.id, s.projectId));
      await tx.update(connections).set({ status: 'revoked' }).where(eq(connections.id, p!.code!));
    });
    const h = harness({}, async (ref) => ({ ...ticket(Number(ref)), kind: 'pr' }));
    const r = await processTicketEvent(h.deps, codeEvent(s, { externalId: s.codeExternalId }), 'webhook');
    expect(r.outcome).toBe('ignored_connection');
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.getChangeRequest).not.toHaveBeenCalled();
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it('an unavailable provider records ignored_connection', async () => {
    const s = await seed();
    const h = harness({}, undefined, { installed: false });
    const r = await processTicketEvent(h.deps, eventFor(s), 'webhook');
    expect(r.outcome).toBe('ignored_connection');
    expect(await inboundOf(s)).toMatchObject([{ outcome: 'ignored_connection', detail: 'unavailable' }]);
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.getTicket).not.toHaveBeenCalled();
  });

  it('a project created before 0055 (migrated: one connection for board and code, board path = repo path) resolves and starts a run (BR-28)', async () => {
    const s = await seed();
    const [row] = await admin
      .query<{ board: string; code: string; board_path: string }>(
        `select board_connection_id as board, code_connection_id as code, board_path from projects where id = $1`,
        [s.projectId],
      )
      .then((r) => r.rows);
    expect(row).toMatchObject({ board_path: s.repoPath });
    expect(row!.board).toBe(row!.code);
    const h = harness();
    const r = await processTicketEvent(h.deps, eventFor(s), 'webhook');
    expect(r.outcome).toBe('run_created');
    expect(await runsOf(s)).toMatchObject([{ ticketSide: 'board' }]);
    expect(h.getTicket).toHaveBeenCalledWith(expect.anything(), { boardPath: s.repoPath, ref: '7' });
  });

  it('a code-side comment reads the change request through the code connection and records ticket_side code', async () => {
    const s = await seed();
    const h = harness({}, async (ref) => ({ ...ticket(Number(ref)), kind: 'pr' }));
    const r = await processTicketEvent(h.deps, codeEvent(s), 'webhook');
    expect(r.outcome).toBe('run_created');
    expect(await runsOf(s)).toMatchObject([{ ticketSide: 'code', ticketRef: '8', checkoutRef: 'refs/pull/8/head' }]);
    expect(h.getChangeRequest).toHaveBeenCalledWith(expect.anything(), { repoPath: s.repoPath, ref: '8' });
    expect(h.getTicket).not.toHaveBeenCalled();
  });

  it('a change-request comment in a mixed project creates a run with ticket_side code (BR-34)', async () => {
    const s = await seed({ separateCode: true });
    const h = harness({}, async (ref) => ({ ...ticket(Number(ref)), kind: 'pr' }));
    const r = await processTicketEvent(h.deps, codeEvent(s, { externalId: s.codeExternalId }), 'webhook');
    expect(r.outcome).toBe('run_created');
    expect(await runsOf(s)).toMatchObject([
      { ticketSide: 'code', ticketKind: 'pr', ticketRef: '8', checkoutRef: 'refs/pull/8/head', ownerUserId: s.ownerId },
    ]);
    expect(h.getChangeRequest).toHaveBeenCalledWith(expect.anything(), { repoPath: s.repoPath, ref: '8' });
    expect(h.getTicket).not.toHaveBeenCalled();
  });

  /** A project whose board is a place other than the repository, on a connection of its own. */
  const boardElsewhere = async (over: Parameters<typeof seed>[0] = {}) => {
    const s = await seed({ separateCode: true, ...over });
    await withOrg(db, s.orgId, (tx) =>
      tx
        .update(projects)
        .set({ boardPath: `acme/board-${s.projectId}` })
        .where(eq(projects.id, s.projectId)),
    );
    return s;
  };
  const known = (s: Seed) => ({ orgId: s.orgId, projectId: s.projectId });

  it('BR-3: an issue command by webhook with the board elsewhere starts a run on the repository side', async () => {
    const s = await boardElsewhere();
    const h = harness();
    // As a code host reports it: side board, through the code connection.
    const e = eventFor(s, { externalId: s.codeExternalId, ticketRef: '9' });
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('run_created');
    expect(await runsOf(s)).toMatchObject([{ ticketSide: 'code', ticketKind: 'issue', checkoutRef: 'main' }]);
    expect(h.getTicket).toHaveBeenCalledExactlyOnceWith(expect.anything(), { boardPath: s.repoPath, ref: '9' });
    expect(h.getChangeRequest).not.toHaveBeenCalled();
  });

  it('BR-3: two projects on one repository each get an issue command: one as its board, one as its repository', async () => {
    const boarded = await seed();
    const other = await seed({ like: boarded });
    await withOrg(db, other.orgId, (tx) =>
      tx.update(projects).set({ boardPath: 'acme/elsewhere' }).where(eq(projects.id, other.projectId)),
    );
    const h = harness();
    // As a code host reports it, on the board side: it matches the first project's board only.
    expect((await processTicketEvent(h.deps, eventFor(boarded), 'webhook')).outcome).toBe('run_created');
    expect(await runsOf(boarded)).toMatchObject([{ ticketSide: 'board' }]);
    expect(await runsOf(other)).toMatchObject([{ ticketSide: 'code', ticketKind: 'issue' }]);
  });

  it('BR-3: an issue command by polling with the board elsewhere starts a run on the repository side', async () => {
    const s = await boardElsewhere();
    const h = harness();
    const e = codeEvent(s, { externalId: s.codeExternalId, ticketRef: '9', ticketKind: 'issue' });
    expect((await processTicketEvent(h.deps, e, 'poll', known(s))).outcome).toBe('run_created');
    expect(await runsOf(s)).toMatchObject([{ ticketSide: 'code', ticketKind: 'issue', triggerSource: 'polling' }]);
    expect(h.getTicket).toHaveBeenCalledExactlyOnceWith(expect.anything(), { boardPath: s.repoPath, ref: '9' });
  });

  it('BR-3: a repository-side event whose fetched kind is an issue starts a run', async () => {
    const s = await boardElsewhere();
    const h = harness({}, async (ref) => ({ ...ticket(Number(ref)), kind: 'issue' }));
    const e = codeEvent(s, { externalId: s.codeExternalId });
    delete e.ticketKind;
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('run_created');
    expect(await runsOf(s)).toMatchObject([{ ticketSide: 'code', ticketKind: 'issue' }]);
  });

  it('BR-5: an issue comment that arrives by webhook and by polling starts one run', async () => {
    const s = await boardElsewhere();
    const h = harness();
    const e = eventFor(s, { externalId: s.codeExternalId, ticketRef: '9' });
    await processTicketEvent(h.deps, e, 'webhook');
    const again = { ...e, side: 'code' as const, deliveryId: `poll-${e.commentId}` };
    expect((await processTicketEvent(h.deps, again, 'poll', known(s))).outcome).toBe('duplicate_comment');
    expect(await runsOf(s)).toHaveLength(1);
  });

  it('BR-4: an issue of the repository that is the board belongs to the board, whose trigger mode applies', async () => {
    // Two connections to one repository: their modes can differ.
    const s = await seed({ separateCode: true });
    await withOrg(db, s.orgId, (tx) =>
      tx.update(projects).set({ codeTriggerMode: 'polling' }).where(eq(projects.id, s.projectId)),
    );
    const h = harness();
    const e = codeEvent(s, { externalId: s.codeExternalId, ticketKind: 'issue' });
    const r = await processTicketEvent(h.deps, e, 'webhook');
    expect(r.outcome).toBe('run_created');
    expect(await runsOf(s)).toMatchObject([{ ticketSide: 'board', ticketKind: 'issue' }]);
    expect(h.getTicket).toHaveBeenCalled();
  });

  it.each(['webhook', 'poll'] as const)(
    'BR-2: a pull request comment on a shared connection belongs to the repository, by %s',
    async (channel) => {
      const s = await seed();
      const h = harness({}, async (ref) => ({ ...ticket(Number(ref)), kind: 'pr' }));
      const e = eventFor(s, { ticketRef: '8', ticketKind: 'pr' });
      const r = await processTicketEvent(h.deps, e, channel, channel === 'poll' ? known(s) : undefined);
      expect(r.outcome).toBe('run_created');
      expect(await runsOf(s)).toMatchObject([{ ticketSide: 'code', checkoutRef: 'refs/pull/8/head' }]);
      expect(h.getChangeRequest).toHaveBeenCalledWith(expect.anything(), { repoPath: s.repoPath, ref: '8' });
      expect(h.getTicket).not.toHaveBeenCalled();
    },
  );

  it('BR-2: the repository trigger mode, not the board one, decides about a pull request comment', async () => {
    const s = await seed({ separateCode: true });
    await withOrg(db, s.orgId, (tx) =>
      tx.update(projects).set({ triggerMode: 'polling' }).where(eq(projects.id, s.projectId)),
    );
    const h = harness({}, async (ref) => ({ ...ticket(Number(ref)), kind: 'pr' }));
    const r = await processTicketEvent(h.deps, eventFor(s, { ticketRef: '8', ticketKind: 'pr' }), 'webhook');
    expect(r.outcome).toBe('run_created');
    expect(await inboundOf(s)).toMatchObject([{ side: 'code' }]);
  });

  it('BR-8: an issue command is ignored_target when the repository plugin cannot read issues', async () => {
    const s = await boardElsewhere();
    const h = harness({}, undefined, { noBoardPart: true });
    const e = codeEvent(s, { externalId: s.codeExternalId, ticketKind: 'issue' });
    expect((await processTicketEvent(h.deps, e, 'poll', known(s))).outcome).toBe('ignored_target');
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.getChangeRequest).not.toHaveBeenCalled();
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it.each([
    ['the deployment leaves the board capability off', async () => ({ boardOff: true })],
    [
      'the org disabled the board capability',
      async (orgId: string) => {
        const availability = new FakePluginAvailability();
        await availability.setOrg(orgId, 'fake-board', false, 'admin');
        return { availability };
      },
    ],
  ])('BR-8: an issue command is ignored_target when %s', async (_name, off) => {
    const s = await boardElsewhere();
    // As connected with the board off: the connection itself claims no board, so it stays healthy.
    await withOrg(db, s.orgId, (tx) =>
      tx
        .update(connections)
        .set({ capabilities: { code: true, board: false } })
        .where(eq(connections.externalId, s.codeExternalId)),
    );
    const h = harness({}, undefined, await off(s.orgId));
    const e = codeEvent(s, { externalId: s.codeExternalId, ticketKind: 'issue' });
    expect((await processTicketEvent(h.deps, e, 'poll', known(s))).outcome).toBe('ignored_target');
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it.each([
    ['an untrusted author', { authorTrusted: false }, 'ignored_unauthorized'],
    ['an unmapped author', { authorId: 'nobody', author: 'nobody' }, 'ignored_owner_unlinked'],
  ])('BR-7: %s starts nothing from a repository issue', async (_name, over, outcome) => {
    const s = await boardElsewhere();
    const h = harness();
    const e = codeEvent(s, { externalId: s.codeExternalId, ticketKind: 'issue', ...over });
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe(outcome);
    expect(await runsOf(s)).toHaveLength(0);
    expect(h.getTicket).not.toHaveBeenCalled();
  });

  it('BR-7: a commenter without run:create starts nothing from a repository issue', async () => {
    const s = await boardElsewhere({ role: 'viewer' });
    const h = harness();
    const e = codeEvent(s, { externalId: s.codeExternalId, ticketKind: 'issue' });
    expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('ignored_owner_not_permitted');
    expect(await runsOf(s)).toHaveLength(0);
  });

  /** A run a pull request comment created before the side rule: on the board side of a shared connection. */
  const oldPrRun = (s: Seed, status: 'idle' | 'succeeded') =>
    withOrg(db, s.orgId, async (tx) => {
      const [r] = await tx
        .insert(runs)
        .values({
          orgId: s.orgId,
          projectId: s.projectId,
          command: 'code-review',
          ticketRef: '8',
          ticketKind: 'pr',
          ticketSide: 'board',
          checkoutRef: 'refs/pull/8/head',
          triggerSource: 'webhook',
          status,
          ...(status === 'idle' ? { idleSince: new Date('2026-11-11T00:00:00Z') } : {}),
          ownerUserId: s.ownerId,
        })
        .returning({ id: runs.id });
      return r!.id;
    });

  it('a /reply on a pull request reaches an older board-side run of a shared connection', async () => {
    const s = await seed();
    const runId = await oldPrRun(s, 'idle');
    const h = harness();
    const e = replyEvent(eventFor(s, { ticketRef: '8', ticketKind: 'pr' }), 'Use Postgres');
    expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'reply_delivered', runId });
  });

  it('the runs-per-ticket limit counts older board-side pull request runs of a shared connection', async () => {
    const s = await seed({ maxRunsPerTicket: 1 });
    await oldPrRun(s, 'succeeded');
    const h = harness({}, async (ref) => ({ ...ticket(Number(ref)), kind: 'pr' }));
    const r = await processTicketEvent(h.deps, codeEvent(s), 'webhook');
    expect(r.outcome).toBe('ignored_max_runs');
  });

  it('a same-connection project still handles issues and pull requests as today (BR-28)', async () => {
    const s = await seed();
    const h = harness({}, async (ref) => ({ ...ticket(Number(ref)), kind: ref === '8' ? 'pr' : 'issue' }));
    expect(
      (await processTicketEvent(h.deps, eventFor(s, { ticketRef: '9', ticketKind: 'issue' }), 'webhook')).outcome,
    ).toBe('run_created');
    expect((await processTicketEvent(h.deps, codeEvent(s), 'webhook')).outcome).toBe('run_created');
    expect(await runsOf(s)).toHaveLength(2);
  });

  describe('the reply is delivered to the ticket side', () => {
    const waiting = (s: Seed, ticketSide: 'board' | 'code') =>
      withOrg(db, s.orgId, async (tx) => {
        const [r] = await tx
          .insert(runs)
          .values({
            orgId: s.orgId,
            projectId: s.projectId,
            command: 'code-review',
            ticketRef: '7',
            ticketKind: 'issue',
            ticketSide,
            checkoutRef: 'main',
            triggerSource: 'webhook',
            status: 'idle',
            idleSince: new Date('2026-11-11T00:00:00Z'),
            ownerUserId: s.ownerId,
          })
          .returning({ id: runs.id });
        return r!.id;
      });

    it('a code-side reply answers the code-side run and a board-side reply on the same ref does not', async () => {
      const s = await seed();
      const runId = await waiting(s, 'code');
      const h = harness();
      const board = replyEvent(eventFor(s), 'Use Postgres');
      expect((await processTicketEvent(h.deps, board, 'webhook')).outcome).toBe('ignored_reply_no_run');
      expect(h.deliverReply).not.toHaveBeenCalled();
      const code = replyEvent(eventFor(s, { side: 'code', ticketKind: 'pr' }), 'Use Postgres');
      expect((await processTicketEvent(h.deps, code, 'webhook')).outcome).toBe('reply_delivered');
      expect(h.deliverReply).toHaveBeenCalledExactlyOnceWith(
        s.orgId,
        runId,
        expect.objectContaining({ text: 'Use Postgres' }),
      );
    });
  });

  describe('the owner notice', () => {
    /** Two runs claim the comment and the later claim's run has no owner: the notice is posted at once (no hold). */
    const claimedTwice = async (s: Seed, ticketRef: string, e: { commentId: string }) => {
      for (let i = 0; i < 2; i++) {
        const runId = await withOrg(db, s.orgId, async (tx) => {
          const [r] = await tx
            .insert(runs)
            .values({
              orgId: s.orgId,
              projectId: s.projectId,
              command: 'origin',
              ticketRef,
              ticketKind: 'issue',
              checkoutRef: 'main',
              triggerSource: 'webhook',
              status: 'running',
              ownerUserId: i === 0 ? s.ownerId : null,
              startedAt: new Date('2026-11-11T23:00:00Z'),
            })
            .returning({ id: runs.id });
          return r!.id;
        });
        await seedClaim(db, {
          orgId: s.orgId,
          projectId: s.projectId,
          runId,
          commentId: e.commentId,
          createdAt: `2026-11-11T23:0${i}:00Z`,
        });
      }
    };

    it('comments through the board connection for a board-side trigger', async () => {
      const s = await seed();
      const h = harness();
      const e = botTriggerEvent(eventFor(s), '2026-11-12T00:00:00Z');
      await claimedTwice(s, '7', e);
      expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'ignored_owner_unlinked' });
      expect(h.comment).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        boardPath: s.repoPath,
        ref: '7',
        text: OWNER_UNDETECTED_NOTICE,
      });
      expect(h.commentOnChangeRequest).not.toHaveBeenCalled();
    });

    it('comments on the change request through the code connection for a code-side trigger', async () => {
      const s = await seed();
      const h = harness();
      const e = botTriggerEvent(
        eventFor(s, { side: 'code', ticketRef: '8', ticketKind: 'pr' }),
        '2026-11-12T00:00:00Z',
      );
      await claimedTwice(s, '8', e);
      expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'ignored_owner_unlinked' });
      expect(h.commentOnChangeRequest).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        repoPath: s.repoPath,
        ref: '8',
        text: OWNER_UNDETECTED_NOTICE,
      });
      expect(h.comment).not.toHaveBeenCalled();
    });

    it('comments on the repository issue through the code connection when the board is elsewhere', async () => {
      const s = await boardElsewhere();
      const h = harness();
      const e = botTriggerEvent(
        codeEvent(s, { externalId: s.codeExternalId, ticketKind: 'issue' }),
        '2026-11-12T00:00:00Z',
      );
      await claimedTwice(s, '8', e);
      expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('ignored_owner_unlinked');
      expect(h.comment).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        boardPath: s.repoPath,
        ref: '8',
        text: OWNER_UNDETECTED_NOTICE,
      });
      expect(h.commentOnChangeRequest).not.toHaveBeenCalled();
    });
  });
});

describe('runner resolution (BR-36, BR-39, BR-49)', () => {
  const LARGE = { cpuMillicores: 4000, memoryMiB: 8192 };

  async function addRunners(s: Seed) {
    return withOrg(db, s.orgId, async (tx) => {
      const [def] = await tx
        .insert(runners)
        .values({ orgId: s.orgId, projectId: s.projectId, name: 'Default', isDefault: true })
        .returning({ id: runners.id });
      const [large] = await tx
        .insert(runners)
        .values({ orgId: s.orgId, projectId: s.projectId, name: 'Large', size: LARGE })
        .returning({ id: runners.id });
      return { defaultId: def!.id, largeId: large!.id };
    });
  }
  const pinRule = (s: Seed, runnerId: string | null) =>
    withOrg(db, s.orgId, (tx) => tx.update(rules).set({ runnerId }).where(eq(rules.projectId, s.projectId)));

  function spawnerDeps() {
    const startRun = vi.fn(async (_orgId: string, _runId: string) => {});
    const code = { checkoutRef: () => 'main' } as unknown as CodePart;
    const deps: SpawnerFiringDeps = {
      db,
      host: makeHost({ board: {} as BoardPart, code }),
      startRun,
      pod: POD,
      log: { warn: vi.fn(), info: vi.fn() },
    };
    return deps;
  }
  async function addSpawner(s: Seed, runnerId: string | null) {
    const [row] = await withOrg(db, s.orgId, (tx) =>
      tx
        .insert(rules)
        .values({
          orgId: s.orgId,
          projectId: s.projectId,
          name: `Nightly ${randomUUID().slice(0, 8)}`,
          triggerType: 'schedule',
          triggerConfig: { cron: '0 9 * * *', timeZone: 'Asia/Saigon' },
          command: null,
          ownerUserId: s.ownerId,
          skillName: 'update-docs',
          runnerId,
        })
        .returning({ id: rules.id }),
    );
    return row!.id;
  }
  const fireManual = (s: Seed, spawnerId: string) =>
    processSpawnerFiring(spawnerDeps(), {
      orgId: s.orgId,
      projectId: s.projectId,
      spawnerId,
      scheduledFor: null,
      source: 'manual',
      actorUserId: s.ownerId,
    });
  const finish = (s: Seed) =>
    withOrg(db, s.orgId, (tx) => tx.update(runs).set({ status: 'succeeded' }).where(eq(runs.projectId, s.projectId)));

  it('a command run on a rule pinned to Large records Large id and name', async () => {
    const s = await seed();
    const r = await addRunners(s);
    await pinRule(s, r.largeId);
    expect((await processTicketEvent(harness().deps, eventFor(s), 'webhook')).outcome).toBe('run_created');
    expect((await runsOf(s))[0]).toMatchObject({ runnerId: r.largeId, runnerName: 'Large' });
  });

  it('a command run records the size of its runner', async () => {
    const s = await seed();
    const r = await addRunners(s);
    await pinRule(s, r.largeId);
    await processTicketEvent(harness().deps, eventFor(s), 'webhook');
    expect((await runsOf(s))[0]).toMatchObject({ runnerSize: LARGE });
  });

  it('a run on a runner with no size records the RUN_POD_* default size, and a run with no runner records none', async () => {
    const s = await seed();
    const r = await addRunners(s);
    const id = await addSpawner(s, null);
    await fireManual(s, id);
    const spawned = (await runsOf(s)).find((x) => x.runnerId === r.defaultId);
    expect(spawned).toMatchObject({ runnerSize: POD_DEFAULT_SIZE });
    const bare = await seed();
    expect((await processTicketEvent(harness().deps, eventFor(bare), 'webhook')).outcome).toBe('run_created');
    expect((await runsOf(bare))[0]).toMatchObject({ runnerId: null, runnerSize: null });
  });

  it('a Run now run on a spawner pinned to Large records Large id and name', async () => {
    const s = await seed();
    const r = await addRunners(s);
    const id = await addSpawner(s, r.largeId);
    expect((await fireManual(s, id)).outcome).toBe('started');
    expect((await runsOf(s))[0]).toMatchObject({ runnerId: r.largeId, runnerName: 'Large' });
  });

  it('a Project-default spawner records the default; after the default moves the next run records the new one', async () => {
    const s = await seed();
    const r = await addRunners(s);
    const id = await addSpawner(s, null);
    await fireManual(s, id);
    await finish(s);
    await withOrg(db, s.orgId, async (tx) => {
      await tx.update(runners).set({ isDefault: false }).where(eq(runners.id, r.defaultId));
      await tx.update(runners).set({ isDefault: true }).where(eq(runners.id, r.largeId));
    });
    await fireManual(s, id);
    const all = await runsOf(s);
    expect(all.map((x) => x.runnerName).sort()).toEqual(['Default', 'Large']);
    expect(all.find((x) => x.runnerId === r.defaultId)).toMatchObject({ runnerName: 'Default' });
    expect(all.find((x) => x.runnerId === r.largeId)).toMatchObject({ runnerName: 'Large' });
  });

  it('a rename after intake leaves runner_name frozen', async () => {
    const s = await seed();
    const r = await addRunners(s);
    await pinRule(s, r.largeId);
    await processTicketEvent(harness().deps, eventFor(s), 'webhook');
    await withOrg(db, s.orgId, (tx) => tx.update(runners).set({ name: 'Huge' }).where(eq(runners.id, r.largeId)));
    expect((await runsOf(s))[0]).toMatchObject({ runnerId: r.largeId, runnerName: 'Large' });
  });

  it('a spawner whose runner is in another project starts no run', async () => {
    const s = await seed();
    const other = await seed();
    await addRunners(s);
    const foreign = await addRunners(other);
    const id = await addSpawner(s, foreign.largeId);
    await expect(fireManual(s, id)).rejects.toThrow();
    expect(await runsOf(s)).toHaveLength(0);
  });
});

describe('pending trigger', () => {
  const sweepDeps = (starter: WorkflowStarter, h: ReturnType<typeof harness>) => ({
    db,
    starter,
    host: h.deps.host,
    pod: POD,
    botLogin: h.deps.botLogin,
    ...(h.deps.log ? { log: h.deps.log } : {}),
  });
  const okStarter: WorkflowStarter = { start: async () => ({}) };

  /** A running run of `ownerUserId` on ticket 7 with no skill, so it does not trip the active-run guard. */
  const claimerRun = (s: Seed, ownerUserId: string | null = s.ownerId) =>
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
          ownerUserId,
        })
        .returning({ id: runs.id });
      return r!.id;
    });
  const claim = (s: Seed, runId: string, commentId: string) =>
    seedClaim(db, { orgId: s.orgId, projectId: s.projectId, runId, commentId });

  const held = async (
    s: Seed,
    o: {
      status: 'waiting' | 'refused' | 'started' | 'adopted';
      reason?: 'ignored_owner_unlinked' | 'ignored_owner_not_permitted';
      holdUntil?: 'past' | 'future';
      noInbound?: boolean;
      runId?: string;
      ticketRef?: string;
    },
  ) => {
    const e = botTriggerEvent(eventFor(s, { ticketRef: o.ticketRef ?? '7' }), '2026-11-12T00:00:00Z');
    const outcome = o.status === 'waiting' ? 'pending_owner' : (o.reason ?? 'run_created');
    const inboundId = o.noInbound
      ? null
      : await withOrg(db, s.orgId, async (tx) => {
          const [r] = await tx
            .insert(inboundEvents)
            .values({
              provider: 'fake',
              channel: 'webhook',
              deliveryId: e.deliveryId,
              commentId: e.commentId,
              orgId: s.orgId,
              projectId: s.projectId,
              outcome,
              side: 'board',
              ticketRef: e.ticketRef,
              author: e.author,
              command: 'code-review',
            })
            .returning({ id: inboundEvents.id });
          return r!.id;
        });
    const id = await seedPendingTrigger(db, {
      orgId: s.orgId,
      projectId: s.projectId,
      inboundEventId: inboundId,
      event: e,
      channel: 'webhook',
      status: o.status,
      ...(o.reason ? { reason: o.reason } : {}),
      ...(o.holdUntil ? { holdUntil: o.holdUntil } : {}),
      ...(o.runId ? { runId: o.runId } : {}),
    });
    return { e, id, inboundId, ref: { orgId: s.orgId, projectId: s.projectId, pendingTriggerId: id } };
  };
  const rowOf = async (s: Seed, id: string) =>
    (await withOrg(db, s.orgId, (tx) => tx.select().from(pendingTriggers).where(eq(pendingTriggers.id, id))))[0];
  const inboundById = async (s: Seed, id: string | null) =>
    (
      await withOrg(db, s.orgId, (tx) =>
        tx
          .select()
          .from(inboundEvents)
          .where(eq(inboundEvents.id, id ?? '')),
      )
    )[0];
  /** Notices posted on this project's board; a sweep also settles other tests' rows, which are not counted. */
  const notices = (h: ReturnType<typeof harness>, s: Seed) =>
    h.comment.mock.calls.filter((c) => c[1].text === OWNER_UNDETECTED_NOTICE && c[1].boardPath === s.repoPath).length;

  const waitingHookClaim = (s: Seed, runId: string, commentId: string) =>
    seedClaim(db, { orgId: s.orgId, projectId: s.projectId, runId, commentId, source: 'hook', awaitsBroker: true });
  const startedBy = async (s: Seed, commentId: string) =>
    (await runsOf(s)).filter((x) => x.triggerCommentId === commentId);

  it('a waiting hook claim already stored still holds the command at intake', async () => {
    const s = await seed();
    const h = harness();
    const e = botTriggerEvent(eventFor(s), '2026-11-12T00:00:00Z');
    await waitingHookClaim(s, await claimerRun(s), e.commentId);
    expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'pending_owner' });
    expect(await startedBy(s, e.commentId)).toHaveLength(0);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it('a waiting hook claim starts the held command once, when the hold ends', async () => {
    const s = await seed();
    const h = harness();
    const t = await held(s, { status: 'waiting', holdUntil: 'future' });
    const claimer = await claimerRun(s);
    await waitingHookClaim(s, claimer, t.e.commentId);
    expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('waiting');
    await settleWaitingPendingTriggers(h.deps);
    expect((await rowOf(s, t.id))?.status).toBe('waiting');
    expect(await startedBy(s, t.e.commentId)).toHaveLength(0);

    await withOrg(db, s.orgId, (tx) =>
      tx
        .update(pendingTriggers)
        .set({ holdUntil: sql`now() - interval '1 minute'` })
        .where(eq(pendingTriggers.id, t.id)),
    );
    await settleWaitingPendingTriggers(h.deps);
    await settleWaitingPendingTriggers(h.deps);
    const started = await startedBy(s, t.e.commentId);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ ownerUserId: s.ownerId, originRunId: claimer });
    expect(await rowOf(s, t.id)).toMatchObject({ status: 'started', runId: started[0]?.id });
    expect(notices(h, s)).toBe(0);
  });

  it('a waiting hook claim that arrives after the refusal still starts the command', async () => {
    const s = await seed();
    const h = harness();
    const t = await held(s, { status: 'refused', reason: 'ignored_owner_unlinked' });
    const claimer = await claimerRun(s);
    await waitingHookClaim(s, claimer, t.e.commentId);
    expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('started');
    const started = await startedBy(s, t.e.commentId);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ originRunId: claimer });
  });

  it('BR-4: a claim within the wait starts a run owned by the claimer, with that run as its origin', async () => {
    const s = await seed();
    const h = harness();
    const t = await held(s, { status: 'waiting' });
    const claimer = await claimerRun(s);
    await claim(s, claimer, t.e.commentId);
    const r = await resolvePendingTrigger(h.deps, t.ref);
    expect(r.outcome).toBe('started');
    const [run] = (await runsOf(s)).filter((x) => x.triggerCommentId === t.e.commentId);
    expect(run).toMatchObject({
      ownerUserId: s.ownerId,
      originRunId: claimer,
      inboundEventId: t.inboundId,
      args: 'fast',
      status: 'queued',
    });
    expect(r.runId).toBe(run?.id);
    expect(await rowOf(s, t.id)).toMatchObject({ status: 'started', runId: run?.id });
    expect((await inboundById(s, t.inboundId))?.outcome).toBe('run_created');
    expect(h.startRun).toHaveBeenCalledWith(s.orgId, run?.id);
  });

  /** A held command on issue 7 of the repository, the board somewhere else (BR-3). */
  const heldRepositoryIssue = async () => {
    const s = await seed({ separateCode: true });
    await withOrg(db, s.orgId, (tx) =>
      tx
        .update(projects)
        .set({ boardPath: `acme/board-${s.projectId}` })
        .where(eq(projects.id, s.projectId)),
    );
    const e = botTriggerEvent(
      eventFor(s, { side: 'code', externalId: s.codeExternalId, ticketKind: 'issue' }),
      '2026-11-12T00:00:00Z',
    );
    const id = await seedPendingTrigger(db, {
      orgId: s.orgId,
      projectId: s.projectId,
      inboundEventId: null,
      event: e,
      channel: 'poll',
      status: 'waiting',
    });
    return { s, e, ref: { orgId: s.orgId, projectId: s.projectId, pendingTriggerId: id } };
  };

  it('a claimed held command on a repository issue reads the issue of the repository', async () => {
    const { s, e, ref } = await heldRepositoryIssue();
    const h = harness();
    await claim(s, await claimerRun(s), e.commentId);
    expect((await resolvePendingTrigger(h.deps, ref)).outcome).toBe('started');
    expect(h.getTicket).toHaveBeenCalledExactlyOnceWith(expect.anything(), { boardPath: s.repoPath, ref: '7' });
    expect(h.getChangeRequest).not.toHaveBeenCalled();
  });

  it('a refused held command on a repository issue posts its notice through the board part', async () => {
    const { s, e, ref } = await heldRepositoryIssue();
    const h = harness();
    await claim(s, await claimerRun(s, null), e.commentId);
    expect((await resolvePendingTrigger(h.deps, ref)).outcome).toBe('refused_unlinked');
    expect(h.comment).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      boardPath: s.repoPath,
      ref: '7',
      text: OWNER_UNDETECTED_NOTICE,
    });
    expect(h.commentOnChangeRequest).not.toHaveBeenCalled();
  });

  it('BR-5: a waiting trigger whose hold is over is refused once by the sweep, with one notice and no owner by time', async () => {
    const s = await seed();
    const h = harness();
    const t = await held(s, { status: 'waiting', holdUntil: 'past' });
    await sweepOutbox(sweepDeps(okStarter, h));
    expect(await rowOf(s, t.id)).toMatchObject({ status: 'refused', reason: 'ignored_owner_unlinked' });
    expect((await inboundById(s, t.inboundId))?.outcome).toBe('ignored_owner_unlinked');
    expect(await runsOf(s)).toHaveLength(0);
    expect(notices(h, s)).toBe(1);
    await sweepOutbox(sweepDeps(okStarter, h));
    expect(notices(h, s)).toBe(1);
  });

  it('a waiting trigger whose hold is not over and has no claim stays waiting', async () => {
    const s = await seed();
    const h = harness();
    const t = await held(s, { status: 'waiting', holdUntil: 'future' });
    expect((await resolvePendingTrigger(h.deps, t.ref, { holdOver: true })).outcome).toBe('waiting');
    expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('waiting');
    expect((await rowOf(s, t.id))?.status).toBe('waiting');
    expect(notices(h, s)).toBe(0);
  });

  it('a waiting trigger with no claim is not refused when the caller is not the sweep, even past the hold', async () => {
    const s = await seed();
    const h = harness();
    const t = await held(s, { status: 'waiting', holdUntil: 'past' });
    expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('waiting');
    expect((await rowOf(s, t.id))?.status).toBe('waiting');
  });

  it('N13 (i): two claiming runs, the latest without an owner, refuse a waiting trigger as unlinked at once, with one notice', async () => {
    const s = await seed();
    const h = harness();
    const t = await held(s, { status: 'waiting' });
    await claim(s, await claimerRun(s), t.e.commentId);
    await claim(s, await claimerRun(s, null), t.e.commentId);
    expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('refused_unlinked');
    expect(await rowOf(s, t.id)).toMatchObject({ status: 'refused', reason: 'ignored_owner_unlinked' });
    expect(notices(h, s)).toBe(1);
    expect(await runsOf(s)).toHaveLength(2);
  });

  it('a claiming run without an owner refuses a waiting trigger as unlinked', async () => {
    const s = await seed();
    const h = harness();
    const t = await held(s, { status: 'waiting' });
    await claim(s, await claimerRun(s, null), t.e.commentId);
    expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('refused_unlinked');
    expect(notices(h, s)).toBe(1);
  });

  it('N13 (j): one claimer without run:create refuses as not permitted with no notice, and the sweep never refuses it as unlinked', async () => {
    const s = await seed({ role: 'viewer' });
    const h = harness();
    const t = await held(s, { status: 'waiting' });
    await claim(s, await claimerRun(s), t.e.commentId);
    expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('refused_not_permitted');
    expect(await rowOf(s, t.id)).toMatchObject({ status: 'refused', reason: 'ignored_owner_not_permitted' });
    expect((await inboundById(s, t.inboundId))?.outcome).toBe('ignored_owner_not_permitted');
    expect(notices(h, s)).toBe(0);
    await withOrg(db, s.orgId, (tx) =>
      tx
        .update(pendingTriggers)
        .set({ holdUntil: sql`now() - interval '1 minute'` })
        .where(eq(pendingTriggers.id, t.id)),
    );
    await sweepOutbox(sweepDeps(okStarter, h));
    expect(await rowOf(s, t.id)).toMatchObject({ status: 'refused', reason: 'ignored_owner_not_permitted' });
    expect(notices(h, s)).toBe(0);
  });

  it('a waiting trigger the router refuses at claim time settles with the router outcome and stops waiting', async () => {
    const s = await seed();
    const h = harness();
    const t = await held(s, { status: 'waiting' });
    // Another run of the same spawner is live on the ticket, so the active-run guard refuses the command.
    await withOrg(db, s.orgId, (tx) =>
      tx.insert(runs).values({
        orgId: s.orgId,
        projectId: s.projectId,
        command: 'code-review',
        skillName: 'code-review',
        ticketRef: '7',
        ticketKind: 'issue',
        checkoutRef: 'main',
        triggerSource: 'webhook',
        status: 'running',
        ownerUserId: s.ownerId,
      }),
    );
    await claim(s, await claimerRun(s), t.e.commentId);
    expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('refused_router');
    expect(await rowOf(s, t.id)).toMatchObject({ status: 'refused', reason: 'ignored_owner_not_permitted' });
    expect((await inboundById(s, t.inboundId))?.outcome).toBe('ignored_active_run');
    expect(notices(h, s)).toBe(0);
    expect(h.startRun).not.toHaveBeenCalled();
    // Settled: neither a redelivery nor the sweep takes it up again.
    expect((await resolvePendingTrigger(h.deps, t.ref, { holdOver: true })).outcome).toBe('unchanged');
    expect((await runsOf(s)).filter((r) => r.triggerCommentId === t.e.commentId)).toHaveLength(0);
  });

  it('a waiting trigger claimed in an org suspended during the hold is refused, not started', async () => {
    const s = await seed();
    const h = harness();
    const t = await held(s, { status: 'waiting' });
    await claim(s, await claimerRun(s), t.e.commentId);
    await setOrgStatus(s.orgId, 'suspended');
    try {
      expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('refused_not_permitted');
    } finally {
      await setOrgStatus(s.orgId, 'active');
    }
    expect(await rowOf(s, t.id)).toMatchObject({ status: 'refused', reason: 'ignored_owner_not_permitted' });
    expect((await inboundById(s, t.inboundId))?.outcome).toBe('ignored_org_suspended');
    expect(await runsOf(s)).toHaveLength(1);
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.getTicket).not.toHaveBeenCalled();
  });

  it('a late claim on a refused-unlinked trigger in a suspended org is unchanged and fetches no ticket', async () => {
    const s = await seed();
    const h = harness();
    const t = await held(s, { status: 'refused', reason: 'ignored_owner_unlinked' });
    await claim(s, await claimerRun(s), t.e.commentId);
    await setOrgStatus(s.orgId, 'suspended');
    try {
      expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('unchanged');
    } finally {
      await setOrgStatus(s.orgId, 'active');
    }
    expect(await rowOf(s, t.id)).toMatchObject({ status: 'refused', reason: 'ignored_owner_unlinked' });
    expect(await runsOf(s)).toHaveLength(1);
    expect(h.getTicket).not.toHaveBeenCalled();
  });

  it('a claimed waiting trigger whose ticket cannot be read is refused only after the hold and the grace', async () => {
    const s = await seed();
    const h = harness({}, async () => {
      throw new Error('gone');
    });
    const t = await held(s, { status: 'waiting', holdUntil: 'past' });
    await claim(s, await claimerRun(s), t.e.commentId);
    expect((await resolvePendingTrigger(h.deps, t.ref, { holdOver: true })).outcome).toBe('unchanged');
    expect((await rowOf(s, t.id))?.status).toBe('waiting');
    await withOrg(db, s.orgId, (tx) =>
      tx
        .update(pendingTriggers)
        .set({ holdUntil: sql`now() - interval '30 minutes'` })
        .where(eq(pendingTriggers.id, t.id)),
    );
    expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('unchanged');
    expect((await resolvePendingTrigger(h.deps, t.ref, { holdOver: true })).outcome).toBe('refused_not_permitted');
    expect(await rowOf(s, t.id)).toMatchObject({ status: 'refused', reason: 'ignored_owner_not_permitted' });
    expect((await inboundById(s, t.inboundId))?.outcome).toBe('ignored_owner_not_permitted');
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it('N13 (c): a refused-unlinked trigger resolved with no claim is unchanged, with no second notice', async () => {
    const s = await seed();
    const h = harness();
    const t = await held(s, { status: 'refused', reason: 'ignored_owner_unlinked' });
    expect((await resolvePendingTrigger(h.deps, t.ref, { holdOver: true })).outcome).toBe('unchanged');
    expect(await rowOf(s, t.id)).toMatchObject({ status: 'refused', reason: 'ignored_owner_unlinked' });
    expect(notices(h, s)).toBe(0);
  });

  it('N13 (k): a late single claim by an owner without run:create leaves a refused-unlinked trigger unchanged', async () => {
    const s = await seed({ role: 'viewer' });
    const h = harness();
    const t = await held(s, { status: 'refused', reason: 'ignored_owner_unlinked' });
    await claim(s, await claimerRun(s), t.e.commentId);
    expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('unchanged');
    expect(await rowOf(s, t.id)).toMatchObject({ status: 'refused', reason: 'ignored_owner_unlinked' });
    expect(await runsOf(s)).toHaveLength(1);
    expect(notices(h, s)).toBe(0);
  });

  it('BR-20: a late single permitted claim starts the run on a refused-unlinked trigger, one notice in total', async () => {
    const s = await seed();
    const h = harness();
    const t = await held(s, { status: 'waiting', holdUntil: 'past' });
    await resolvePendingTrigger(h.deps, t.ref, { holdOver: true });
    expect(notices(h, s)).toBe(1);
    const claimer = await claimerRun(s);
    await claim(s, claimer, t.e.commentId);
    expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('started');
    expect(await rowOf(s, t.id)).toMatchObject({ status: 'started' });
    const [run] = (await runsOf(s)).filter((x) => x.triggerCommentId === t.e.commentId);
    expect(run).toMatchObject({ ownerUserId: s.ownerId, originRunId: claimer });
    expect((await inboundById(s, t.inboundId))?.outcome).toBe('run_created');
    expect(notices(h, s)).toBe(1);
  });

  it('N13 (e) and (g): started, adopted and refused-not-permitted triggers are never resolved again', async () => {
    const s = await seed();
    const h = harness();
    const claimer = await claimerRun(s);
    const done = await claimerRun(s);
    const rows = [
      await held(s, { status: 'started', runId: done }),
      await held(s, { status: 'adopted', runId: done }),
      await held(s, { status: 'refused', reason: 'ignored_owner_not_permitted' }),
    ];
    for (const t of rows) {
      await claim(s, claimer, t.e.commentId);
      expect((await resolvePendingTrigger(h.deps, t.ref, { holdOver: true })).outcome).toBe('unchanged');
    }
    expect(await runsOf(s)).toHaveLength(2);
    expect(notices(h, s)).toBe(0);
  });

  it('resolving twice starts one run', async () => {
    const s = await seed();
    const h = harness();
    const t = await held(s, { status: 'waiting' });
    await claim(s, await claimerRun(s), t.e.commentId);
    expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('started');
    expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('unchanged');
    expect((await runsOf(s)).filter((x) => x.triggerCommentId === t.e.commentId)).toHaveLength(1);
    expect(h.startRun).toHaveBeenCalledTimes(1);
  });

  it('a ticket fetch that fails once leaves the trigger waiting; the next sweep starts the run', async () => {
    const s = await seed();
    let calls = 0;
    const h = harness({}, async (ref) => {
      calls += 1;
      if (calls === 1) throw new Error('board down');
      return ticket(Number(ref));
    });
    const t = await held(s, { status: 'waiting' });
    await claim(s, await claimerRun(s), t.e.commentId);
    expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('unchanged');
    expect((await rowOf(s, t.id))?.status).toBe('waiting');
    expect(await runsOf(s)).toHaveLength(1);
    await sweepOutbox(sweepDeps(okStarter, h));
    expect((await rowOf(s, t.id))?.status).toBe('started');
  });

  it('a claim-resolve and a sweep on the same trigger at once give one outcome', async () => {
    const s = await seed();
    const h = harness();
    for (let round = 0; round < 3; round += 1) {
      const t = await held(s, { status: 'waiting', ticketRef: String(10 + round) });
      await claim(s, await claimerRun(s), t.e.commentId);
      await Promise.all([resolvePendingTrigger(h.deps, t.ref), settleWaitingPendingTriggers(h.deps)]);
      expect((await rowOf(s, t.id))?.status).toBe('started');
      expect((await runsOf(s)).filter((x) => x.triggerCommentId === t.e.commentId)).toHaveLength(1);
    }
  });

  it('a trigger with no inbound event starts a run with a null inbound_event_id', async () => {
    const s = await seed();
    const h = harness();
    const t = await held(s, { status: 'waiting', noInbound: true });
    await claim(s, await claimerRun(s), t.e.commentId);
    expect((await resolvePendingTrigger(h.deps, t.ref)).outcome).toBe('started');
    const [run] = (await runsOf(s)).filter((x) => x.triggerCommentId === t.e.commentId);
    expect(run?.inboundEventId).toBeNull();
  });

  it('a trigger of another project is not resolved through this project id', async () => {
    const a = await seed();
    const b = await seed();
    const h = harness();
    const t = await held(a, { status: 'waiting' });
    await claim(a, await claimerRun(a), t.e.commentId);
    const r = await resolvePendingTrigger(h.deps, { ...t.ref, projectId: b.projectId });
    expect(r.outcome).toBe('unchanged');
    expect((await rowOf(a, t.id))?.status).toBe('waiting');
  });

  describe('intake: hold, refusal rows and redelivery', () => {
    const BOT_AT = '2026-11-12T00:00:00Z';
    const triggersFor = (s: Seed, commentId: string) =>
      withOrg(db, s.orgId, (tx) =>
        tx
          .select()
          .from(pendingTriggers)
          .where(and(eq(pendingTriggers.projectId, s.projectId), eq(pendingTriggers.commentId, commentId))),
      );
    const eventsFor = async (s: Seed, commentId: string) =>
      (
        await withOrg(db, s.orgId, (tx) =>
          tx.select().from(inboundEvents).where(eq(inboundEvents.commentId, commentId)),
        )
      )
        .map((r) => r.outcome)
        .sort();
    const redeliver = (e: TicketEvent) => ({ ...e, deliveryId: `d-${randomUUID()}` });

    it('BR-19: a bot command no run claimed is held: pending_owner, a waiting row, no notice, not in the ignored filter', async () => {
      const s = await seed();
      const h = harness();
      const e = botTriggerEvent(eventFor(s), BOT_AT);
      expect(await processTicketEvent(h.deps, e, 'webhook')).toEqual({ outcome: 'pending_owner' });
      const [row] = await triggersFor(s, e.commentId);
      expect(row).toMatchObject({
        status: 'waiting',
        reason: null,
        side: 'board',
        ticketRef: '7',
        ticketKind: 'issue',
        command: 'code-review',
        args: 'fast',
        author: 'agentdesk[bot]',
        authorExternalId: 'agentdesk[bot]',
        commentCreatedAt: BOT_AT,
        channel: 'webhook',
      });
      const [inbound] = await withOrg(db, s.orgId, (tx) =>
        tx.select().from(inboundEvents).where(eq(inboundEvents.commentId, e.commentId)),
      );
      expect(inbound).toMatchObject({ outcome: 'pending_owner' });
      expect(row?.inboundEventId).toBe(inbound?.id);
      const ignored = await withOrg(db, s.orgId, (tx) =>
        tx
          .select()
          .from(inboundEvents)
          .where(and(eq(inboundEvents.projectId, s.projectId), sql`starts_with(${inboundEvents.outcome}, 'ignored_')`)),
      );
      expect(ignored).toHaveLength(0);
      expect(notices(h, s)).toBe(0);
      expect(await runsOf(s)).toHaveLength(0);
      expect(h.startRun).not.toHaveBeenCalled();
    });

    it('BR-5 through intake: the hold running out and the sweep refuse once, with one notice, by no time', async () => {
      const s = await seed();
      const h = harness();
      const e = botTriggerEvent(eventFor(s), BOT_AT);
      await processTicketEvent(h.deps, e, 'webhook');
      await withOrg(db, s.orgId, (tx) =>
        tx
          .update(pendingTriggers)
          .set({ holdUntil: sql`now() - interval '1 minute'` })
          .where(eq(pendingTriggers.commentId, e.commentId)),
      );
      await sweepOutbox(sweepDeps(okStarter, h));
      expect((await triggersFor(s, e.commentId))[0]).toMatchObject({
        status: 'refused',
        reason: 'ignored_owner_unlinked',
      });
      expect(await eventsFor(s, e.commentId)).toEqual(['ignored_owner_unlinked']);
      expect(notices(h, s)).toBe(1);
      await sweepOutbox(sweepDeps(okStarter, h));
      expect(notices(h, s)).toBe(1);
      expect(await runsOf(s)).toHaveLength(0);
    });

    // Human decision on #646: with several claims the latest wins (this replaces the old refusal for two claimers).
    it('BR-6: two claiming runs start a bot command as the latest claimer, with no hold and no notice', async () => {
      const s = await seed();
      const h = harness();
      const e = botTriggerEvent(eventFor(s), BOT_AT);
      await claim(s, await claimerRun(s), e.commentId);
      const latest = await claimerRun(s);
      await claim(s, latest, e.commentId);
      expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('run_created');
      const started = (await runsOf(s)).filter((x) => x.triggerCommentId === e.commentId);
      expect(started).toMatchObject([{ originRunId: latest, ownerUserId: s.ownerId }]);
      expect(notices(h, s)).toBe(0);
    });

    it('BR-6: a claiming run without an owner refuses a bot command at once with one notice', async () => {
      const s = await seed();
      const h = harness();
      const e = botTriggerEvent(eventFor(s), BOT_AT);
      await claim(s, await claimerRun(s, null), e.commentId);
      expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('ignored_owner_unlinked');
      expect((await triggersFor(s, e.commentId))[0]).toMatchObject({ status: 'refused', holdUntil: null });
      expect(notices(h, s)).toBe(1);
    });

    it('BR-3: one claimer without run:create refuses a bot command as not permitted, with no notice', async () => {
      const s = await seed({ role: 'viewer' });
      const h = harness();
      const e = botTriggerEvent(eventFor(s), BOT_AT);
      await claim(s, await claimerRun(s), e.commentId);
      expect((await processTicketEvent(h.deps, e, 'webhook')).outcome).toBe('ignored_owner_not_permitted');
      expect((await triggersFor(s, e.commentId))[0]).toMatchObject({
        status: 'refused',
        reason: 'ignored_owner_not_permitted',
      });
      expect(notices(h, s)).toBe(0);
    });

    it('N13 (a) and (h): a waiting trigger redelivered with no claim keeps one row and its hold; the new event is a duplicate', async () => {
      const s = await seed();
      const h = harness();
      const e = botTriggerEvent(eventFor(s), BOT_AT);
      await processTicketEvent(h.deps, e, 'webhook');
      const [before] = await triggersFor(s, e.commentId);
      expect((await processTicketEvent(h.deps, redeliver(e), 'poll')).outcome).toBe('duplicate_comment');
      const after = await triggersFor(s, e.commentId);
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ id: before?.id, status: 'waiting' });
      expect(after[0]?.holdUntil?.getTime()).toBe(before?.holdUntil?.getTime());
      expect(await eventsFor(s, e.commentId)).toEqual(['duplicate_comment', 'pending_owner']);
      expect(await runsOf(s)).toHaveLength(0);
    });

    it('N13 (b) and (h): a waiting trigger redelivered after the claim starts one run; the original event is run_created', async () => {
      const s = await seed();
      const h = harness();
      const e = botTriggerEvent(eventFor(s), BOT_AT);
      await processTicketEvent(h.deps, e, 'webhook');
      const claimer = await claimerRun(s);
      await claim(s, claimer, e.commentId);
      expect((await processTicketEvent(h.deps, redeliver(e), 'poll')).outcome).toBe('duplicate_comment');
      const [row] = await triggersFor(s, e.commentId);
      const started = (await runsOf(s)).filter((r) => r.triggerCommentId === e.commentId);
      expect(started).toHaveLength(1);
      expect(started[0]).toMatchObject({ ownerUserId: s.ownerId, originRunId: claimer });
      expect(row).toMatchObject({ status: 'started', runId: started[0]?.id });
      expect(await eventsFor(s, e.commentId)).toEqual(['duplicate_comment', 'run_created']);
      expect(started[0]?.inboundEventId).toBe(row?.inboundEventId);
      expect(h.startRun).toHaveBeenCalledExactlyOnceWith(s.orgId, started[0]?.id);
    });

    it('N13 (d) and (h): a refused trigger redelivered after one permitted claim starts the run, with no second notice', async () => {
      const s = await seed();
      const h = harness();
      const t = await held(s, { status: 'refused', reason: 'ignored_owner_unlinked' });
      const claimer = await claimerRun(s);
      await claim(s, claimer, t.e.commentId);
      expect((await processTicketEvent(h.deps, redeliver(t.e), 'poll')).outcome).toBe('duplicate_comment');
      expect((await triggersFor(s, t.e.commentId))[0]).toMatchObject({ status: 'started' });
      const started = (await runsOf(s)).filter((r) => r.triggerCommentId === t.e.commentId);
      expect(started).toHaveLength(1);
      expect(started[0]).toMatchObject({ originRunId: claimer, inboundEventId: t.inboundId });
      expect((await inboundById(s, t.inboundId))?.outcome).toBe('run_created');
      expect(await eventsFor(s, t.e.commentId)).toEqual(['duplicate_comment', 'run_created']);
      expect(notices(h, s)).toBe(0);
    });

    it('N13 (h): a refused trigger redelivered with no claim leaves exactly one ignored row for the comment', async () => {
      const s = await seed();
      const h = harness();
      const e = botTriggerEvent(eventFor(s), BOT_AT);
      await claim(s, await claimerRun(s), e.commentId);
      await claim(s, await claimerRun(s, null), e.commentId);
      await processTicketEvent(h.deps, e, 'webhook');
      expect((await processTicketEvent(h.deps, redeliver(e), 'poll')).outcome).toBe('duplicate_comment');
      expect(await eventsFor(s, e.commentId)).toEqual(['duplicate_comment', 'ignored_owner_unlinked']);
      expect(notices(h, s)).toBe(1);
    });

    it('BR-10: a webhook, a poll, a claim-resolve and a sweep on one comment start one run', async () => {
      const s = await seed();
      const h = harness();
      for (let round = 0; round < 3; round += 1) {
        const e = botTriggerEvent(eventFor(s, { ticketRef: String(20 + round) }), BOT_AT);
        await processTicketEvent(h.deps, e, 'webhook');
        const [row] = await triggersFor(s, e.commentId);
        await claim(s, await claimerRun(s), e.commentId);
        await Promise.all([
          processTicketEvent(h.deps, redeliver(e), 'webhook'),
          processTicketEvent(h.deps, redeliver(e), 'poll'),
          resolvePendingTrigger(h.deps, { orgId: s.orgId, projectId: s.projectId, pendingTriggerId: row!.id }),
          settleWaitingPendingTriggers(h.deps),
        ]);
        expect((await runsOf(s)).filter((r) => r.triggerCommentId === e.commentId)).toHaveLength(1);
        expect((await triggersFor(s, e.commentId))[0]?.status).toBe('started');
      }
    });

    it('N18: a held event with no authorId and no ticketKind stores nulls, and a non-ISO createdAt is stored as-is', async () => {
      const s = await seed();
      const h = harness();
      const e = botTriggerEvent(eventFor(s), 'last tuesday, around noon');
      const bare: TicketEvent = { ...e };
      delete bare.authorId;
      delete bare.ticketKind;
      expect((await processTicketEvent(h.deps, bare, 'webhook')).outcome).toBe('pending_owner');
      expect((await triggersFor(s, e.commentId))[0]).toMatchObject({
        status: 'waiting',
        authorExternalId: null,
        ticketKind: null,
        commentCreatedAt: 'last tuesday, around noon',
      });
    });

    it('a bot comment with no enabled spawner gets no row, as before', async () => {
      const s = await seed();
      const h = harness();
      const noRule = { ...botTriggerEvent(eventFor(s), BOT_AT), body: '/no-such-command' };
      expect((await processTicketEvent(h.deps, noRule, 'webhook')).outcome).toBe('ignored_owner_unlinked');
      expect(await triggersFor(s, noRule.commentId)).toHaveLength(0);
      await withOrg(db, s.orgId, (tx) =>
        tx.update(rules).set({ enabled: false }).where(eq(rules.projectId, s.projectId)),
      );
      const off = botTriggerEvent(eventFor(s), BOT_AT);
      expect((await processTicketEvent(h.deps, off, 'webhook')).outcome).toBe('ignored_owner_unlinked');
      expect(await triggersFor(s, off.commentId)).toHaveLength(0);
    });

    it('a human comment from an unmapped author gets no row', async () => {
      const s = await seed();
      const h = harness();
      const human = eventFor(s, { author: 'stranger', authorId: `stranger-${randomUUID()}` });
      expect((await processTicketEvent(h.deps, human, 'webhook')).outcome).toBe('ignored_owner_unlinked');
      expect(await triggersFor(s, human.commentId)).toHaveLength(0);
    });

    it('logs the claim count and whether the command is held', async () => {
      const s = await seed();
      const info = vi.fn();
      const h = harness({ log: { warn: () => undefined, info } });
      await processTicketEvent(h.deps, botTriggerEvent(eventFor(s), BOT_AT), 'webhook');
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ claims: 0, pending: true }),
        'intake run owner decided',
      );
    });
  });

  describe('adopt', () => {
    const presser = (s: Seed) => ({ orgId: s.orgId, projectId: s.projectId, userId: s.ownerId, login: s.author });

    it('BR-11: a refused-unlinked trigger starts a run owned by the presser with the stored command and args', async () => {
      const s = await seed();
      const h = harness();
      const t = await held(s, { status: 'refused', reason: 'ignored_owner_unlinked' });
      const r = await adoptPendingTrigger(h.deps, { ...presser(s), pendingTriggerId: t.id });
      expect(r.kind).toBe('started');
      const [run] = (await runsOf(s)).filter((x) => x.triggerCommentId === t.e.commentId);
      expect(run).toMatchObject({
        ownerUserId: s.ownerId,
        originRunId: null,
        triggerSource: 'manual',
        command: 'code-review',
        args: 'fast',
        triggeredBy: s.author,
        inboundEventId: t.inboundId,
      });
      expect(await rowOf(s, t.id)).toMatchObject({ status: 'adopted', runId: run?.id, adoptedByUserId: s.ownerId });
      expect((await inboundById(s, t.inboundId))?.outcome).toBe('run_created');
      expect(r).toEqual({ kind: 'started', runId: run?.id });
      expect(h.startRun).toHaveBeenCalledWith(s.orgId, run?.id);
    });

    it('BR-14: started and adopted triggers answer conflict, with no second run', async () => {
      const s = await seed();
      const h = harness();
      const done = await claimerRun(s);
      for (const status of ['started', 'adopted'] as const) {
        const t = await held(s, { status, runId: done });
        expect((await adoptPendingTrigger(h.deps, { ...presser(s), pendingTriggerId: t.id })).kind).toBe('conflict');
      }
      expect(await runsOf(s)).toHaveLength(1);
    });

    it('BR-19 and BR-24: waiting and refused-not-permitted triggers answer conflict', async () => {
      const s = await seed();
      const h = harness();
      const rows = [
        await held(s, { status: 'waiting' }),
        await held(s, { status: 'refused', reason: 'ignored_owner_not_permitted' }),
      ];
      for (const t of rows) {
        expect((await adoptPendingTrigger(h.deps, { ...presser(s), pendingTriggerId: t.id })).kind).toBe('conflict');
        expect((await rowOf(s, t.id))?.status).not.toBe('adopted');
      }
      expect(await runsOf(s)).toHaveLength(0);
    });

    it('an unknown id, another project and another org answer not_found', async () => {
      const a = await seed();
      const b = await seed();
      const h = harness();
      const t = await held(a, { status: 'refused', reason: 'ignored_owner_unlinked' });
      expect(await adoptPendingTrigger(h.deps, { ...presser(a), pendingTriggerId: randomUUID() })).toEqual({
        kind: 'not_found',
      });
      expect(await adoptPendingTrigger(h.deps, { ...presser(b), pendingTriggerId: t.id })).toEqual({
        kind: 'not_found',
      });
      expect(
        await adoptPendingTrigger(h.deps, { ...presser(a), projectId: b.projectId, pendingTriggerId: t.id }),
      ).toEqual({ kind: 'not_found' });
      expect(await runsOf(a)).toHaveLength(0);
      expect((await rowOf(a, t.id))?.status).toBe('refused');
    });

    it('BR-16: a deleted or disabled spawner, max runs and an active run of the same spawner answer conflict and leave the trigger adoptable', async () => {
      const s = await seed({ maxRunsPerTicket: 1 });
      const h = harness();
      const t = await held(s, { status: 'refused', reason: 'ignored_owner_unlinked' });
      const adopt = () => adoptPendingTrigger(h.deps, { ...presser(s), pendingTriggerId: t.id });
      const setRule = (enabled: boolean) =>
        withOrg(db, s.orgId, (tx) => tx.update(rules).set({ enabled }).where(eq(rules.projectId, s.projectId)));
      await setRule(false);
      expect(await adopt()).toMatchObject({ kind: 'conflict' });
      await setRule(true);
      // max runs: one run already on the ticket
      const other = await claimerRun(s);
      await withOrg(db, s.orgId, (tx) => tx.update(runs).set({ status: 'succeeded' }).where(eq(runs.id, other)));
      expect(await adopt()).toMatchObject({ kind: 'conflict' });
      await withOrg(db, s.orgId, (tx) => tx.delete(runs).where(eq(runs.id, other)));
      // an active run of the same spawner
      const s2 = await seed();
      const t2 = await held(s2, { status: 'refused', reason: 'ignored_owner_unlinked' });
      await withOrg(db, s2.orgId, async (tx) => {
        const [rule] = await tx.select({ id: rules.id }).from(rules).where(eq(rules.projectId, s2.projectId));
        await tx.insert(runs).values({
          orgId: s2.orgId,
          projectId: s2.projectId,
          ruleId: rule!.id,
          command: 'code-review',
          ticketRef: '7',
          ticketKind: 'issue',
          checkoutRef: 'main',
          triggerSource: 'webhook',
          status: 'running',
          skillName: 'code-review',
        });
      });
      expect(await adoptPendingTrigger(h.deps, { ...presser(s2), pendingTriggerId: t2.id })).toMatchObject({
        kind: 'conflict',
      });
      for (const [x, id] of [
        [s, t.id],
        [s2, t2.id],
      ] as const) {
        expect(await rowOf(x, id)).toMatchObject({ status: 'refused', reason: 'ignored_owner_unlinked' });
      }
      // the spawner is deleted
      await withOrg(db, s.orgId, (tx) => tx.delete(rules).where(eq(rules.projectId, s.projectId)));
      expect(await adopt()).toMatchObject({ kind: 'conflict' });
      expect((await rowOf(s, t.id))?.status).toBe('refused');
    });

    it('BR-16: a connection that needs a reconnect answers conflict with the reason', async () => {
      const s = await seed({ connectionStatus: 'revoked' });
      const h = harness();
      const t = await held(s, { status: 'refused', reason: 'ignored_owner_unlinked' });
      const r = await adoptPendingTrigger(h.deps, { ...presser(s), pendingTriggerId: t.id });
      expect(r).toMatchObject({ kind: 'conflict' });
      expect(r.kind === 'conflict' ? r.detail : '').toContain('needs_reconnect');
      expect((await rowOf(s, t.id))?.status).toBe('refused');
    });

    it('two concurrent adopts give one run and one conflict', async () => {
      const s = await seed();
      const h = harness();
      const t = await held(s, { status: 'refused', reason: 'ignored_owner_unlinked' });
      const both = await Promise.all([
        adoptPendingTrigger(h.deps, { ...presser(s), pendingTriggerId: t.id }),
        adoptPendingTrigger(h.deps, { ...presser(s), pendingTriggerId: t.id }),
      ]);
      expect(both.map((r) => r.kind).sort()).toEqual(['conflict', 'started']);
      expect((await runsOf(s)).filter((x) => x.triggerCommentId === t.e.commentId)).toHaveLength(1);
    });

    it('N9: a bot hop has an origin run and an adopted run has none, with a manual source and an adopted row', async () => {
      const s = await seed();
      const h = harness();
      const hop = await held(s, { status: 'waiting' });
      const claimer = await claimerRun(s);
      await claim(s, claimer, hop.e.commentId);
      await resolvePendingTrigger(h.deps, hop.ref);
      const adopted = await held(s, { status: 'refused', reason: 'ignored_owner_unlinked', ticketRef: '8' });
      await adoptPendingTrigger(h.deps, { ...presser(s), pendingTriggerId: adopted.id });
      const all = await runsOf(s);
      expect(all.find((x) => x.triggerCommentId === hop.e.commentId)).toMatchObject({ originRunId: claimer });
      const adoptedRun = all.find((x) => x.triggerCommentId === adopted.e.commentId);
      expect(adoptedRun).toMatchObject({ originRunId: null, triggerSource: 'manual' });
      expect(await rowOf(s, adopted.id)).toMatchObject({ status: 'adopted', runId: adoptedRun?.id });
    });
  });
});
