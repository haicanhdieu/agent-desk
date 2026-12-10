import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MemorySecretStore,
  createPluginHost,
  createProviderRegistry,
  stubProviderPackage,
  type PluginHost,
} from '@agentdesk/core';
import { createDb, webhookTargets, withOrg, connections, projects, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import { and, eq } from 'drizzle-orm';
import {
  listConnectionsNeedingCheck,
  listUncheckedWebhookPaths,
  registerWebhookPathActivity,
} from '../src/activities/webhook-check.activity';

const NOW = new Date('2026-01-01T00:00:00Z');
const SECRET = 'whsec-never-in-results';
const PROVIDER_TEXT = 'provider said: token ghp_leaky is bad';

// The plugin types come through core's test stub: the worker does not depend on the plugin SDK.
type Runtime = NonNullable<Parameters<typeof stubProviderPackage>[0]['runtime']>;
type ConnectPart = NonNullable<Runtime['connect']>;
type Register = NonNullable<ConnectPart['registerWebhookTarget']>;

let pgx: TestPg;
let db: Db;
let register: Register = async () => ({ status: 'registered', scope: 'target' });

/** A provider whose connection is an app-installed redirect method: its hook is the app's, not per target. */
function appLevelPackage(): ReturnType<typeof stubProviderPackage> {
  const pkg = stubProviderPackage({
    id: 'beta',
    runtime: { webhook: { deploymentReady: () => true } } as Runtime,
  });
  return {
    ...pkg,
    manifest: {
      ...pkg.manifest,
      connect: [{ id: 'app', label: 'App', description: 'Install the app', kind: 'redirect', actsAsPerson: false }],
    },
  };
}

function hostFor(): PluginHost {
  const connect: ConnectPart = {
    startConnect: async () => ({ url: 'x' }),
    completeConnect: async () => {
      throw new Error('unused');
    },
    checkConnection: async () => 'ok',
    registerWebhookTarget: (ctx, input) => register(ctx, input),
  };
  const runtime: Runtime = { connect };
  const registry = createProviderRegistry({
    enabled: ['alpha-code', 'beta-code'],
    packages: [stubProviderPackage({ id: 'alpha', runtime }), appLevelPackage()],
    deps: () => ({
      config: {},
      fetch: globalThis.fetch,
      now: () => NOW,
      publicOrigin: 'http://localhost',
      log: { warn: () => undefined },
    }),
    log: { warn: () => undefined },
  });
  return createPluginHost({
    db,
    secrets: new MemorySecretStore(),
    registry,
    clock: { now: () => NOW },
    log: { warn: () => undefined },
  });
}

const host = (): PluginHost => (cached ??= hostFor());
const lister = () => ({ db, registry: host().registry });
let cached: PluginHost | undefined;
const logs: { fields: object; msg: string }[] = [];
const deps = () => ({
  db,
  host: host(),
  publicOrigin: 'https://desk.example.test',
  clock: { now: () => NOW },
  log: { info: (fields: object, msg: string) => void logs.push({ fields, msg }) },
});

async function asOwner<T>(orgId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: pgx.ownerUrl });
  await c.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('app.org_id', $1, true)`, [orgId]);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } finally {
    await c.end();
  }
}

async function seedConnection(
  orgId: string,
  o: { provider?: string; method?: string; webhookReason?: string } = {},
): Promise<string> {
  // Owned by a project with no sides of its own (a null side is skipped by the webhook check).
  const [row] = await withOrg(db, orgId, async (tx) => {
    const [owning] = await tx
      .insert(projects)
      .values({ orgId, name: `owner-${randomUUID()}`, repoPath: '' })
      .returning({ id: projects.id });
    return tx
      .insert(connections)
      .values({
        orgId,
        ownerProjectId: owning?.id,
        provider: o.provider ?? 'alpha',
        externalId: `ext-${randomUUID()}`,
        accountName: 'acme',
        capabilities: { code: true, board: true },
        config: { method: o.method ?? 'token' },
        ...(o.webhookReason ? { webhookReason: o.webhookReason } : {}),
      })
      .returning({ id: connections.id });
  });
  if (!row) throw new Error('seed failed');
  await host().saveCredential(orgId, row.id, { token: 't' }, SECRET);
  return row.id;
}

async function seedProject(
  orgId: string,
  p: {
    repo: string;
    board: string | null;
    code: string | null;
    boardPath: string;
    boardMode: string;
    codeMode: string;
  },
): Promise<void> {
  await asOwner(orgId, (c) =>
    c.query(
      `insert into projects (org_id, name, repo_path, board_path, code_connection_id, board_connection_id,
                             trigger_mode, code_trigger_mode)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [orgId, `p-${randomUUID()}`, p.repo, p.boardPath, p.code, p.board, p.boardMode, p.codeMode],
    ),
  );
}

const rowsOf = (orgId: string, connectionId: string) =>
  withOrg(db, orgId, (tx) =>
    tx
      .select()
      .from(webhookTargets)
      .where(and(eq(webhookTargets.orgId, orgId), eq(webhookTargets.connectionId, connectionId))),
  );

