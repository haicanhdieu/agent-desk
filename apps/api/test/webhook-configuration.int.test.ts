import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { auditLog, withOrg } from '@agentdesk/db';
import { eq } from 'drizzle-orm';
import type { ConnectionDto, ProjectConnectionItemDto, WebhookConfigurationDto } from '@agentdesk/contracts';
import { connectionWebhookSecretName, type PluginHost } from '@agentdesk/core';
import { FAKE_SIGNATURE_HEADER, fakeSignature } from '@agentdesk/plugin-fake-scm';
import { FakeStore, fakeDevControls } from '@agentdesk/plugin-fake-scm/dev';
import { ConnectionsService } from '../src/connections/connections.service';
import { PLUGIN_HOST } from '../src/providers/plugin-host.module';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { fakeHooks, freshStateDir, installFake, makeProject } from './helpers/fixtures';

/**
 * Webhook configuration of a connection (ADR-0106): GET and PUT need connection:create at project level; the secret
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

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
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

// A gitlab.com stand-in answers the plugin's connect requests (user, token self, project); any other host is refused.
let glSeq = 0;
const glTokens = new Map<string, { user: object; self: object }>();
function gitlabStandIn(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const target = new URL(input instanceof Request ? input.url : input.toString());
  if (target.hostname === JIRA_HOST) return jiraStandIn(target, init);
  if (target.hostname !== 'gitlab.com') return Promise.reject(new Error(`no network in tests: ${target.hostname}`));
  const path = target.pathname.replace(/^\/api\/v4/, '');
  const answer = (data: unknown, status = 200): Promise<Response> =>
    Promise.resolve(new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } }));
  const entry = glTokens.get((new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, ''));
  if (!entry) return answer({ message: '401 Unauthorized' }, 401);
  if (path === '/user') return answer(entry.user);
  if (path === '/personal_access_tokens/self') return answer(entry.self);
  const project = /^\/projects\/(\d+)$/.exec(path);
  if (project?.[1]) return answer({ id: Number(project[1]), path_with_namespace: `acme/p${project[1]}` });
  return answer({ message: '404 Not Found' }, 404);
}
/** A project access token the stand-in knows; every call gets a GitLab project of its own, so every call is a new connection. */
function glProjectToken(): string {
  glSeq += 1;
  const token = `glpat-wc${String(glSeq).padStart(4, '0')}aaaaaaaaaaaaaa`;
  glTokens.set(token, {
    user: { id: 400 + glSeq, username: `project_${glSeq}_bot_x`, bot: true },
    self: { scopes: ['api', 'write_repository'], active: true, revoked: false, expires_at: '2099-06-30' },
  });
  return token;
}

// An acme.atlassian.net stand-in answers the Jira plugin's connect request; any other host is refused by the caller.
const JIRA_HOST = 'acme.atlassian.net';
const JIRA_TOKEN = 'jira-wc-token-0001';
const JIRA_FIELDS = { site: `https://${JIRA_HOST}`, email: 'mia@example.test', apiToken: JIRA_TOKEN };
const jira = { calls: [] as string[] };
function jiraStandIn(target: URL, init?: RequestInit): Promise<Response> {
  jira.calls.push(`${init?.method ?? 'GET'} ${target.pathname}`);
  const answer = (data: unknown, status = 200): Promise<Response> =>
    Promise.resolve(new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } }));
  const wanted = `Basic ${Buffer.from(`${JIRA_FIELDS.email}:${JIRA_TOKEN}`).toString('base64')}`;
  if ((new Headers(init?.headers).get('authorization') ?? '') !== wanted) return answer({}, 401);
  if (target.pathname === '/rest/api/3/myself') {
    return answer({
      accountId: '5b10a2844c20165700ede21g',
      emailAddress: JIRA_FIELDS.email,
      displayName: 'Mia Krystof',
      active: true,
      accountType: 'atlassian',
    });
  }
  return answer({ errorMessages: ['Not found'] }, 404);
}

