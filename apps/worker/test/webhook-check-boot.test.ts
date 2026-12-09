import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WorkflowExecutionAlreadyStartedError, type Client } from '@temporalio/client';
import {
  MemorySecretStore,
  TASK_QUEUE,
  WORKFLOW,
  createPluginHost,
  createProviderRegistry,
  stubProviderPackage,
  webhookCheckWorkflowId,
  type PluginHost,
} from '@agentdesk/core';
import { connections, createDb, projects, webhookTargets, withOrg, type Db } from '@agentdesk/db';
import { startPg } from '@agentdesk/db/testing';
import { and, eq } from 'drizzle-orm';
import { ensureWebhookChecks } from '../src/webhook-check-boot';
import {
  dbWebhookCheckSources,
  listUncheckedWebhookPaths,
  registerWebhookPathActivity,
  type WebhookCheckInput,
  type WebhookCheckSources,
} from '../src/activities/webhook-check.activity';

// The sources are faked, so the pool is never used: a query would fail to connect.
const db = createDb('postgres://nobody@127.0.0.1:1/none');

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const WEBHOOK_A = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const WEBHOOK_B = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';

/** Per org, the connections that have a Webhook side and no row yet: the answer of the real query. */
const sources = (needing: Record<string, string[]>): WebhookCheckSources => ({
  orgIds: async () => Object.keys(needing),
  connectionsNeedingCheck: async (_db, orgId) => needing[orgId] ?? [],
});

const clientWith = (start: ReturnType<typeof vi.fn>) => ({ workflow: { start } }) as unknown as Client;

