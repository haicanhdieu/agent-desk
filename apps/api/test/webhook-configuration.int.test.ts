import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { auditLog, withOrg } from '@agentdesk/db';
import { eq } from 'drizzle-orm';
import type { ConnectionDto, ProjectConnectionItemDto, WebhookConfigurationDto } from '@agentdesk/contracts';
import { connectionWebhookSecretName, type PluginHost } from '@agentdesk/core';
import { FAKE_SIGNATURE_HEADER, fakeSignature } from '@agentdesk/plugin-fake';
import { ConnectionsService } from '../src/connections/connections.service';
import { PLUGIN_HOST } from '../src/providers/plugin-host.module';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { fakeHooks, freshStateDir, installFake, makeProject } from './helpers/fixtures';

/**
 * Webhook configuration of a connection (ADR-0053): GET and PUT need connection:create at project level; the secret
 * goes to the SecretStore and never comes back; saving it marks the connection ready; no provider is called.
 * Also holds the connect, disconnect, reconnect and intake cases of the manual webhook setup.
 */
let t: TestApp;
let admin: pg.Pool;
let stateDir: string;
let orgId: string;
let owner: string;
let projAdmin: string;
let member: string;
let viewer: string;
let outsider: string;
let p1: string;
let p2: string;
let connP1: string;
let connP2: string;
let externalP1: string;

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
const send = (method: Method, url: string, cookie: string, payload?: object) =>
  t.app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload }) });

const url = (project: string, connection: string): string =>
  `/api/projects/${project}/connections/${connection}/webhook-configuration`;
const get = (cookie: string, project = p1, connection = connP1) => send('GET', url(project, connection), cookie);
const put = (cookie: string, secret: string, project = p1, connection = connP1) =>
  send('PUT', url(project, connection), cookie, { secret });

const SECRET = 'a-good-secret-of-16-chars';

async function ownedConnection(project: string): Promise<string> {
  const list = await send('GET', `/api/projects/${project}/connections`, owner);
  const first = list.json<ProjectConnectionItemDto[]>()[0];
  if (!first) throw new Error('the project has no connection');
  return first.id;
}

/** Puts both sides of a project on one connection in Webhook mode (set in SQL: the project routes are another task's). */
async function useConnection(project: string, connection: string, path: string): Promise<void> {
  await admin.query(
    `update projects set code_connection_id = $1, board_connection_id = $1, repo_path = $2, board_path = $2,
     trigger_mode = 'webhook', code_trigger_mode = 'webhook' where id = $3`,
    [connection, path, project],
  );
}

async function externalIdOf(id: string): Promise<string> {
  const r = await admin.query<{ external_id: string }>('select external_id from connections where id = $1', [id]);
  return r.rows[0]?.external_id ?? '';
}

/** A delivery for the per-connection route, signed with `secret`. */
function delivery(over: { secret: string; connection?: string; external?: string; repoPath?: string }) {
  const n = Math.floor(Math.random() * 1e9);
  const raw = JSON.stringify({
    deliveryId: `wc-${n}`,
    commentId: `wc-c-${n}`,
    repoPath: over.repoPath ?? 'dev/demo',
    ticketRef: '#9',
    ticketKind: 'issue',
    body: '/nothing here',
    author: 'someone',
    authorId: 'pu-someone',
    authorTrusted: true,
    externalId: over.external ?? externalP1,
  });
  return t.app.inject({
    method: 'POST',
    url: `/webhooks/fake/${orgId}/${over.connection ?? connP1}`,
    headers: { 'content-type': 'application/json', [FAKE_SIGNATURE_HEADER]: fakeSignature(over.secret, raw) },
    payload: raw,
  });
}

beforeAll(async () => {
  stateDir = freshStateDir();
  process.env.FAKE_STATE_DIR = stateDir;
  t = await createTestApp({ env: { FAKE_STATE_DIR: stateDir }, wideFakeRepos: true });
  const u = new URL(t.pg.adminUrl);
  u.pathname = '/agentdesk';
  admin = new pg.Pool({ connectionString: u.toString() });
  orgId = (await createOrg(t, 'Hooks', 'hooks-int')).id;
  owner = await inviteAndLogin(t, orgId, 'wc-owner', 'owner', { type: 'org' });
  p1 = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
  p2 = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
  connP1 = await ownedConnection(p1);
  connP2 = await ownedConnection(p2);
  externalP1 = await externalIdOf(connP1);
  projAdmin = await inviteAndLogin(t, orgId, 'wc-adm', 'admin', { type: 'project', projectIds: [p1] });
  member = await inviteAndLogin(t, orgId, 'wc-mem', 'member', { type: 'project', projectIds: [p1] });
  viewer = await inviteAndLogin(t, orgId, 'wc-vw', 'viewer', { type: 'org' });
  const other = await createOrg(t, 'Elsewhere', 'hooks-other');
  outsider = await inviteAndLogin(t, other.id, 'wc-out', 'owner', { type: 'org' });
});
afterAll(async () => {
  await admin.end();
  await t.close();
});