describe('Jira manual webhook (provider jira)', () => {
  const JIRA_SECRET = 'jira-hook-secret-16ch';
  let pa: string;
  let pb: string;
  let ca: string;
  let cb: string;
  let adminA: string;
  let memberA: string;

  async function jiraProject(name: string): Promise<{ project: string; connection: string }> {
    const made = await send('POST', '/api/projects', owner, { name });
    expect(made.statusCode, made.body).toBe(201);
    const project = (made.json() as { id: string }).id;
    const connected = await send('POST', `/api/projects/${project}/connections`, owner, {
      provider: 'jira',
      method: 'token',
      fields: JIRA_FIELDS,
    });
    expect(connected.statusCode, connected.body).toBe(201);
    const connection = (connected.json() as ConnectionDto).id;
    // The board is set in SQL: the project routes check the board against Jira, which is not what these cases are about.
    await admin.query('update projects set board_connection_id = $1, board_path = $2 where id = $3', [
      connection,
      'ABC',
      project,
    ]);
    return { project, connection };
  }
  const modeOf = async (project: string): Promise<string | undefined> =>
    (await admin.query<{ m: string }>('select trigger_mode as m from projects where id = $1', [project])).rows[0]?.m;
  const flagOf = async (connection: string): Promise<Date | null> =>
    (
      await admin.query<{ at: Date | null }>('select webhook_configured_at as at from connections where id = $1', [
        connection,
      ])
    ).rows[0]?.at ?? null;
  const reasonsOf = (res: { json(): unknown }): (string | undefined)[] =>
    ((res.json() as { errors?: { reason?: string }[] }).errors ?? []).map((e) => e.reason);

  beforeAll(async () => {
    const a = await jiraProject('jira-wc-a');
    const b = await jiraProject('jira-wc-b');
    ({ project: pa, connection: ca } = a);
    ({ project: pb, connection: cb } = b);
    adminA = await inviteAndLogin(t, orgId, 'jwc-adm', 'admin', { type: 'project', projectIds: [pa] });
    memberA = await inviteAndLogin(t, orgId, 'jwc-mem', 'member', { type: 'project', projectIds: [pa] });
  });

  it('GET never returns the secret; saving it makes the connection ready and the mode stays Polling', async () => {
    const before = await get(owner, pa, ca);
    expect(before.statusCode, before.body).toBe(200);
    const dto = expectContract('projectConnections.webhookConfigurationGet', before) as WebhookConfigurationDto;
    expect(dto).toMatchObject({ usesSecret: true, configured: false, configuredAt: null });
    expect(dto.url).toBe(`${t.config.PUBLIC_ORIGIN}/webhooks/jira/${orgId}/${ca}`);
    expect(await modeOf(pa)).toBe('polling');

    const saved = await put(owner, JIRA_SECRET, pa, ca);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json<WebhookConfigurationDto>()).toMatchObject({ configured: true });
    expect(saved.body).not.toContain(JIRA_SECRET);
    const after = await get(owner, pa, ca);
    expect(after.json<WebhookConfigurationDto>().configured).toBe(true);
    expect(after.body).not.toContain(JIRA_SECRET);
    expect(await t.secrets.get(connectionWebhookSecretName(orgId, ca))).toEqual({ secret: JIRA_SECRET });
    expect(await modeOf(pa)).toBe('polling');
  });

  it('Webhook before the secret is saved is 400 webhook_not_configured and the mode stays Polling', async () => {
    const fresh = await jiraProject('jira-wc-early');
    const refused = await send('PATCH', `/api/projects/${fresh.project}`, owner, { triggerMode: 'webhook' });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(reasonsOf(refused)).toContain('webhook_not_configured');
    expect(await modeOf(fresh.project)).toBe('polling');
    expect((await put(owner, JIRA_SECRET, fresh.project, fresh.connection)).statusCode).toBe(200);
    const accepted = await send('PATCH', `/api/projects/${fresh.project}`, owner, { triggerMode: 'webhook' });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(await modeOf(fresh.project)).toBe('webhook');
  });

  it('a reconnect keeps the secret, the ready flag and the Webhook mode, and makes no webhook call', async () => {
    const c = await jiraProject('jira-wc-keep');
    expect((await put(owner, JIRA_SECRET, c.project, c.connection)).statusCode).toBe(200);
    expect((await send('PATCH', `/api/projects/${c.project}`, owner, { triggerMode: 'webhook' })).statusCode).toBe(200);
    const flag = await flagOf(c.connection);
    expect(flag).not.toBeNull();
    t.temporal.reset();
    jira.calls.length = 0;
    const again = await send('PUT', `/api/projects/${c.project}/connections/${c.connection}/credential`, owner, {
      method: 'token',
      fields: JIRA_FIELDS,
    });
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json<ConnectionDto>().webhook.configured).toBe(true);
    expect(await flagOf(c.connection)).toEqual(flag);
    expect(await modeOf(c.project)).toBe('webhook');
    expect(await t.secrets.get(connectionWebhookSecretName(orgId, c.connection))).toEqual({ secret: JIRA_SECRET });
    // Only the identity check of the new credential reached Jira: no webhook is created or removed there.
    expect(jira.calls.filter((call) => !call.endsWith('/rest/api/3/myself'))).toEqual([]);
  });

  it('who may: a project admin is allowed; member and viewer 403; an admin of another project 404; another org 404', async () => {
    const read = await get(adminA, pa, ca);
    expect(read.statusCode, read.body).toBe(200);
    expect((await put(adminA, JIRA_SECRET, pa, ca)).statusCode).toBe(200);
    for (const [who, cookie] of [
      ['member', memberA],
      ['viewer', viewer],
    ] as const) {
      expect((await get(cookie, pa, ca)).statusCode, who).toBe(403);
      expect((await put(cookie, 'a-member-secret-16ch', pa, ca)).statusCode, who).toBe(403);
    }
    // The admin of A reaches nothing of B, and A's connection is not reachable under B.
    expect((await get(adminA, pb, cb)).statusCode).toBe(404);
    expect((await put(adminA, 'another-secret-of-16', pb, cb)).statusCode).toBe(404);
    expect((await get(adminA, pb, ca)).statusCode).toBe(404);
    expect((await get(outsider, pa, ca)).statusCode).toBe(404);
    expect((await put(outsider, 'an-outsider-secret-16', pa, ca)).statusCode).toBe(404);
    expect(await t.secrets.get(connectionWebhookSecretName(orgId, cb))).toBeNull();
    expect(await t.secrets.get(connectionWebhookSecretName(orgId, ca))).toEqual({ secret: JIRA_SECRET });
  });
});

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
  t = await createTestApp({
    env: {
      FAKE_STATE_DIR: stateDir,
      PROVIDER_PLUGINS:
        'github-code,github-board,fake-code,fake-board,fake-board-board,gitlab-code,gitlab-board,jira-board',
    },
    wideFakeRepos: true,
    pluginFetch: gitlabStandIn,
  });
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

  describe('issuedSecret', () => {
    const issuedSecret = {
      label: 'Signing token',
      help: 'Copy it from GitLab.',
      pattern: '^tok-[a-z]+$',
      invalid: 'Not a token.',
    };
    async function withIssuedSecret(
      run: (ctx: { project: string; connection: string }) => Promise<void>,
      declared: typeof issuedSecret | Omit<typeof issuedSecret, 'invalid'> = issuedSecret,
    ): Promise<void> {
      const ctx = await freshProject();
      const manifest = fakeManifest();
      const before = manifest.webhookSetup;
      manifest.webhookSetup = { ...before, values: before?.values ?? [], usesSecret: true, issuedSecret: declared };
      try {
        await run(ctx);
      } finally {
        manifest.webhookSetup = before;
      }
    }

    it('GET returns issuedSecret', async () => {
      await withIssuedSecret(async ({ project, connection }) => {
        const res = await get(owner, project, connection);
        const dto = expectContract('projectConnections.webhookConfigurationGet', res) as WebhookConfigurationDto;
        expect(dto.issuedSecret).toEqual(issuedSecret);
      });
    });

    it('a secret outside the pattern is 400 at /secret and nothing changes', async () => {
      await withIssuedSecret(async ({ project, connection }) => {
        const stored = await t.secrets.get(connectionWebhookSecretName(orgId, connection));
        const res = await put(owner, 'TOK-WRONG-VALUE-123', project, connection);
        expect(res.statusCode, res.body).toBe(400);
        expect(res.json<{ errors: unknown }>().errors).toEqual([{ pointer: '/secret', detail: 'Not a token.' }]);
        expect(res.body).not.toContain('TOK-WRONG-VALUE-123');
        expect(await t.secrets.get(connectionWebhookSecretName(orgId, connection))).toEqual(stored);
        expect(await configuredAt(connection)).toBeNull();
      });
    });

    it('a rejected secret without its own message says This value is not accepted.', async () => {
      await withIssuedSecret(
        async ({ project, connection }) => {
          const res = await put(owner, 'TOK-WRONG-VALUE-123', project, connection);
          expect(res.statusCode, res.body).toBe(400);
          expect(res.json<{ errors: unknown }>().errors).toEqual([
            { pointer: '/secret', detail: 'This value is not accepted.' },
          ]);
        },
        { label: 'Signing token', help: 'Copy it from GitLab.', pattern: '^tok-[a-z]+$' },
      );
    });

    it('a matching secret is saved', async () => {
      await withIssuedSecret(async ({ project, connection }) => {
        const res = await put(owner, 'tok-abcdefghijklmnop', project, connection);
        expect(res.statusCode, res.body).toBe(200);
        const dto = expectContract('projectConnections.webhookConfigurationReplace', res) as WebhookConfigurationDto;
        expect(dto.configured).toBe(true);
        expect(dto.issuedSecret).toEqual(issuedSecret);
        expect(await configuredAt(connection)).not.toBeNull();
      });
    });
  });
});