describe('ensureWebhookChecks', () => {
  it('starts a check only for connections with Webhook sides without a row', async () => {
    const start = vi.fn().mockResolvedValue({});
    await ensureWebhookChecks(
      clientWith(start),
      db,
      sources({ [ORG_A]: [WEBHOOK_A], [ORG_B]: [WEBHOOK_B], 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1': [] }),
    );
    expect(start.mock.calls).toEqual([
      [
        WORKFLOW.webhookCheck,
        {
          taskQueue: TASK_QUEUE,
          workflowId: webhookCheckWorkflowId(WEBHOOK_A),
          args: [{ orgId: ORG_A, connectionId: WEBHOOK_A }],
        },
      ],
      [
        WORKFLOW.webhookCheck,
        {
          taskQueue: TASK_QUEUE,
          workflowId: webhookCheckWorkflowId(WEBHOOK_B),
          args: [{ orgId: ORG_B, connectionId: WEBHOOK_B }],
        },
      ],
    ]);
  });

  it('starts nothing when no connection needs a check', async () => {
    const start = vi.fn();
    await ensureWebhookChecks(clientWith(start), db, sources({ [ORG_A]: [] }));
    expect(start).not.toHaveBeenCalled();
  });

  it('already-started is ignored', async () => {
    const start = vi
      .fn()
      .mockRejectedValueOnce(new WorkflowExecutionAlreadyStartedError('running', 'id', WORKFLOW.webhookCheck))
      .mockResolvedValueOnce({});
    await expect(
      ensureWebhookChecks(clientWith(start), db, sources({ [ORG_A]: [WEBHOOK_A, WEBHOOK_B] })),
    ).resolves.toBeUndefined();
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('rethrows an error other than "already started"', async () => {
    const boom = new Error('temporal unavailable');
    await expect(
      ensureWebhookChecks(clientWith(vi.fn().mockRejectedValue(boom)), db, sources({ [ORG_A]: [WEBHOOK_A] })),
    ).rejects.toBe(boom);
  });
});

describe('webhook sides of copied connections after the release (BR-40, BR-41)', () => {
  const NOW = new Date('2026-12-01T00:00:00Z');
  const PUBLIC_ORIGIN = 'https://desk.example.test';
  type Runtime = NonNullable<Parameters<typeof stubProviderPackage>[0]['runtime']>;
  type Registered = { externalId: string; url: string; secret: string; path: string };

  let pgx: Awaited<ReturnType<typeof startPg>>;
  let real: Db;
  let admin: pg.Pool;
  let host: PluginHost;
  const registered: Registered[] = [];
  /** Paths the provider refuses with a transient failure. */
  const failing = new Set<string>();

  const makeHost = (db: Db): PluginHost => {
    const log = { warn: () => undefined };
    const runtime: Runtime = {
      connect: {
        startConnect: async () => ({ url: 'x' }),
        completeConnect: async () => {
          throw new Error('unused');
        },
        checkConnection: async () => 'ok',
        registerWebhookTarget: async (ctx, { url, secret, path }) => {
          registered.push({ externalId: ctx.externalId, url, secret, path });
          if (failing.has(path)) throw new Error('provider is down');
          return { status: 'registered', scope: 'target' };
        },
      },
    };
    return createPluginHost({
      db,
      secrets: new MemorySecretStore(),
      registry: createProviderRegistry({
        enabled: ['alpha-code'],
        packages: [stubProviderPackage({ id: 'alpha', runtime })],
        deps: () => ({
          config: {},
          fetch: globalThis.fetch,
          now: () => NOW,
          publicOrigin: 'http://localhost',
          log,
        }),
        log,
      }),
      clock: { now: () => NOW },
      log,
    });
  };

  beforeAll(async () => {
    pgx = await startPg();
    real = createDb(pgx.appUrl);
    const adminUrl = new URL(pgx.adminUrl);
    adminUrl.pathname = '/agentdesk';
    admin = new pg.Pool({ connectionString: adminUrl.toString() });
    admin.on('error', () => undefined);
    host = makeHost(real);
  }, 180_000);
  afterAll(async () => {
    await admin?.end();
    await real?.close();
    await pgx?.stop();
  });

  /** A project of its own with a copy of the shared connection (its own id, App identity and webhook secret). */
  async function projectWithCopy(
    orgId: string,
    repoPath: string,
    mode = 'webhook',
  ): Promise<{ projectId: string; connectionId: string }> {
    const copy = await withOrg(real, orgId, async (tx) => {
      const [p] = await tx
        .insert(projects)
        .values({ orgId, name: repoPath, repoPath: '', triggerMode: mode, codeTriggerMode: mode })
        .returning({ id: projects.id });
      const [c] = await tx
        .insert(connections)
        .values({
          orgId,
          ownerProjectId: p!.id,
          provider: 'alpha',
          externalId: `copy-${repoPath}`,
          accountName: 'acme',
          capabilities: { code: true, board: true },
          config: { method: 'token' },
        })
        .returning({ id: connections.id });
      await tx
        .update(projects)
        .set({ codeConnectionId: c!.id, boardConnectionId: c!.id, repoPath, boardPath: repoPath })
        .where(eq(projects.id, p!.id));
      return { projectId: p!.id, connectionId: c!.id };
    });
    await host.saveCredential(orgId, copy.connectionId, { token: 't' }, `whsec-${copy.connectionId}`);
    return copy;
  }

  const newOrg = async (): Promise<string> => {
    const id = randomUUID();
    await admin.query(`insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [id]);
    return id;
  };

  /** A boot: start the checks, then run each one's registrations (what the check workflow does). */
  async function boot(): Promise<WebhookCheckInput[]> {
    const starts: WebhookCheckInput[] = [];
    const client = {
      workflow: { start: async (_t: string, o: { args: [WebhookCheckInput] }) => void starts.push(o.args[0]) },
    } as unknown as Client;
    await ensureWebhookChecks(client, real, dbWebhookCheckSources(host.registry));
    const deps = {
      db: real,
      host,
      publicOrigin: PUBLIC_ORIGIN,
      clock: { now: () => NOW },
      log: { info: () => undefined },
    };
    for (const input of starts) {
      for (const path of await listUncheckedWebhookPaths({ db: real, registry: host.registry }, input)) {
        await registerWebhookPathActivity(deps, { ...input, path });
      }
    }
    return starts;
  }

  const targetsOf = (orgId: string) =>
    withOrg(real, orgId, (tx) => tx.select().from(webhookTargets).where(eq(webhookTargets.orgId, orgId)));

  it('BR-40: each project copied Webhook side is registered once under its own connection URL with the copied webhook secret, and a second boot is a no-op', async () => {
    registered.length = 0;
    const orgId = await newOrg();
    const one = await projectWithCopy(orgId, 'acme/one');
    const two = await projectWithCopy(orgId, 'acme/two');
    const polling = await projectWithCopy(orgId, 'acme/polling', 'polling');

    const starts = await boot();
    expect(starts.map((s) => s.connectionId).sort()).toEqual([one.connectionId, two.connectionId].sort());
    expect(registered.map((r) => r.path).sort()).toEqual(['acme/one', 'acme/two']);
    for (const [path, copy] of [
      ['acme/one', one],
      ['acme/two', two],
    ] as const) {
      expect(registered.find((r) => r.path === path)).toMatchObject({
        url: `${PUBLIC_ORIGIN}/webhooks/alpha/${orgId}/${copy.connectionId}`,
        secret: `whsec-${copy.connectionId}`,
      });
    }
    expect((await targetsOf(orgId)).map((t) => [t.connectionId, t.path, t.status]).sort()).toEqual(
      [
        [one.connectionId, 'acme/one', 'registered'],
        [two.connectionId, 'acme/two', 'registered'],
      ].sort(),
    );
    // A Polling side has no hook.
    expect((await targetsOf(orgId)).some((t) => t.connectionId === polling.connectionId)).toBe(false);

    const calls = registered.length;
    expect(await boot()).toEqual([]);
    expect(registered).toHaveLength(calls);
  });

  it('BR-40: a side that is already registered is left untouched', async () => {
    registered.length = 0;
    const orgId = await newOrg();
    const done = await projectWithCopy(orgId, 'acme/done');
    const checkedAt = new Date('2026-06-01T00:00:00Z');
    await withOrg(real, orgId, (tx) =>
      tx
        .insert(webhookTargets)
        .values({
          orgId,
          connectionId: done.connectionId,
          path: 'acme/done',
          status: 'registered',
          reason: null,
          checkedAt,
        }),
    );
    expect(await boot()).toEqual([]);
    expect(registered).toEqual([]);
    const [row] = await targetsOf(orgId);
    expect(row).toMatchObject({ status: 'registered', reason: null });
    expect(row!.checkedAt.getTime()).toBe(checkedAt.getTime());
  });

  it('BR-41: a failed registration keeps the side in Webhook with the reason', async () => {
    registered.length = 0;
    failing.clear();
    const orgId = await newOrg();
    const down = await projectWithCopy(orgId, 'acme/down');
    failing.add('acme/down');
    await boot();
    const [failed] = await targetsOf(orgId);
    expect(failed).toMatchObject({
      connectionId: down.connectionId,
      path: 'acme/down',
      status: 'failed',
      reason: 'unavailable',
    });
    const [project] = await withOrg(real, orgId, (tx) =>
      tx
        .select({ mode: projects.triggerMode, codeMode: projects.codeTriggerMode })
        .from(projects)
        .where(and(eq(projects.id, down.projectId), eq(projects.orgId, orgId))),
    );
    expect(project).toEqual({ mode: 'webhook', codeMode: 'webhook' });
  });
});
