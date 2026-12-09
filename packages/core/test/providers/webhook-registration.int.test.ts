import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { connections, createDb, projects, webhookTargets, withOrg, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import { PluginError, type ConnectPart, type ProviderRuntime } from '@agentdesk/plugin-sdk';
import { MemorySecretStore } from '../../src/secrets/memory-secret-store';
import { ConnectionUnavailableError } from '../../src/providers/errors';
import { createPluginHost } from '../../src/providers/host';
import { createProviderRegistry } from '../../src/providers/registry';
import { stubProviderPackage } from '../../src/providers/testing';
import { registerWebhookPath } from '../../src/providers/webhook-registration';

const NOW = new Date('2026-01-01T00:00:00Z');
const SECRET = 'whsec-never-logged';
const PROVIDER_TEXT = 'provider said: token ghp_leaky is bad';

let pgServer: TestPg;
let db: Db;

beforeAll(async () => {
  pgServer = await startPg();
  db = createDb(pgServer.appUrl);
});

afterAll(async () => {
  await db.close();
  await pgServer.stop();
});

type Register = NonNullable<ConnectPart['registerWebhookTarget']>;

function setup(over: Partial<ConnectPart>) {
  const connect: ConnectPart = {
    startConnect: async () => ({ url: 'x' }),
    completeConnect: async () => {
      throw new Error('unused');
    },
    checkConnection: async () => 'ok',
    ...over,
  };
  const runtime: Partial<ProviderRuntime> = { connect };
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
  const secrets = new MemorySecretStore();
  const clock = { now: () => NOW };
  const host = createPluginHost({ db, secrets, registry, clock, log: { warn: () => undefined } });
  const logs: { fields: object; msg: string }[] = [];
  const deps = {
    db,
    host,
    publicOrigin: 'https://desk.example.test',
    clock,
    log: { info: (fields: object, msg: string) => void logs.push({ fields, msg }) },
  };
  return { host, deps, logs };
}

async function seed(host: ReturnType<typeof setup>['host']): Promise<{ orgId: string; connectionId: string }> {
  const orgId = randomUUID();
  const [inserted] = await withOrg(db, orgId, async (tx) => {
    const [owner] = await tx
      .insert(projects)
      .values({ orgId, name: 'owner', repoPath: '' })
      .returning({ id: projects.id });
    return tx
      .insert(connections)
      .values({
        orgId,
        ownerProjectId: owner!.id,
        provider: 'alpha',
        externalId: `ext-${orgId}`,
        accountName: 'acme',
        capabilities: { code: true, board: false },
        config: { method: 'token' },
      })
      .returning();
  });
  if (!inserted) throw new Error('seed failed');
  await host.saveCredential(orgId, inserted.id, { token: 't' }, SECRET);
  return { orgId, connectionId: inserted.id };
}

const rowsOf = (orgId: string, connectionId: string) =>
  withOrg(db, orgId, (tx) =>
    tx
      .select()
      .from(webhookTargets)
      .where(and(eq(webhookTargets.orgId, orgId), eq(webhookTargets.connectionId, connectionId))),
  );

const reasonOf = async (orgId: string, connectionId: string) => {
  const [r] = await withOrg(db, orgId, (tx) =>
    tx
      .select({ reason: connections.webhookReason })
      .from(connections)
      .where(and(eq(connections.id, connectionId), eq(connections.orgId, orgId))),
  );
  return r?.reason ?? null;
};

describe('registerWebhookPath', () => {
  it('registered/target writes a registered row at the path', async () => {
    const calls: Parameters<Register>[1][] = [];
    const { host, deps } = setup({
      registerWebhookTarget: async (_ctx, i) => (calls.push(i), { status: 'registered', scope: 'target' }),
    });
    const { orgId, connectionId } = await seed(host);
    const out = await registerWebhookPath(deps, { orgId, connectionId, path: 'acme/api' });
    expect(out).toEqual({ status: 'registered', reason: null, scope: 'target' });
    expect(calls).toEqual([
      { url: `https://desk.example.test/webhooks/alpha/${orgId}/${connectionId}`, secret: SECRET, path: 'acme/api' },
    ]);
    expect(await rowsOf(orgId, connectionId)).toMatchObject([
      { path: 'acme/api', status: 'registered', reason: null, checkedAt: NOW },
    ]);
  });

  it("account scope writes the row at path ''", async () => {
    const { host, deps } = setup({ registerWebhookTarget: async () => ({ status: 'registered', scope: 'account' }) });
    const { orgId, connectionId } = await seed(host);
    const out = await registerWebhookPath(deps, { orgId, connectionId, path: 'site/one' });
    expect(out.scope).toBe('account');
    expect((await rowsOf(orgId, connectionId)).map((r) => r.path)).toEqual(['']);
  });

  it('a target skipped for no_permission writes a skipped row', async () => {
    const { host, deps } = setup({
      registerWebhookTarget: async () => ({ status: 'skipped', reason: 'no_permission', scope: 'target' }),
    });
    const { orgId, connectionId } = await seed(host);
    const out = await registerWebhookPath(deps, { orgId, connectionId, path: 'acme/api' });
    expect(out).toEqual({ status: 'skipped', reason: 'no_permission', scope: 'target' });
    expect(await rowsOf(orgId, connectionId)).toMatchObject([
      { path: 'acme/api', status: 'skipped', reason: 'no_permission' },
    ]);
  });

  it('a plugin answer outside the schema (free-text reason) is stored as failed unavailable', async () => {
    const { host, deps } = setup({
      registerWebhookTarget: (async () => ({
        status: 'skipped',
        reason: 'token ghp_secret rejected by server',
        scope: 'target',
      })) as unknown as Register,
    });
    const { orgId, connectionId } = await seed(host);
    const out = await registerWebhookPath(deps, { orgId, connectionId, path: 'acme/api' });
    expect(out).toEqual({ status: 'failed', reason: 'unavailable', scope: 'target' });
    expect(await rowsOf(orgId, connectionId)).toMatchObject([
      { path: 'acme/api', status: 'failed', reason: 'unavailable' },
    ]);
  });

  it('PluginError rate_limited writes failed rate_limited and returns retryAfterSeconds', async () => {
    const { host, deps } = setup({
      registerWebhookTarget: async () => {
        throw new PluginError('rate_limited', { retryAfter: new Date(NOW.getTime() + 90_000).toISOString() });
      },
    });
    const { orgId, connectionId } = await seed(host);
    const out = await registerWebhookPath(deps, { orgId, connectionId, path: 'acme/api' });
    expect(out).toEqual({ status: 'failed', reason: 'rate_limited', scope: 'target', retryAfterSeconds: 90 });
    expect(await rowsOf(orgId, connectionId)).toMatchObject([
      { path: 'acme/api', status: 'failed', reason: 'rate_limited' },
    ]);
  });

  it.each([
    ['unavailable', 'unavailable'],
    ['not_found', 'not_found'],
    ['conflict', 'conflict'],
  ] as const)('PluginError %s writes failed %s', async (code, reason) => {
    const { host, deps } = setup({
      registerWebhookTarget: async () => {
        throw new PluginError(code);
      },
    });
    const { orgId, connectionId } = await seed(host);
    const out = await registerWebhookPath(deps, { orgId, connectionId, path: 'acme/api' });
    expect(out).toEqual({ status: 'failed', reason, scope: 'target' });
  });

  it('reauth writes failed reauth and the host marks the connection revoked', async () => {
    const { host, deps } = setup({
      registerWebhookTarget: async () => {
        throw new PluginError('reauth');
      },
    });
    const { orgId, connectionId } = await seed(host);
    const out = await registerWebhookPath(deps, { orgId, connectionId, path: 'acme/api' });
    expect(out).toMatchObject({ status: 'failed', reason: 'reauth' });
    const [c] = await withOrg(db, orgId, (tx) => tx.select().from(connections).where(eq(connections.id, connectionId)));
    expect(c?.status).toBe('revoked');
  });

  it('a credential refresh that needs reauth writes failed reauth instead of throwing', async () => {
    const { host, deps } = setup({
      credentialExpiresAt: () => '2000-01-01T00:00:00Z',
      refreshCredential: async () => {
        throw new PluginError('reauth');
      },
      registerWebhookTarget: async () => ({ status: 'registered', scope: 'target' }),
    });
    const { orgId, connectionId } = await seed(host);
    const out = await registerWebhookPath(deps, { orgId, connectionId, path: 'acme/api' });
    expect(out).toEqual({ status: 'failed', reason: 'reauth', scope: 'target' });
    expect(await rowsOf(orgId, connectionId)).toMatchObject([{ path: 'acme/api', status: 'failed', reason: 'reauth' }]);
  });

  it('a credential refresh that the provider rate limits writes failed rate_limited with its wait', async () => {
    const { host, deps } = setup({
      credentialExpiresAt: () => '2000-01-01T00:00:00Z',
      refreshCredential: async () => {
        throw new PluginError('rate_limited', { retryAfter: new Date(NOW.getTime() + 30_000).toISOString() });
      },
      registerWebhookTarget: async () => ({ status: 'registered', scope: 'target' }),
    });
    const { orgId, connectionId } = await seed(host);
    const out = await registerWebhookPath(deps, { orgId, connectionId, path: 'acme/api' });
    expect(out).toEqual({ status: 'failed', reason: 'rate_limited', scope: 'target', retryAfterSeconds: 30 });
    expect(await rowsOf(orgId, connectionId)).toMatchObject([{ status: 'failed', reason: 'rate_limited' }]);
  });

  it('skipped connection scope sets connections.webhook_reason and writes no path row', async () => {
    const { host, deps } = setup({
      registerWebhookTarget: async () => ({ status: 'skipped', reason: 'secret_missing', scope: 'connection' }),
    });
    const { orgId, connectionId } = await seed(host);
    const out = await registerWebhookPath(deps, { orgId, connectionId, path: 'board-1' });
    expect(out).toEqual({ status: 'skipped', reason: 'secret_missing', scope: 'connection' });
    expect(await reasonOf(orgId, connectionId)).toBe('secret_missing');
    expect(await rowsOf(orgId, connectionId)).toEqual([]);
  });

  it('deprecated registerWebhook is called and recorded as account scope', async () => {
    const calls: { url: string; secret: string }[] = [];
    const { host, deps } = setup({ registerWebhook: async (_ctx, i) => void calls.push(i) });
    const { orgId, connectionId } = await seed(host);
    const out = await registerWebhookPath(deps, { orgId, connectionId, path: 'acme/api' });
    expect(out).toEqual({ status: 'registered', reason: null, scope: 'account' });
    expect(calls).toHaveLength(1);
    expect((await rowsOf(orgId, connectionId)).map((r) => r.path)).toEqual(['']);
  });

  it('a second call upserts the same row', async () => {
    let n = 0;
    const { host, deps } = setup({
      registerWebhookTarget: async () =>
        ++n === 1
          ? { status: 'skipped', reason: 'no_permission', scope: 'target' }
          : { status: 'registered', scope: 'target' },
    });
    const { orgId, connectionId } = await seed(host);
    await registerWebhookPath(deps, { orgId, connectionId, path: 'acme/api' });
    await registerWebhookPath(deps, { orgId, connectionId, path: 'acme/api' });
    expect(await rowsOf(orgId, connectionId)).toMatchObject([{ path: 'acme/api', status: 'registered', reason: null }]);
  });

  it('a path with quotes is stored and read back verbatim', async () => {
    const path = `a'b"c; drop table webhook_targets; --`;
    const { host, deps } = setup({ registerWebhookTarget: async () => ({ status: 'registered', scope: 'target' }) });
    const { orgId, connectionId } = await seed(host);
    await registerWebhookPath(deps, { orgId, connectionId, path });
    expect((await rowsOf(orgId, connectionId)).map((r) => r.path)).toEqual([path]);
  });

  it("another org's connection id throws and writes nothing", async () => {
    const calls: unknown[] = [];
    const { host, deps } = setup({
      registerWebhookTarget: async (_c, i) => (calls.push(i), { status: 'registered', scope: 'target' }),
    });
    const a = await seed(host);
    const b = await seed(host);
    await expect(
      registerWebhookPath(deps, { orgId: b.orgId, connectionId: a.connectionId, path: 'acme/api' }),
    ).rejects.toBeInstanceOf(ConnectionUnavailableError);
    expect(calls).toEqual([]);
    expect(await rowsOf(a.orgId, a.connectionId)).toEqual([]);
    expect(await rowsOf(b.orgId, a.connectionId)).toEqual([]);
  });

  it('the log line carries codes only (no secret, no provider text)', async () => {
    const { host, deps, logs } = setup({
      registerWebhookTarget: async () => {
        throw Object.assign(new PluginError('unavailable'), { message: PROVIDER_TEXT });
      },
    });
    const { orgId, connectionId } = await seed(host);
    await registerWebhookPath(deps, { orgId, connectionId, path: 'acme/api' });
    expect(logs).toEqual([
      {
        msg: 'webhook registration',
        fields: { provider: 'alpha', connectionId, status: 'failed', reason: 'unavailable', scope: 'target' },
      },
    ]);
    const text = JSON.stringify(logs);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('ghp_leaky');
  });
});