describe('GitLab webhook', () => {
  const SIGNING = 'whsec_c2lnbmluZy1rZXktZm9yLXRlc3Rz';
  let gp1: string;
  let gp2: string;
  let admin1: string;
  let glConn: string;

  async function connectGitLab(cookie: string, project: string): Promise<string> {
    const res = await send('POST', `/api/projects/${project}/connections`, cookie, {
      provider: 'gitlab',
      method: 'bot',
      fields: { token: glProjectToken() },
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as ConnectionDto).id;
  }
  const saved = async (connection: string) => t.secrets.get(connectionWebhookSecretName(orgId, connection));
  const configuredAt = async (id: string) =>
    (await admin.query<{ at: Date | null }>('select webhook_configured_at as at from connections where id = $1', [id]))
      .rows[0]?.at ?? null;

  beforeAll(async () => {
    gp1 = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    gp2 = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    glConn = await connectGitLab(owner, gp1);
    admin1 = await inviteAndLogin(t, orgId, 'wc-gl-adm', 'admin', { type: 'project', projectIds: [gp1] });
  });

  it('BR-28: GET shows the Webhook URL as the only value, the signing token field and six steps, never the secret', async () => {
    expect((await put(owner, SIGNING, gp1, glConn)).statusCode).toBe(200);
    const res = await get(owner, gp1, glConn);
    expect(res.statusCode, res.body).toBe(200);
    const dto = expectContract('projectConnections.webhookConfigurationGet', res) as WebhookConfigurationDto;
    const hookUrl = `${t.config.PUBLIC_ORIGIN}/webhooks/gitlab/${orgId}/${glConn}`;
    expect(dto.values).toEqual([{ label: 'Webhook URL', value: hookUrl }]);
    expect(dto.url).toBe(hookUrl);
    expect(dto.issuedSecret).toMatchObject({ label: expect.any(String), pattern: expect.any(String) });
    expect(dto.steps).toHaveLength(6);
    expect(dto.usesSecret).toBe(true);
    expect(res.body).not.toContain(SIGNING);
  });

  it('BR-37: a value that is not a signing token is 400 at /secret and the stored value stays', async () => {
    const connection = await connectGitLab(owner, gp1);
    expect((await put(owner, SIGNING, gp1, connection)).statusCode).toBe(200);
    const before = await saved(connection);
    const stamp = await configuredAt(connection);
    for (const bad of ['not-a-signing-token-at-all', 'whsec_%%%not-base64%%%', `whsec_${'A'.repeat(300)}`]) {
      const res = await put(owner, bad, gp1, connection);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json<{ errors: { pointer: string }[] }>().errors).toEqual([
        expect.objectContaining({ pointer: '/secret' }),
      ]);
      expect(res.body).not.toContain(bad);
    }
    expect(await saved(connection)).toEqual(before);
    expect(before).toEqual({ secret: SIGNING });
    expect(await configuredAt(connection)).toEqual(stamp);
  });

  it('BR-37: a non-token on a connection with nothing saved stores nothing and leaves it not ready', async () => {
    const connection = await connectGitLab(owner, gp1);
    const res = await put(owner, 'not-a-signing-token-at-all', gp1, connection);
    expect(res.statusCode, res.body).toBe(400);
    expect(await saved(connection)).toBeNull();
    expect(await configuredAt(connection)).toBeNull();
  });

  describe('BR-32: who may read and save', () => {
    it.each([
      ['an owner', () => owner],
      ['an admin of the project', () => admin1],
    ])('%s reads and saves', async (_who, cookie) => {
      const connection = await connectGitLab(owner, gp1);
      expect((await get(cookie(), gp1, connection)).statusCode).toBe(200);
      const res = await put(cookie(), SIGNING, gp1, connection);
      expect(res.statusCode, res.body).toBe(200);
      expect(await saved(connection)).toEqual({ secret: SIGNING });
    });

    it.each([
      ['a member', () => member],
      ['a viewer', () => viewer],
    ])('%s gets 403 on GET and PUT and nothing is stored', async (_who, cookie) => {
      const connection = await connectGitLab(owner, gp1);
      for (const id of [connection, randomUUID()]) {
        expect((await get(cookie(), gp1, id)).statusCode).toBe(403);
        expect((await put(cookie(), SIGNING, gp1, id)).statusCode).toBe(403);
      }
      expect(await saved(connection)).toBeNull();
      expect(await configuredAt(connection)).toBeNull();
    });

    it("an admin of another project gets 404 for this project's connection and stores nothing", async () => {
      const connection = await connectGitLab(owner, gp2);
      // projAdmin administers P1 only; gp2 is another project.
      expect((await get(projAdmin, gp2, connection)).statusCode).toBe(404);
      expect((await put(projAdmin, SIGNING, gp2, connection)).statusCode).toBe(404);
      // The admin of gp1 asks for gp2's connection under gp1, and for gp1's under gp2.
      expect((await get(admin1, gp1, connection)).statusCode).toBe(404);
      expect((await put(admin1, SIGNING, gp1, connection)).statusCode).toBe(404);
      expect((await put(admin1, SIGNING, gp2, glConn)).statusCode).toBe(404);
      expect(await saved(connection)).toBeNull();
      expect(await configuredAt(connection)).toBeNull();
    });

    it('another organization gets 404 and nothing is stored', async () => {
      const connection = await connectGitLab(owner, gp1);
      expect((await get(outsider, gp1, connection)).statusCode).toBe(404);
      expect((await put(outsider, SIGNING, gp1, connection)).statusCode).toBe(404);
      expect(await saved(connection)).toBeNull();
      expect(await configuredAt(connection)).toBeNull();
    });
  });
});