describe('GET and PUT webhook-configuration: who may', () => {
  it('a project admin reads the setup of a connection that is not set up yet', async () => {
    const res = await get(projAdmin);
    expect(res.statusCode, res.body).toBe(200);
    const dto = expectContract('projectConnections.webhookConfigurationGet', res) as WebhookConfigurationDto;
    expect(dto).toMatchObject({ usesSecret: true, configured: false, configuredAt: null, lastEventAt: null });
    expect(dto.url).toBe(`${t.config.PUBLIC_ORIGIN}/webhooks/fake/${orgId}/${connP1}`);
    expect(dto.values[0]).toEqual({ label: 'Webhook URL', value: dto.url });
  });

  it.each([
    ['member', () => member],
    ['viewer', () => viewer],
  ])('%s gets 403 on GET and PUT, also for an id that does not exist', async (_name, who) => {
    for (const connection of [connP1, randomUUID()]) {
      expect((await get(who(), p1, connection)).statusCode).toBe(403);
      expect((await put(who(), SECRET, p1, connection)).statusCode).toBe(403);
    }
  });

  it("a project admin of P1 gets 404 for P2's connection and for P1's connection under P2", async () => {
    expect((await get(projAdmin, p2, connP2)).statusCode).toBe(404);
    expect((await put(projAdmin, SECRET, p2, connP2)).statusCode).toBe(404);
    // The owner reaches both projects, but a connection belongs to one project only.
    expect((await get(owner, p1, connP2)).statusCode).toBe(404);
    expect((await put(owner, SECRET, p1, connP2)).statusCode).toBe(404);
    expect((await get(owner, p1, randomUUID())).statusCode).toBe(404);
    expect(await t.secrets.get(connectionWebhookSecretName(orgId, connP2))).not.toEqual({ secret: SECRET });
  });

  it('a user of another organization gets 404 and changes nothing', async () => {
    expect((await get(outsider)).statusCode).toBe(404);
    expect((await put(outsider, 'an-outsider-secret-16')).statusCode).toBe(404);
    const row = await admin.query('select webhook_configured_at from connections where id = $1', [connP1]);
    expect(row.rows[0]).toEqual({ webhook_configured_at: null });
  });

  it('a body without a secret is 400', async () => {
    expect((await send('PUT', url(p1, connP1), owner, {})).statusCode).toBe(400);
  });
});

