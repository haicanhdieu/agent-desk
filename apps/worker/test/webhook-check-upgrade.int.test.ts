import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from '@temporalio/client';
import {
  MemorySecretStore,
  createPluginHost,
  createProviderRegistry,
  sideNeedsWarning,
  sideRegistrationOf,
  stubProviderPackage,
  type PluginHost,
} from '@agentdesk/core';
import { createDb, webhookTargets, withOrg, type Db } from '@agentdesk/db';
import { startPgAt } from '@agentdesk/db/testing';
import { and, eq } from 'drizzle-orm';
import {
  dbWebhookCheckSources,
  listUncheckedWebhookPaths,
  registerWebhookPathActivity,
  type WebhookCheckInput,
} from '../src/activities/webhook-check.activity';
import { ensureWebhookChecks } from '../src/webhook-check-boot';

const NOW = new Date('2026-01-01T00:00:00Z');

// The plugin types come through core's test stub: the worker does not depend on the plugin SDK.
type Runtime = NonNullable<Parameters<typeof stubProviderPackage>[0]['runtime']>;
type ConnectPart = NonNullable<Runtime['connect']>;

let old: Awaited<ReturnType<typeof startPgAt>>;
let db: Db;
let host: PluginHost;
/** Every plugin call: which connection (by external id) and path. */
const hookCalls: { externalId: string; path: string }[] = [];
/** Paths whose registration the "provider" refuses, as `skipped:no_permission`. */
const refused = new Set<string>();

const orgA = randomUUID();
const orgB = randomUUID();
const ids = {
  // Org A: P1 Webhook on both sides (one connection), P2 Polling, P3 mixed (code Polling, board Webhook).
  a: { both: '', code: '', board: '' },
  b: { both: '' },
};

async function owner<T extends pg.QueryResultRow>(
  org: string | null,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const client = new pg.Client({ connectionString: old.ownerUrl });
  await client.connect();
  try {
    await client.query('begin');
    if (org) await client.query("select set_config('app.org_id', $1, true)", [org]);
    const r = await client.query<T>(sql, params);
    await client.query('commit');
    return r.rows;
  } finally {
    await client.end();
  }
}

const conn = async (org: string, externalId: string): Promise<string> =>
  (
    await owner<{ id: string }>(
      org,
      `insert into connections (org_id, provider, capabilities, external_id, account_name, config)
       values ($1, 'alpha', '{"code":true,"board":true}', $2, 'acct', '{"method":"token"}') returning id`,
      [org, externalId],
    )
  )[0]?.id ?? '';

const project = async (org: string, repo: string, codeConn: string, boardConn: string, mode: string) =>
  owner(
    org,
    `insert into projects (org_id, name, repo_path, board_path, code_connection_id, board_connection_id, trigger_mode)
     values ($1, $2, $2, $3, $4, $5, $6)`,
    [org, repo, repo === 'dev/mixed' ? 'board-mixed' : '', codeConn, boardConn, mode],
  );