describe('managed webhooks: create, status and remove (fake-board)', () => {
  let m1: { project: string; connection: string; external: string };
  let m2: { project: string; connection: string; external: string };
  let mAdmin: string;
  let mMember: string;
  const NO_SUCH = 'a'.repeat(24);
  const controls = () => fakeDevControls(new FakeStore(stateDir, () => new Date()));

  /** A project that owns a fake-board connection (with its secret) and that connection's board `dev/demo`. */
  async function managedProject(handle: string, board: string | null = 'dev/demo') {
    const created = await send('POST', '/api/projects', owner, { name: handle });
    const project = created.json<{ id: string }>().id;
    const connected = await send('POST', `/api/projects/${project}/connections`, owner, {
      provider: 'fake-board',
      method: 'key',
      fields: {
        site: 'https://fake-board.example.test',
        email: `${handle}@example.test`,
        apiKey: 'fake-secret-board1',
        apiSecret: SECRET,
      },
    });
    expect(connected.statusCode, connected.body).toBeLessThan(300);
    const connection = connected.json<{ id: string }>().id;
    if (board !== null) {
      const saved = await send('PATCH', `/api/projects/${project}`, owner, {
        board: { connectionId: connection, path: board },
      });
      expect(saved.statusCode, saved.body).toBe(200);
    }
    return { project, connection, external: await externalIdOf(connection) };
  }
  const create = (cookie: string, project: string, connection: string) =>
    send('POST', `/api/projects/${project}/webhooks`, cookie, { connectionId: connection });
  const remove = (cookie: string, project: string, webhookId: string) =>
    send('DELETE', `/api/projects/${project}/webhooks/${webhookId}`, cookie);
  const status = (cookie: string, m: { project: string; connection: string }) => get(cookie, m.project, m.connection);
  const setMode = (project: string, mode: 'webhook' | 'polling' | 'none') =>
    admin.query(`update projects set trigger_mode = $1, code_trigger_mode = $1 where id = $2`, [mode, project]);
  const modeOf = async (project: string): Promise<string | undefined> =>
    (await admin.query<{ m: string }>('select trigger_mode as m from projects where id = $1', [project])).rows[0]?.m;
  const flagOf = async (connection: string): Promise<Date | null> =>
    (
      await admin.query<{ at: Date | null }>('select webhook_configured_at as at from connections where id = $1', [
        connection,
      ])
    ).rows[0]?.at ?? null;
  const reasonsOf = (res: { json(): unknown }): (string | undefined)[] =>
    ((res.json() as { errors?: { reason?: string }[] }).errors ?? []).map((e) => e.reason);

  beforeAll(async () => {
    m1 = await managedProject('mw-one');
    m2 = await managedProject('mw-two');
    mAdmin = await inviteAndLogin(t, orgId, 'mw-adm', 'admin', { type: 'project', projectIds: [m1.project] });
    mMember = await inviteAndLogin(t, orgId, 'mw-mem', 'member', { type: 'project', projectIds: [m1.project] });
  });

  it('a project admin creates the webhook: status shows it Active and the mode stays Polling', async () => {
    const m = await managedProject('mw-create');
    expect(await modeOf(m.project)).toBe('polling');
    const before = await status(owner, m);
    expect(before.statusCode, before.body).toBe(200);
    expect(
      (expectContract('projectConnections.webhookConfigurationGet', before) as WebhookConfigurationDto).managed,
    ).toMatchObject({
      board: { path: 'dev/demo' },
      webhooks: [],
      secretSet: true,
    });
    expect((before.json() as WebhookConfigurationDto).configured).toBe(false);

    const res = await create(owner, m.project, m.connection);
    expect(res.statusCode, res.body).toBe(201);
    const dto = expectContract('projectConnections.webhookCreate', res) as WebhookConfigurationDto;
    expect(dto.configured).toBe(true);
    expect(dto.managed?.webhooks).toMatchObject([{ board: { path: 'dev/demo' }, current: true }]);

    const after = (await status(owner, m)).json<WebhookConfigurationDto>();
    expect(after.configured).toBe(true);
    expect(after.managed?.webhooks).toHaveLength(1);
    expect(await modeOf(m.project)).toBe('polling');
    expect(await flagOf(m.connection)).not.toBeNull();
  });

  it('creating twice leaves one webhook', async () => {
    const m = await managedProject('mw-twice');
    expect((await create(owner, m.project, m.connection)).statusCode).toBe(201);
    expect((await create(owner, m.project, m.connection)).statusCode).toBe(201);
    expect(await controls().managedHooks(m.external)).toHaveLength(1);
  });

  it('BR-11: Webhook cannot be picked until the webhook is created', async () => {
    const m = await managedProject('mw-br11');
    const refused = await send('PATCH', `/api/projects/${m.project}`, owner, { triggerMode: 'webhook' });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(reasonsOf(refused)).toContain('webhook_not_configured');
    expect(await modeOf(m.project)).toBe('polling');
    expect((await create(owner, m.project, m.connection)).statusCode).toBe(201);
    expect((await send('PATCH', `/api/projects/${m.project}`, owner, { triggerMode: 'webhook' })).statusCode).toBe(200);
    expect(await modeOf(m.project)).toBe('webhook');
  });

  it('PUT webhook-configuration answers 409 for a managed provider and marks nothing', async () => {
    const m = await managedProject('mw-put');
    expect((await put(owner, SECRET, m.project, m.connection)).statusCode).toBe(409);
    expect(await flagOf(m.connection)).toBeNull();
  });

  it('BR-18: a missing secret refuses the create with webhook_secret_missing and creates nothing', async () => {
    const m = await managedProject('mw-nosecret');
    await t.secrets.delete(connectionWebhookSecretName(orgId, m.connection));
    const res = await create(owner, m.project, m.connection);
    expect(res.statusCode, res.body).toBe(409);
    expect(reasonsOf(res)).toEqual(['webhook_secret_missing']);
    expect(await controls().managedHooks(m.external)).toEqual([]);
    expect(await flagOf(m.connection)).toBeNull();
    expect((await status(owner, m)).json<WebhookConfigurationDto>().managed?.secretSet).toBe(false);
  });

  it('a project with no board refuses the create with webhook_board_missing', async () => {
    const m = await managedProject('mw-noboard', null);
    const res = await create(owner, m.project, m.connection);
    expect(res.statusCode, res.body).toBe(409);
    expect(reasonsOf(res)).toEqual(['webhook_board_missing']);
    expect((await status(owner, m)).json<WebhookConfigurationDto>().managed?.board).toBeNull();
  });

  it.each([
    ['webhook_unreachable', 409, 'webhook_unreachable'],
    ['reauth', 409, 'reauth'],
    ['unavailable', 503, undefined],
    ['rate_limited', 429, undefined],
  ] as const)('a scripted create failure %s answers %i and changes nothing', async (failure, code, reason) => {
    const m = await managedProject(`mw-fail-${failure}`);
    await send('POST', `/dev/fake/connections/${m.external}/managed-failure`, owner, { op: 'create', failure });
    const res = await create(owner, m.project, m.connection);
    expect(res.statusCode, res.body).toBe(code);
    if (reason !== undefined) expect(reasonsOf(res)).toEqual([reason]);
    expect(await flagOf(m.connection)).toBeNull();
    expect(await controls().managedHooks(m.external)).toEqual([]);
  });

  it('removing the current board webhook clears the flag and puts the board on Polling', async () => {
    const m = await managedProject('mw-remove');
    const dto = (await create(owner, m.project, m.connection)).json<WebhookConfigurationDto>();
    await send('PATCH', `/api/projects/${m.project}`, owner, { triggerMode: 'webhook' });
    expect(await modeOf(m.project)).toBe('webhook');
    const id = dto.managed?.webhooks[0]?.id ?? '';
    const res = await remove(owner, m.project, id);
    expect(res.statusCode, res.body).toBe(204);
    expect(await modeOf(m.project)).toBe('polling');
    expect(await flagOf(m.connection)).toBeNull();
    expect(await controls().managedHooks(m.external)).toEqual([]);
    expect((await status(owner, m)).json<WebhookConfigurationDto>().configured).toBe(false);
  });

  it('removing the webhook of a board with no automatic trigger leaves it off', async () => {
    const m = await managedProject('mw-remove-off');
    const dto = (await create(owner, m.project, m.connection)).json<WebhookConfigurationDto>();
    await setMode(m.project, 'none');
    const res = await remove(owner, m.project, dto.managed?.webhooks[0]?.id ?? '');
    expect(res.statusCode, res.body).toBe(204);
    expect(await modeOf(m.project)).toBe('none');
    expect(await flagOf(m.connection)).toBeNull();
  });

  it('removing an old-board webhook keeps the current webhook, the flag and the mode', async () => {
    const m = await managedProject('mw-old');
    const first = await create(owner, m.project, m.connection);
    const oldId = first.json<WebhookConfigurationDto>().managed?.webhooks[0]?.id ?? '';
    // The board changes (set in SQL: the board-change reset is another task's); a webhook is still on the old one.
    await admin.query(`update projects set board_path = 'dev/demo-2' where id = $1`, [m.project]);
    await admin.query('update connections set webhook_configured_at = null where id = $1', [m.connection]);
    const second = await create(owner, m.project, m.connection);
    expect(second.statusCode, second.body).toBe(201);
    const listed = second.json<WebhookConfigurationDto>().managed?.webhooks ?? [];
    expect(listed).toHaveLength(2);
    expect(listed.find((w) => w.id === oldId)?.current).toBe(false);
    await setMode(m.project, 'webhook');

    const res = await remove(owner, m.project, oldId);
    expect(res.statusCode, res.body).toBe(204);
    const hooks = await controls().managedHooks(m.external);
    expect(hooks.map((h) => h.path)).toEqual(['dev/demo-2']);
    expect(await modeOf(m.project)).toBe('webhook');
    expect(await flagOf(m.connection)).not.toBeNull();
  });

  it('BR-35: removing a webhook already deleted at the provider answers 404 and leaves the mode', async () => {
    const m = await managedProject('mw-gone');
    const id =
      (await create(owner, m.project, m.connection)).json<WebhookConfigurationDto>().managed?.webhooks[0]?.id ?? '';
    await setMode(m.project, 'webhook');
    expect((await send('DELETE', `/dev/fake/connections/${m.external}/managed-hooks/${id}`, owner)).statusCode).toBe(
      204,
    );
    expect((await remove(owner, m.project, id)).statusCode).toBe(404);
    expect(await modeOf(m.project)).toBe('webhook');
    // The next status read finds it gone and corrects the flag, without touching the mode.
    const read = (await status(owner, m)).json<WebhookConfigurationDto>();
    expect(read.configured).toBe(false);
    expect(read.managed?.webhooks).toEqual([]);
    expect(await flagOf(m.connection)).toBeNull();
    expect(await modeOf(m.project)).toBe('webhook');
  });

  it('a provider that answers not found on the delete gives 404 and changes nothing', async () => {
    const m = await managedProject('mw-nf');
    const id =
      (await create(owner, m.project, m.connection)).json<WebhookConfigurationDto>().managed?.webhooks[0]?.id ?? '';
    await setMode(m.project, 'webhook');
    await send('POST', `/dev/fake/connections/${m.external}/managed-failure`, owner, {
      op: 'remove',
      failure: 'not_found',
    });
    expect((await remove(owner, m.project, id)).statusCode).toBe(404);
    expect(await modeOf(m.project)).toBe('webhook');
    expect(await flagOf(m.connection)).not.toBeNull();
  });

  it('BR-29: a provider failure on remove answers 503 and changes nothing', async () => {
    const m = await managedProject('mw-rmfail');
    const id =
      (await create(owner, m.project, m.connection)).json<WebhookConfigurationDto>().managed?.webhooks[0]?.id ?? '';
    await setMode(m.project, 'webhook');
    await send('POST', `/dev/fake/connections/${m.external}/managed-failure`, owner, {
      op: 'remove',
      failure: 'unavailable',
    });
    expect((await remove(owner, m.project, id)).statusCode).toBe(503);
    expect(await controls().managedHooks(m.external)).toHaveLength(1);
    expect(await modeOf(m.project)).toBe('webhook');
    expect(await flagOf(m.connection)).not.toBeNull();
  });

  it('status corrects a stale flag both ways and never changes the mode', async () => {
    const m = await managedProject('mw-reconcile');
    await admin.query('update connections set webhook_configured_at = now() where id = $1', [m.connection]);
    expect((await status(owner, m)).json<WebhookConfigurationDto>().configured).toBe(false);
    expect(await flagOf(m.connection)).toBeNull();
    await create(owner, m.project, m.connection);
    await admin.query('update connections set webhook_configured_at = null where id = $1', [m.connection]);
    expect((await status(owner, m)).json<WebhookConfigurationDto>().configured).toBe(true);
    expect(await flagOf(m.connection)).not.toBeNull();
    expect(await modeOf(m.project)).toBe('polling');
  });

  it('a member and a viewer get 403 on create, remove and status, and no provider call is made', async () => {
    const admins = vi.spyOn(t.app.get<PluginHost>(PLUGIN_HOST), 'webhookAdmin');
    try {
      for (const who of [mMember, viewer]) {
        expect((await create(who, m1.project, m1.connection)).statusCode).toBe(403);
        expect((await remove(who, m1.project, NO_SUCH)).statusCode).toBe(403);
        expect((await status(who, m1)).statusCode).toBe(403);
      }
      expect(admins).not.toHaveBeenCalled();
      expect(await controls().managedHooks(m1.external)).toEqual([]);
    } finally {
      admins.mockRestore();
    }
  });

  it('an admin of one project gets 404 for another project, its connection and its webhook', async () => {
    const created = await create(owner, m2.project, m2.connection);
    const id = created.json<WebhookConfigurationDto>().managed?.webhooks[0]?.id ?? '';
    expect((await create(mAdmin, m2.project, m2.connection)).statusCode).toBe(404);
    expect((await create(mAdmin, m1.project, m2.connection)).statusCode).toBe(404);
    expect((await status(mAdmin, m2)).statusCode).toBe(404);
    expect((await get(mAdmin, m1.project, m2.connection)).statusCode).toBe(404);
    expect((await remove(mAdmin, m2.project, id)).statusCode).toBe(404);
    // Another project's webhook id under this admin's own project: not found, and it is still there.
    expect((await remove(mAdmin, m1.project, id)).statusCode).toBe(404);
    expect(await controls().managedHooks(m2.external)).toHaveLength(1);
  });

  it('another org gets 404 on create, remove and status', async () => {
    expect((await create(outsider, m1.project, m1.connection)).statusCode).toBe(404);
    expect((await remove(outsider, m1.project, NO_SUCH)).statusCode).toBe(404);
    expect((await status(outsider, m1)).statusCode).toBe(404);
  });

  it('a webhook id with a path segment is refused before any provider call', async () => {
    const res = await send('DELETE', `/api/projects/${m1.project}/webhooks/a%2F..%2Fb`, owner);
    expect(res.statusCode, res.body).toBe(400);
  });

  it('a made-up webhook id is 404 for an admin', async () => {
    expect((await remove(mAdmin, m1.project, NO_SUCH)).statusCode).toBe(404);
  });
});