beforeAll(async () => {
  pgx = await startPg();
  db = createDb(pgx.appUrl);
}, 180_000);

afterAll(async () => {
  await db?.close();
  await pgx?.stop();
});

describe('webhook check activities', () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  let codeConn = '';
  let boardConn = '';
  let bothConn = '';

  beforeAll(async () => {
    codeConn = await seedConnection(orgA);
    boardConn = await seedConnection(orgA);
    bothConn = await seedConnection(orgA);
    // P1: code Webhook, board Polling. P2: code Polling, board Webhook. P3: one connection for both sides, Webhook.
    await seedProject(orgA, {
      repo: 'dev/a',
      code: codeConn,
      board: boardConn,
      boardPath: 'board-a',
      codeMode: 'webhook',
      boardMode: 'polling',
    });
    await seedProject(orgA, {
      repo: 'dev/b',
      code: codeConn,
      board: boardConn,
      boardPath: 'board-b',
      codeMode: 'polling',
      boardMode: 'webhook',
    });
    await seedProject(orgA, {
      repo: 'dev/c',
      code: bothConn,
      board: bothConn,
      boardPath: '',
      codeMode: 'webhook',
      boardMode: 'webhook',
    });
  });

  it('lists only Webhook-side paths without a row', async () => {
    expect(await listUncheckedWebhookPaths(lister(), { orgId: orgA, connectionId: codeConn })).toEqual(['dev/a']);
    expect(await listUncheckedWebhookPaths(lister(), { orgId: orgA, connectionId: boardConn })).toEqual(['board-b']);
    // An empty board path falls back to the repository path, and one path is listed once.
    expect(await listUncheckedWebhookPaths(lister(), { orgId: orgA, connectionId: bothConn })).toEqual(['dev/c']);
    expect((await listConnectionsNeedingCheck(lister(), { orgId: orgA })).sort()).toEqual(
      [codeConn, boardConn, bothConn].sort(),
    );

    await asOwner(orgA, (c) =>
      c.query(
        `insert into webhook_targets (org_id, connection_id, path, status) values ($1, $2, 'dev/a', 'registered')`,
        [orgA, codeConn],
      ),
    );
    expect(await listUncheckedWebhookPaths(lister(), { orgId: orgA, connectionId: codeConn })).toEqual([]);
    expect((await listConnectionsNeedingCheck(lister(), { orgId: orgA })).sort()).toEqual([boardConn, bothConn].sort());
  });

  it('an account-scope row counts for every path of the connection', async () => {
    await asOwner(orgA, (c) =>
      c.query(`insert into webhook_targets (org_id, connection_id, path, status) values ($1, $2, '', 'registered')`, [
        orgA,
        boardConn,
      ]),
    );
    expect(await listUncheckedWebhookPaths(lister(), { orgId: orgA, connectionId: boardConn })).toEqual([]);
  });

  it("reads nothing of another org's connection", async () => {
    expect(await listUncheckedWebhookPaths(lister(), { orgId: orgB, connectionId: bothConn })).toEqual([]);
    expect(await listConnectionsNeedingCheck(lister(), { orgId: orgB })).toEqual([]);
  });

  it('row is written in its own org', async () => {
    const org = randomUUID();
    const other = randomUUID();
    const conn = await seedConnection(org);
    const otherConn = await seedConnection(other);
    register = async () => ({ status: 'registered', scope: 'target' });
    const out = await registerWebhookPathActivity(deps(), { orgId: org, connectionId: conn, path: 'acme/api' });
    expect(out).toEqual({ status: 'registered', reason: null });
    expect(await rowsOf(org, conn)).toMatchObject([{ path: 'acme/api', status: 'registered' }]);
    expect(await rowsOf(other, otherConn)).toEqual([]);
  });

  it('connection-scope skip stores webhook_reason', async () => {
    const org = randomUUID();
    const conn = await seedConnection(org);
    register = async () => ({ status: 'skipped', reason: 'no_permission', scope: 'connection' });
    const out = await registerWebhookPathActivity(deps(), { orgId: org, connectionId: conn, path: 'board-1' });
    expect(out).toEqual({ status: 'skipped', reason: 'no_permission' });
    const [c] = await withOrg(db, org, (tx) =>
      tx.select({ reason: connections.webhookReason }).from(connections).where(eq(connections.id, conn)),
    );
    expect(c?.reason).toBe('no_permission');
    expect(await rowsOf(org, conn)).toEqual([]);
  });

  it('activity results carry no secret', async () => {
    const org = randomUUID();
    const conn = await seedConnection(org);
    register = async () => {
      throw new Error(PROVIDER_TEXT);
    };
    const out = await registerWebhookPathActivity(deps(), { orgId: org, connectionId: conn, path: 'acme/api' });
    const text = JSON.stringify({ out, rows: await rowsOf(org, conn), logs });
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('ghp_leaky');
    expect(out).toEqual({ status: 'failed', reason: 'unavailable' });
  });

  it('an app-level Webhook side is not listed and gets no row or plugin call', async () => {
    const org = randomUUID();
    const app = await seedConnection(org, { provider: 'beta', method: 'app' });
    await seedProject(org, {
      repo: 'dev/app',
      code: app,
      board: app,
      boardPath: '',
      codeMode: 'webhook',
      boardMode: 'webhook',
    });
    let calls = 0;
    register = async () => {
      calls += 1;
      return { status: 'registered', scope: 'target' };
    };
    expect(await listUncheckedWebhookPaths(lister(), { orgId: org, connectionId: app })).toEqual([]);
    expect(await listConnectionsNeedingCheck(lister(), { orgId: org })).toEqual([]);
    const out = await registerWebhookPathActivity(deps(), { orgId: org, connectionId: app, path: 'dev/app' });
    expect(out).toEqual({ status: 'skipped', reason: null });
    expect(calls).toBe(0);
    expect(await rowsOf(org, app)).toEqual([]);
  });

  it('a connection with a connection-scope reason is not re-checked', async () => {
    const org = randomUUID();
    const conn = await seedConnection(org, { webhookReason: 'no_permission' });
    await seedProject(org, {
      repo: 'dev/x',
      code: conn,
      board: await seedConnection(org),
      boardPath: '',
      codeMode: 'webhook',
      boardMode: 'polling',
    });
    expect(await listUncheckedWebhookPaths(lister(), { orgId: org, connectionId: conn })).toEqual([]);
    expect(await listConnectionsNeedingCheck(lister(), { orgId: org })).toEqual([]);
  });

  it('a path whose row failed with rate_limited is listed again', async () => {
    const org = randomUUID();
    const conn = await seedConnection(org);
    await seedProject(org, {
      repo: 'dev/r',
      code: conn,
      board: await seedConnection(org),
      boardPath: '',
      codeMode: 'webhook',
      boardMode: 'polling',
    });
    await asOwner(org, (c) =>
      c.query(
        `insert into webhook_targets (org_id, connection_id, path, status, reason)
         values ($1, $2, 'dev/r', 'failed', 'rate_limited')`,
        [org, conn],
      ),
    );
    expect(await listUncheckedWebhookPaths(lister(), { orgId: org, connectionId: conn })).toEqual(['dev/r']);
    await asOwner(org, (c) =>
      c.query(`update webhook_targets set reason = 'not_found' where connection_id = $1`, [conn]),
    );
    expect(await listUncheckedWebhookPaths(lister(), { orgId: org, connectionId: conn })).toEqual([]);
  });

  it('BR-41: a failed registration during an outage is listed again at the next boot and then registers', async () => {
    const org = randomUUID();
    const conn = await seedConnection(org);
    await seedProject(org, {
      repo: 'dev/r',
      code: conn,
      board: await seedConnection(org),
      boardPath: '',
      codeMode: 'webhook',
      boardMode: 'polling',
    });
    register = async () => {
      throw new Error('provider is down');
    };
    const failed = await registerWebhookPathActivity(deps(), { orgId: org, connectionId: conn, path: 'dev/r' });
    expect(failed).toMatchObject({ status: 'failed', reason: 'unavailable' });
    // The next boot lists the path again (one list per boot, so it cannot loop inside a run).
    expect(await listUncheckedWebhookPaths(lister(), { orgId: org, connectionId: conn })).toEqual(['dev/r']);
    register = async () => ({ status: 'registered', scope: 'target' });
    const again = await registerWebhookPathActivity(deps(), { orgId: org, connectionId: conn, path: 'dev/r' });
    expect(again).toEqual({ status: 'registered', reason: null });
    expect(await rowsOf(org, conn)).toMatchObject([{ path: 'dev/r', status: 'registered' }]);
    expect(await listUncheckedWebhookPaths(lister(), { orgId: org, connectionId: conn })).toEqual([]);
  });

  it('a project with a side not set asks only for the side that is set', async () => {
    const org = randomUUID();
    const conn = await seedConnection(org);
    await seedProject(org, {
      repo: 'dev/solo',
      code: conn,
      board: null,
      boardPath: '',
      codeMode: 'webhook',
      boardMode: 'webhook',
    });
    await seedProject(org, {
      repo: '',
      code: null,
      board: conn,
      boardPath: 'board-solo',
      codeMode: 'webhook',
      boardMode: 'webhook',
    });
    expect(await listUncheckedWebhookPaths(lister(), { orgId: org, connectionId: conn })).toEqual([
      'board-solo',
      'dev/solo',
    ]);
    expect(await listConnectionsNeedingCheck(lister(), { orgId: org })).toEqual([conn]);
  });

  it('a connection that is not in the org is a non-retryable failure', async () => {
    await expect(
      registerWebhookPathActivity(deps(), { orgId: randomUUID(), connectionId: codeConn, path: 'dev/a' }),
    ).rejects.toMatchObject({ nonRetryable: true });
  });
});