function hostFor(): PluginHost {
  const connect: ConnectPart = {
    startConnect: async () => ({ url: 'x' }),
    completeConnect: async () => {
      throw new Error('unused');
    },
    checkConnection: async () => 'ok',
    registerWebhookTarget: async (ctx, { path }) => {
      hookCalls.push({ externalId: ctx.externalId, path });
      return refused.has(path)
        ? { status: 'skipped', reason: 'no_permission', scope: 'target' }
        : { status: 'registered', scope: 'target' };
    },
  };
  const runtime: Runtime = { connect };
  const registry = createProviderRegistry({
    enabled: ['alpha-code'],
    packages: [stubProviderPackage({ id: 'alpha', runtime })],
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

/** Runs what the workflow does for each started check: list the unchecked paths, register each one. */
async function runChecks(starts: WebhookCheckInput[]): Promise<void> {
  const deps = {
    db,
    host,
    publicOrigin: 'https://desk.example.test',
    clock: { now: () => NOW },
    log: { info: () => undefined },
  };
  for (const input of starts) {
    for (const path of await listUncheckedWebhookPaths({ db, registry: host.registry }, input)) {
      await registerWebhookPathActivity(deps, { ...input, path });
    }
  }
}

/** A recording client: the started checks are collected, not run. */
function recorder(): { client: Client; starts: WebhookCheckInput[] } {
  const starts: WebhookCheckInput[] = [];
  const client = {
    workflow: {
      start: async (_type: string, o: { args: [WebhookCheckInput] }) => void starts.push(o.args[0]),
    },
  } as unknown as Client;
  return { client, starts };
}

const rowsOf = (orgId: string) =>
  withOrg(db, orgId, (tx) => tx.select().from(webhookTargets).where(eq(webhookTargets.orgId, orgId)));

beforeAll(async () => {
  old = await startPgAt('0059_poll_cursor_side');
  for (const id of [orgA, orgB]) {
    await owner(null, `insert into organization (id, name, slug, created_at) values ($1, $1, $1, now())`, [id]);
  }
  ids.a.both = await conn(orgA, 'a-both');
  ids.a.code = await conn(orgA, 'a-code');
  ids.a.board = await conn(orgA, 'a-board');
  ids.b.both = await conn(orgB, 'b-both');
  await project(orgA, 'dev/webhook', ids.a.both, ids.a.both, 'webhook');
  await project(orgA, 'dev/polling', ids.a.both, ids.a.both, 'polling');
  await project(orgA, 'dev/mixed', ids.a.code, ids.a.board, 'webhook');
  await project(orgB, 'dev/other-org', ids.b.both, ids.b.both, 'webhook');
  await old.migrateRest();
  // After the upgrade each side has its own mode: make P3 mixed, the code side Polling.
  await owner(orgA, `update projects set code_trigger_mode = 'polling' where repo_path = 'dev/mixed'`);
  db = createDb(old.appUrl);
  host = hostFor();
  for (const [org, c] of [
    [orgA, ids.a.both],
    [orgA, ids.a.code],
    [orgA, ids.a.board],
    [orgB, ids.b.both],
  ] as const) {
    await host.saveCredential(org, c, { token: 't' }, `whsec-${c}`);
  }
}, 240_000);

afterAll(async () => {
  await db?.close();
  await old?.stop();
});

describe('webhook check after the upgrade', () => {
  it('hook calls only for Webhook sides paths', async () => {
    refused.add('dev/other-org');
    const { client, starts } = recorder();
    await ensureWebhookChecks(client, db, dbWebhookCheckSources(host.registry));
    // The Polling project and the mixed project's Polling code side have no hook call.
    expect(starts.map((s) => s.connectionId).sort()).toEqual([ids.a.both, ids.a.board, ids.b.both].sort());
    await runChecks(starts);
    const seen = hookCalls.map((h) => `${h.externalId}:${h.path}`).sort();
    expect(seen).toEqual(['a-board:board-mixed', 'a-both:dev/webhook', 'b-both:dev/other-org'].sort());
  });

  it("rows in each project's own org", async () => {
    expect((await rowsOf(orgA)).map((r) => `${r.connectionId}:${r.path}`).sort()).toEqual(
      [`${ids.a.both}:dev/webhook`, `${ids.a.board}:board-mixed`].sort(),
    );
    expect((await rowsOf(orgB)).map((r) => `${r.connectionId}:${r.path}`)).toEqual([`${ids.b.both}:dev/other-org`]);
  });

  it('scripted skipped:no_permission gives sideNeedsWarning true', async () => {
    const [row] = await withOrg(db, orgB, (tx) =>
      tx
        .select()
        .from(webhookTargets)
        .where(and(eq(webhookTargets.orgId, orgB), eq(webhookTargets.connectionId, ids.b.both))),
    );
    expect(row).toMatchObject({ status: 'skipped', reason: 'no_permission' });
    const registration = sideRegistrationOf({
      mode: 'webhook',
      delivery: 'per_target',
      deploymentReady: true,
      connectionReason: null,
      target: row ?? null,
    });
    expect(sideNeedsWarning(registration, 'webhook')).toBe(true);
    // A registered side needs no warning.
    const [ok] = await withOrg(db, orgA, (tx) =>
      tx.select().from(webhookTargets).where(eq(webhookTargets.connectionId, ids.a.both)),
    );
    expect(
      sideNeedsWarning(
        sideRegistrationOf({
          mode: 'webhook',
          delivery: 'per_target',
          deploymentReady: true,
          connectionReason: null,
          target: ok ?? null,
        }),
        'webhook',
      ),
    ).toBe(false);
  });

  it('a second run adds no hook', async () => {
    const before = hookCalls.length;
    const { client, starts } = recorder();
    await ensureWebhookChecks(client, db, dbWebhookCheckSources(host.registry));
    expect(starts).toEqual([]);
    await runChecks(starts);
    expect(hookCalls).toHaveLength(before);
  });
});