describe('PUT webhook-configuration: the secret', () => {
  // These run on their own connection each, so the order of the other tests does not matter.
  async function freshConnection(): Promise<{ project: string; connection: string }> {
    const project = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    const made = await send('POST', `/api/projects/${project}/connections`, owner, {
      provider: 'fake',
      method: 'token',
      fields: { token: `fake-secret-wc-${randomUUID().slice(0, 8)}` },
    });
    expect(made.statusCode, made.body).toBe(201);
    return { project, connection: (made.json() as ConnectionDto).id };
  }

  it.each([
    [15, 400],
    [16, 200],
    [256, 200],
    [257, 400],
  ])('a secret of %i characters is answered %i', async (length, status) => {
    const c = await freshConnection();
    const res = await put(owner, 's'.repeat(length), c.project, c.connection);
    expect(res.statusCode, res.body).toBe(status);
    const saved = await t.secrets.get(connectionWebhookSecretName(orgId, c.connection));
    expect(saved === null ? null : saved['secret']).toBe(status === 200 ? 's'.repeat(length) : null);
  });

  it('saves the secret, marks the connection ready and never returns, audits or lists the secret', async () => {
    const c = await freshConnection();
    const secret = 'never-show-this-secret-1';
    const res = await put(owner, secret, c.project, c.connection);
    expect(res.statusCode, res.body).toBe(200);
    const dto = expectContract('projectConnections.webhookConfigurationReplace', res) as WebhookConfigurationDto;
    expect(dto.configured).toBe(true);
    expect(dto.configuredAt).not.toBeNull();
    expect(res.body).not.toContain(secret);
    expect((await get(owner, c.project, c.connection)).body).not.toContain(secret);
    const listed = await send('GET', `/api/projects/${c.project}/connections`, owner);
    expect(listed.body).not.toContain(secret);
    expect(listed.json<ConnectionDto[]>().find((x) => x.id === c.connection)?.webhook).toMatchObject({
      available: true,
      configured: true,
    });
    const rows = await withOrg(t.db, orgId, (tx) => tx.select().from(auditLog).where(eq(auditLog.orgId, orgId)));
    expect(rows.map((r) => r.action)).toContain('PUT projectConnections.webhookConfigurationReplace');
    expect(JSON.stringify(rows)).not.toContain(secret);
  });

  it('saving the same secret twice is idempotent and keeps the first time', async () => {
    const c = await freshConnection();
    const first = (await put(owner, SECRET, c.project, c.connection)).json<WebhookConfigurationDto>();
    const second = await put(owner, SECRET, c.project, c.connection);
    expect(second.statusCode).toBe(200);
    expect(second.json<WebhookConfigurationDto>().configuredAt).toBe(first.configuredAt);
  });

  it('a failed flag write after the secret write leaves it not ready, and a retry succeeds', async () => {
    const c = await freshConnection();
    const service = t.app.get(ConnectionsService);
    const spy = vi
      .spyOn(service as unknown as { markWebhookConfigured: () => Promise<unknown> }, 'markWebhookConfigured')
      .mockRejectedValueOnce(new Error('flag write failed'));
    try {
      expect((await put(owner, SECRET, c.project, c.connection)).statusCode).toBe(500);
      expect((await get(owner, c.project, c.connection)).json<WebhookConfigurationDto>().configured).toBe(false);
    } finally {
      spy.mockRestore();
    }
    const retry = await put(owner, SECRET, c.project, c.connection);
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json<WebhookConfigurationDto>().configured).toBe(true);
  });

  it('a new secret replaces the old one: the old signature is rejected, the new one accepted', async () => {
    const c = await freshConnection();
    const external = await externalIdOf(c.connection);
    await put(owner, 'the-old-secret-of-16-ch', c.project, c.connection);
    await put(owner, 'the-new-secret-of-16-ch', c.project, c.connection);
    const old = await delivery({ secret: 'the-old-secret-of-16-ch', connection: c.connection, external });
    expect(old.statusCode).toBe(401);
    const fresh = await delivery({ secret: 'the-new-secret-of-16-ch', connection: c.connection, external });
    expect(fresh.statusCode, fresh.body).not.toBe(401);
  });

  it('makes no call to the provider', async () => {
    const c = await freshConnection();
    const external = await externalIdOf(c.connection);
    await put(owner, SECRET, c.project, c.connection);
    expect(await fakeHooks(t, external)).toEqual([]);
  });

  it('lastEventAt shows the last delivery and having none leaves the connection ready', async () => {
    const c = await freshConnection();
    const external = await externalIdOf(c.connection);
    const ready = await put(owner, SECRET, c.project, c.connection);
    expect(ready.json<WebhookConfigurationDto>()).toMatchObject({ configured: true, lastEventAt: null });
    // A side on this connection records what arrives.
    await useConnection(c.project, c.connection, 'dev/p-1');
    const res = await delivery({ secret: SECRET, connection: c.connection, external, repoPath: 'dev/p-1' });
    expect(res.statusCode, res.body).toBe(200);
    const after = (await get(owner, c.project, c.connection)).json<WebhookConfigurationDto>();
    expect(after.lastEventAt).not.toBeNull();
    expect(after.configured).toBe(true);
  });
});

describe('connect, reconnect and disconnect', () => {
  it('connect saves no random secret and the connection starts not ready', async () => {
    const project = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    const made = await send('POST', `/api/projects/${project}/connections`, owner, {
      provider: 'fake',
      method: 'token',
      fields: { token: 'fake-secret-wcconnect' },
    });
    expect(made.statusCode, made.body).toBe(201);
    const dto = made.json<ConnectionDto>();
    expect(dto.webhook).toEqual({ available: true, configured: false, configuredAt: null });
    expect(await t.secrets.get(connectionWebhookSecretName(orgId, dto.id))).toBeNull();
  });

  it('reconnect keeps the configuration and starts no webhook check; disconnect removes it', async () => {
    const project = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    const made = await send('POST', `/api/projects/${project}/connections`, owner, {
      provider: 'fake',
      method: 'token',
      fields: { token: 'fake-secret-wckeep' },
    });
    const id = made.json<ConnectionDto>().id;
    await put(owner, SECRET, project, id);
    t.temporal.reset();
    const again = await send('PUT', `/api/projects/${project}/connections/${id}/credential`, owner, {
      method: 'token',
      fields: { token: 'fake-secret-wckeep' },
    });
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json<ConnectionDto>().webhook.configured).toBe(true);
    expect(await t.secrets.get(connectionWebhookSecretName(orgId, id))).toEqual({ secret: SECRET });
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
    const gone = await send('DELETE', `/api/projects/${project}/connections/${id}`, owner);
    expect(gone.statusCode, gone.body).toBe(204);
    expect(await t.secrets.get(connectionWebhookSecretName(orgId, id))).toBeNull();
    expect((await get(owner, project, id)).statusCode).toBe(404);
  });

  it('a connection whose webhook was registered before this change reads as ready', async () => {
    const project = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    const id = await ownedConnection(project);
    await admin.query('update connections set webhook_configured_at = now() where id = $1', [id]);
    const dto = (await get(owner, project, id)).json<WebhookConfigurationDto>();
    expect(dto.configured).toBe(true);
    expect(dto.configuredAt).not.toBeNull();
  });
});

describe('intake', () => {
  it('a Webhook side on a connection that is not ready keeps delivering', async () => {
    const project = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    const connection = await ownedConnection(project);
    await useConnection(project, connection, 'dev/p-2');
    const external = await externalIdOf(connection);
    const row = await admin.query('select webhook_configured_at from connections where id = $1', [connection]);
    expect(row.rows[0]).toEqual({ webhook_configured_at: null });
    await t.secrets.put(connectionWebhookSecretName(orgId, connection), { secret: SECRET });
    const res = await delivery({ secret: SECRET, connection, external, repoPath: 'dev/p-2' });
    expect(res.statusCode, res.body).not.toBe(401);
    const outcome = (res.json() as { outcome: string }).outcome;
    expect(outcome).not.toBe('ignored_side_polling');
  });

  it('a plugin that declares no secret verifies with its deployment secret when none is stored', async () => {
    const project = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    const connection = await ownedConnection(project);
    const external = await externalIdOf(connection);
    await t.secrets.delete(connectionWebhookSecretName(orgId, connection));
    const withSecret = await delivery({ secret: t.config.FAKE_WEBHOOK_SECRET, connection, external });
    expect(withSecret.statusCode).toBe(401);
    const manifest = t.app.get<PluginHost>(PLUGIN_HOST).registry.get('fake')?.manifest;
    if (!manifest?.webhookSetup) throw new Error('the fake plugin declares no webhookSetup');
    const before = manifest.webhookSetup;
    manifest.webhookSetup = { ...before, usesSecret: false };
    try {
      const res = await delivery({ secret: t.config.FAKE_WEBHOOK_SECRET, connection, external });
      expect(res.statusCode, res.body).not.toBe(401);
      const bad = await delivery({ secret: 'not-the-deployment-secret', connection, external });
      expect(bad.statusCode).toBe(401);
    } finally {
      manifest.webhookSetup = before;
    }
  });
});

describe('PUT webhook-configuration: providers with another setup', () => {
  async function freshProject(): Promise<{ project: string; connection: string }> {
    const project = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    return { project, connection: await ownedConnection(project) };
  }
  const fakeManifest = () => {
    const manifest = t.app.get<PluginHost>(PLUGIN_HOST).registry.get('fake')?.manifest;
    if (!manifest?.webhookSetup) throw new Error('the fake plugin declares no webhookSetup');
    return manifest;
  };
  const configuredAt = async (id: string): Promise<Date | null> =>
    (await admin.query<{ at: Date | null }>('select webhook_configured_at as at from connections where id = $1', [id]))
      .rows[0]?.at ?? null;

  it('a provider that takes no secret: PUT marks the connection ready and stores no secret', async () => {
    const { project, connection } = await freshProject();
    const manifest = fakeManifest();
    const before = manifest.webhookSetup;
    manifest.webhookSetup = { ...before, values: before?.values ?? [], usesSecret: false };
    try {
      await t.secrets.delete(connectionWebhookSecretName(orgId, connection));
      const res = await put(owner, SECRET, project, connection);
      expect(res.statusCode, res.body).toBe(200);
      expect(await t.secrets.get(connectionWebhookSecretName(orgId, connection))).toBeNull();
      expect(await configuredAt(connection)).not.toBeNull();
    } finally {
      manifest.webhookSetup = before;
    }
  });

  it('a provider with no webhook setup answers 409 on GET and PUT and marks nothing', async () => {
    const { project, connection } = await freshProject();
    const manifest = fakeManifest();
    const before = manifest.webhookSetup;
    const stored = await t.secrets.get(connectionWebhookSecretName(orgId, connection));
    delete manifest.webhookSetup;
    try {
      expect((await get(owner, project, connection)).statusCode).toBe(409);
      expect((await put(owner, SECRET, project, connection)).statusCode).toBe(409);
      expect(await configuredAt(connection)).toBeNull();
      expect(await t.secrets.get(connectionWebhookSecretName(orgId, connection))).toEqual(stored);
    } finally {
      manifest.webhookSetup = before;
    }
  });
});
