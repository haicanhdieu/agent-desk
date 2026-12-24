import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditLog, connections, withOrg } from '@agentdesk/db';
import {
  connectionSecretName,
  connectionWebhookSecretName,
  type PluginAvailability,
  type PluginHost,
} from '@agentdesk/core';
import {
  PLUGIN_UNAVAILABLE_PROBLEM_TYPE,
  type ConnectionDto,
  type ProjectConnectionItemDto,
  type ProjectDto,
  type ProviderDto,
} from '@agentdesk/contracts';
import { FakeStore, fakeDevControls } from '@agentdesk/plugin-fake-scm/dev';
import { ManagedWebhooksService } from '../src/connections/managed-webhooks.service';
import { PLUGIN_HOST } from '../src/providers/plugin-host.module';
import { PLUGIN_AVAILABILITY } from '../src/plugins/plugins.service';
import { signState } from '../src/connections/install-state';
import { ProjectSchedules } from '../src/projects/project-schedules';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin, userIdOf } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { freshStateDir, installCallbackPath } from './helpers/fixtures';
import { CONFIG, type Config } from '../src/config/config.module';

// Project connections (ADR-0104, project level): list, connect, connection requests, credential, disconnect and the
// install callback. A connection belongs to one project; a project admin manages its own, an org admin any.

let t: TestApp;
let host: PluginHost;
let stateDir: string;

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
  host = t.app.get<PluginHost>(PLUGIN_HOST);
});
afterAll(async () => {
  await t.close();
});

const PEM = '-----BEGIN PRIVATE KEY-----\nMIIfake\n-----END PRIVATE KEY-----';
const APP = { appId: '123', privateKey: PEM };
const BOARD_FIELDS = {
  site: 'https://fake-board.example.test',
  email: 'kim@example.test',
  apiKey: 'fake-secret-board1',
  apiSecret: 'fake-secret-bsecret1',
};

const api = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, cookie: string, payload?: object) =>
  t.app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload }) });

const base = (projectId: string) => `/api/projects/${projectId}`;
const problemOf = (body: string): { pointer: string; detail: string }[] =>
  (JSON.parse(body) as { errors?: { pointer: string; detail: string }[] }).errors ?? [];

/** Raw SQL under the org's row-level security, as the app role. */
async function sql<R extends Record<string, unknown> = Record<string, unknown>>(
  orgId: string,
  text: string,
  params: unknown[] = [],
): Promise<R[]> {
  const c = await t.db.pool.connect();
  try {
    await c.query('begin');
    await c.query("select set_config('app.org_id', $1, true)", [orgId]);
    const res = await c.query<R>(text, params);
    await c.query('commit');
    return res.rows;
  } finally {
    c.release();
  }
}

interface Cast {
  orgId: string;
  slug: string;
  p1: string;
  p2: string;
  owner: string;
  /** Org-level admin. */
  admin: string;
  member: string;
  viewer: string;
  /** Admin on P1 only. */
  adminP1: string;
  /** A person with no relation to this org. */
  stranger: string;
}

async function newProject(cookie: string, name: string): Promise<string> {
  const res = await api('POST', '/api/projects', cookie, { name });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as ProjectDto).id;
}

async function buildCast(slug: string): Promise<Cast> {
  const org = await createOrg(t, slug, slug);
  const owner = await inviteAndLogin(t, org.id, `${slug}-o`, 'owner', { type: 'org' });
  const p1 = await newProject(owner, 'P1');
  const p2 = await newProject(owner, 'P2');
  const other = await createOrg(t, `${slug}-x`, `${slug}-x`);
  return {
    orgId: org.id,
    slug,
    p1,
    p2,
    owner,
    admin: await inviteAndLogin(t, org.id, `${slug}-a`, 'admin', { type: 'org' }),
    member: await inviteAndLogin(t, org.id, `${slug}-m`, 'member', { type: 'org' }),
    viewer: await inviteAndLogin(t, org.id, `${slug}-v`, 'viewer', { type: 'org' }),
    adminP1: await inviteAndLogin(t, org.id, `${slug}-p`, 'admin', { type: 'project', projectIds: [p1] }),
    stranger: await inviteAndLogin(t, other.id, `${slug}-s`, 'owner', { type: 'org' }),
  };
}

const startApp = (
  cookie: string,
  projectId: string,
  extra: Record<string, unknown> = {},
  setup: Record<string, string> = APP,
) =>
  api('POST', `${base(projectId)}/connection-requests`, cookie, { provider: 'fake', method: 'app', setup, ...extra });

const returnPath = (start: { json(): unknown }, account = '1') =>
  `${installCallbackPath((start.json() as { url: string }).url)}&account=${account}`;

/** Starts an App connect and completes the callback as the provider would; returns the redirect location. */
async function connectApp(
  cookie: string,
  projectId: string,
  o: { account?: string; connectionId?: string; setup?: typeof APP } = {},
): Promise<URL> {
  const started = await startApp(cookie, projectId, o.connectionId ? { connectionId: o.connectionId } : {}, o.setup);
  expect(started.statusCode, started.body).toBe(201);
  const cb = await api('GET', returnPath(started, o.account ?? '1'), cookie);
  expect(cb.statusCode, cb.body).toBe(302);
  return new URL(String(cb.headers['location']));
}

const connectionOf = (location: URL): string => location.searchParams.get('connection') ?? '';

const listOf = async (cookie: string, projectId: string): Promise<ProjectConnectionItemDto[]> =>
  expectContract(
    'projectConnections.list',
    await api('GET', `${base(projectId)}/connections`, cookie),
  ) as ProjectConnectionItemDto[];

const rowsOf = (orgId: string) =>
  withOrg(t.db, orgId, (tx) =>
    tx
      .select({ id: connections.id, owner: connections.ownerProjectId, status: connections.status })
      .from(connections)
      .where(eq(connections.orgId, orgId)),
  );

describe('audit of the connection routes drops what a plugin names (BR-11, BR-37)', () => {
  it('fields and setup never reach the audit, whatever their keys are called', async () => {
    const c = await buildCast('cn-audit');
    const made = await api('POST', `${base(c.p1)}/connections`, c.owner, {
      provider: 'fake-board',
      method: 'key',
      fields: {
        site: 'https://audit-site.example.test',
        email: 'audit-kim@example.test',
        apiKey: 'fake-secret-board1',
        apiSecret: 'fake-secret-bsecret1',
      },
    });
    expect(made.statusCode, made.body).toBe(201);
    const id = (made.json() as ConnectionDto).id;
    const put = await api('PUT', `${base(c.p1)}/connections/${id}/credential`, c.owner, {
      method: 'key',
      fields: {
        site: 'https://audit-site.example.test',
        email: 'audit-kim@example.test',
        apiKey: 'fake-secret-board2',
        apiSecret: 'fake-secret-bsecret1',
      },
    });
    expect(put.statusCode, put.body).toBe(200);
    const started = await startApp(c.owner, c.p1, {}, { appId: '4242', privateKey: 'MIIauditsecretkey' });
    expect(started.statusCode, started.body).toBe(201);
    const rows = await sql<{ action: string; payload: unknown }>(
      c.orgId,
      "select action, payload from audit_log where org_id = $1 and action like '% projectConnections.%'",
      [c.orgId],
    );
    expect(rows.map((r) => r.action).sort()).toEqual([
      'POST projectConnections.connect',
      'POST projectConnections.requestsCreate',
      'PUT projectConnections.credentialUpdate',
    ]);
    const text = JSON.stringify(rows);
    for (const value of [
      'audit-kim@example.test',
      'audit-site.example.test',
      'fake-secret-board',
      '4242',
      'MIIauditsecretkey',
    ]) {
      expect(text).not.toContain(value);
    }
  });
});

describe('the connect flow and the list (BR-3, BR-16, BR-49)', () => {
  it('BR-16 list returns only owned rows with capabilities, usedBy and displayValues', async () => {
    const c = await buildCast('cn-list');
    const app = connectionOf(await connectApp(c.owner, c.p1));
    const token = await api('POST', `${base(c.p1)}/connections`, c.owner, {
      provider: 'fake',
      method: 'token',
      fields: { token: 'fake-secret-list1' },
    });
    expect(token.statusCode, token.body).toBe(201);
    const other = connectionOf(await connectApp(c.owner, c.p2));

    const items = await listOf(c.owner, c.p1);
    expect(items.map((i) => i.id).sort()).toEqual([app, (token.json() as ConnectionDto).id].sort());
    expect(items.map((i) => i.id)).not.toContain(other);
    const appItem = items.find((i) => i.id === app);
    expect(appItem).toMatchObject({
      provider: 'fake',
      health: 'working',
      capabilities: { code: true, board: true },
      usedBy: { code: false, board: false },
      displayValues: [{ label: 'App ID', value: '123' }],
    });
    expect(JSON.stringify(items)).not.toContain('MIIfake');

    const set = await api('PATCH', base(c.p1), c.owner, { repository: { connectionId: app, path: 'dev/demo' } });
    expect(set.statusCode, set.body).toBe(200);
    expect((await listOf(c.owner, c.p1)).find((i) => i.id === app)?.usedBy).toEqual({ code: true, board: false });
    expect((await listOf(c.owner, c.p2)).map((i) => i.id)).toEqual([other]);
  });

  it('BR-3 callback lands on /o/<org>/p/<project>/desk/connections with the new row', async () => {
    const c = await buildCast('cn-land');
    const started = await startApp(c.owner, c.p1);
    expect(started.statusCode, started.body).toBe(201);
    const { url } = expectContract('projectConnections.requestsCreate', started) as { url: string };
    const redirect = new URL(new URL(url).searchParams.get('redirect_uri') ?? '');
    expect(redirect.origin + redirect.pathname).toBe(`${t.config.PUBLIC_ORIGIN}/api/connections/fake/callback`);
    // The entered values wait in the SecretStore, not in the database, until the install returns.
    expect(await host.readConnectSetup(c.orgId, c.p1, 'fake')).toEqual(APP);

    const cb = await api('GET', returnPath(started), c.owner);
    expect(cb.statusCode).toBe(302);
    const location = new URL(String(cb.headers['location']));
    expect(location.origin).toBe(t.config.PUBLIC_ORIGIN);
    expect(location.pathname).toBe(`/o/${c.slug}/p/${c.p1}/desk/connections`);
    expect(location.searchParams.get('connected')).toBe('fake');
    const id = connectionOf(location);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect((await listOf(c.owner, c.p1)).map((i) => i.id)).toEqual([id]);
    expect(await rowsOf(c.orgId)).toEqual([{ id, owner: c.p1, status: 'active' }]);
    expect(await host.readConnectSetup(c.orgId, c.p1, 'fake')).toBeNull();
    // Connect saves no random secret: a person sets it in the Configure webhook dialog.
    expect(await host.webhookSecret(c.orgId, id)).toBeNull();
  });

  it('a provider that refuses the redirect lands back on Connections with connectError, and saves nothing', async () => {
    const c = await buildCast('cn-refused');
    const started = await startApp(c.owner, c.p1);
    const cb = await api(
      'GET',
      `${installCallbackPath((started.json() as { url: string }).url)}&account=not-a-number`,
      c.owner,
    );
    expect(cb.statusCode).toBe(302);
    expect(String(cb.headers['location'])).toBe(
      `${t.config.PUBLIC_ORIGIN}/o/${c.slug}/p/${c.p1}/desk/connections?connectError=fake`,
    );
    expect(await listOf(c.owner, c.p1)).toEqual([]);
    expect(await rowsOf(c.orgId)).toEqual([]);
  });

  it('a reconnect keeps the connection webhook secret', async () => {
    const c = await buildCast('cn-secret');
    const id = connectionOf(await connectApp(c.owner, c.p1));
    expect(await host.webhookSecret(c.orgId, id)).toBeNull();
    await host.setWebhookSecret(c.orgId, id, 'a-good-secret-of-16-chars');
    const first = await host.webhookSecret(c.orgId, id);
    expect(first).toBe('a-good-secret-of-16-chars');
    expect(connectionOf(await connectApp(c.owner, c.p1, { connectionId: id }))).toBe(id);
    expect(await host.webhookSecret(c.orgId, id)).toBe(first);
  });

  it('a webhook secret the plugin gives is the one stored', async () => {
    const c = await buildCast('cn-hooksecret');
    const secret = 'abcdef0123456789abcdef0123456789';
    const connect = host.registry.get('fake')?.runtime().connect;
    if (!connect) throw new Error('fake plugin missing');
    const real = connect.completeConnect.bind(connect);
    const spy = vi
      .spyOn(connect, 'completeConnect')
      .mockImplementation(async (i) => ({ ...(await real(i)), webhookSecret: secret }));
    try {
      const id = connectionOf(await connectApp(c.owner, c.p1));
      expect(await host.webhookSecret(c.orgId, id)).toBe(secret);
    } finally {
      spy.mockRestore();
    }
  });

  it('BR-36 a new connection has no mappings', async () => {
    const c = await buildCast('cn-nomap');
    const id = connectionOf(await connectApp(c.owner, c.p1));
    const res = await api('GET', `${base(c.p1)}/connections/${id}/user-mappings`, c.owner);
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { total: number }).total).toBe(0);
  });

  it('BR-15 a project connect over a provider with no setup step stores no pending setup and needs no setup', async () => {
    const c = await buildCast('cn-agnostic');
    const board = await api('POST', `${base(c.p1)}/connections`, c.owner, {
      provider: 'fake-board',
      method: 'key',
      fields: BOARD_FIELDS,
    });
    expect(board.statusCode, board.body).toBe(201);
    const dto = expectContract('projectConnections.connect', board) as ConnectionDto;
    expect(dto).toMatchObject({
      provider: 'fake-board',
      health: 'working',
      capabilities: { code: false, board: true },
    });
    expect(board.body).not.toContain(BOARD_FIELDS.apiKey);
    expect(await host.readConnectSetup(c.orgId, c.p1, 'fake-board')).toBeNull();
    expect((await rowsOf(c.orgId)).find((r) => r.id === dto.id)?.owner).toBe(c.p1);
    expect(await t.secrets.get(connectionSecretName(c.orgId, dto.id))).toEqual({ apiKey: BOARD_FIELDS.apiKey });
    // A redirect method with no setup fields is not asked for any.
    const github = await api('POST', `${base(c.p1)}/connection-requests`, c.owner, {
      provider: 'github',
      method: 'nope',
    });
    expect(github.statusCode).toBe(400);
  });

  // BR-15: the setup step is the plugin's, never a provider name in the API. Every installed plugin that declares no
  // setup field on any method is asked for none and keeps no pending Secret.
  it('BR-15 every installed plugin with no setup step is asked for no setup and keeps no pending Secret', async () => {
    const c = await buildCast('cn-nosetup');
    const plain = host.registry
      .list()
      .filter((p) => p.manifest.connect.every((m) => m.kind !== 'redirect' || (m.setup ?? []).length === 0));
    // At least the fake board provider has no setup step; a plugin installed later joins the loop by itself.
    expect(plain.map((p) => p.manifest.id)).toContain('fake-board');
    for (const provider of plain) {
      const id = provider.manifest.id;
      for (const method of provider.manifest.connect) {
        // A request for the method never asks for setup values: it is refused (no redirect) or has nothing to ask.
        const res = await api('POST', `${base(c.p1)}/connection-requests`, c.owner, {
          provider: id,
          method: method.id,
        });
        expect(
          problemOf(res.body).filter((e) => e.pointer.startsWith('/setup')),
          `${id}/${method.id}`,
        ).toEqual([]);
      }
      expect(await host.readConnectSetup(c.orgId, c.p1, id)).toBeNull();
    }
    expect(t.secrets.names().filter((n) => n.includes(c.p1))).toEqual([]);
  });

  it('BR-12 an old platform-App connection (no App of its own) reads needs_reconnect', async () => {
    const c = await buildCast('cn-platform');
    // A GitHub App connection saved before the project's own App: no App id or key in its config, status still active.
    const [seeded] = await sql<{ id: string }>(
      c.orgId,
      `insert into connections (org_id, provider, capabilities, external_id, account_name, config, status, owner_project_id)
       values ($1, 'github', '{"code":true,"board":true}'::jsonb, 'inst-1', 'acme', '{}'::jsonb, 'active', $2) returning id`,
      [c.orgId, c.p1],
    );
    // The first use finds no App of its own: the plugin asks for reauthorization and the row is marked.
    const used = await api('GET', `${base(c.p1)}/connections/${seeded?.id}/repos`, c.owner);
    expect(used.statusCode, used.body).not.toBe(200);
    const items = await listOf(c.owner, c.p1);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ provider: 'github', health: 'needs_reconnect' });
  });
});

describe('connection requests validate the setup (BR-2)', () => {
  it('BR-2 a missing setup field answers 400 /setup/<key> and stores nothing', async () => {
    const c = await buildCast('cn-setup');
    const missing = await startApp(c.owner, c.p1, {}, { appId: '123' } as typeof APP);
    expect(missing.statusCode).toBe(400);
    expect(problemOf(missing.body).map((e) => e.pointer)).toEqual(['/setup/privateKey']);
    const none = await api('POST', `${base(c.p1)}/connection-requests`, c.owner, { provider: 'fake', method: 'app' });
    expect(none.statusCode).toBe(400);
    expect(
      problemOf(none.body)
        .map((e) => e.pointer)
        .sort(),
    ).toEqual(['/setup/appId', '/setup/privateKey']);
    expect(await host.readConnectSetup(c.orgId, c.p1, 'fake')).toBeNull();
    expect(t.secrets.names().filter((n) => n.includes(c.p1))).toEqual([]);
  });

  it('BR-2 a value that does not match the declared pattern answers 400 on that field and stores nothing', async () => {
    const c = await buildCast('cn-pattern');
    const res = await startApp(c.owner, c.p1, {}, { ...APP, appId: 'abc' });
    expect(res.statusCode).toBe(400);
    expect(problemOf(res.body).map((e) => e.pointer)).toEqual(['/setup/appId']);
    expect(res.body).not.toContain('MIIfake');
    expect(await host.readConnectSetup(c.orgId, c.p1, 'fake')).toBeNull();
  });

  it('BR-2 a pattern failure says the plugin\'s own invalid text (GitHub: "Enter the numeric App ID.")', async () => {
    const c = await buildCast('cn-pattern-msg');
    const res = await startApp(c.owner, c.p1, { provider: 'github' }, { ...APP, appId: 'abc', slug: 'my-app' });
    expect(res.statusCode, res.body).toBe(400);
    const issue = problemOf(res.body).find((e) => e.pointer === '/setup/appId');
    expect(issue?.detail).toBe('Enter the numeric App ID.');
  });

  it('a field the plugin refuses answers 400 /setup/<field> with no secret in the body (the slug case runs on GitHub in connections-token)', async () => {
    const c = await buildCast('cn-slug');
    const fake = host.registry.get('fake');
    // The error the real plugin raises when the entered value is not the one the provider has.
    const real = await fake
      ?.runtime()
      .connect.startConnect({ methodId: 'app', state: 's', redirectUri: 'r', setup: { appId: 'abc', privateKey: PEM } })
      .catch((e: unknown) => e);
    expect(real).toBeInstanceOf(Error);
    const spy = vi
      .spyOn(fake?.runtime().connect ?? ({} as never), 'startConnect')
      .mockRejectedValue(Object.assign(real as Error, { field: 'privateKey', reason: 'setup_field_invalid' }));
    try {
      const res = await startApp(c.owner, c.p1);
      expect(res.statusCode).toBe(400);
      expect(problemOf(res.body).map((e) => e.pointer)).toEqual(['/setup/privateKey']);
      expect(res.body).not.toContain('MIIfake');
      expect(res.body).not.toContain(PEM);
    } finally {
      spy.mockRestore();
    }
  });

  it('an unknown provider is a 404 and an unknown or form method for a redirect start is a 400', async () => {
    const c = await buildCast('cn-unknown');
    expect((await api('POST', `${base(c.p1)}/connection-requests`, c.owner, { provider: 'nope' })).statusCode).toBe(
      404,
    );
    expect((await startApp(c.owner, c.p1, { method: 'token' })).statusCode).toBe(400);
    expect((await startApp(c.owner, c.p1, { method: 'nope' })).statusCode).toBe(400);
    expect(
      (await api('POST', `${base(c.p1)}/connections`, c.owner, { provider: 'fake', method: 'app', fields: {} }))
        .statusCode,
    ).toBe(400);
  });

  it('an unknown connection id for a reconnect is a 404', async () => {
    const c = await buildCast('cn-recon404');
    const res = await startApp(c.owner, c.p1, { connectionId: randomUUID() });
    expect(res.statusCode).toBe(404);
  });
});

describe('the install callback (BR-13, review focus)', () => {
  it('callback with a tampered, malformed or expired state is a 400', async () => {
    const c = await buildCast('cn-state');
    const started = await startApp(c.owner, c.p1);
    const state = new URL((started.json() as { url: string }).url).searchParams.get('state') ?? '';
    const [payload = '', sig = ''] = state.split('.');
    const forged = Buffer.from(
      JSON.stringify({ orgId: 'x', userId: 'y', projectId: c.p1, exp: Date.now() + 60_000 }),
    ).toString('base64url');
    const expired = signState(
      t.config.BETTER_AUTH_SECRET,
      { orgId: c.orgId, userId: await userIdOf(t, 'cn-state-o'), projectId: c.p1 },
      new Date(Date.now() - 3600_000),
    );
    for (const s of [`${payload}.${sig.slice(0, -2)}AA`, `${forged}.${sig}`, 'garbage', '', expired]) {
      const cb = await api('GET', `/api/connections/fake/callback?state=${encodeURIComponent(s)}`, c.owner);
      expect(cb.statusCode, `state ${s}`).toBe(400);
    }
    expect((await api('GET', '/api/connections/fake/callback', c.owner)).statusCode).toBe(400);
    expect((await api('GET', '/api/connections/fake/callback?state=a&state=b', c.owner)).statusCode).toBe(400);
    expect(await rowsOf(c.orgId)).toEqual([]);
  });

  it("a state minted for one provider is refused on another provider's callback", async () => {
    const c = await buildCast('cn-prov');
    const started = await startApp(c.owner, c.p1);
    const state = new URL((started.json() as { url: string }).url).searchParams.get('state') ?? '';
    const cb = await api('GET', `/api/connections/github/callback?state=${encodeURIComponent(state)}`, c.owner);
    expect(cb.statusCode).toBe(400);
  });

  it('a state is bound to its user: another user redeeming it gets 403 and saves nothing', async () => {
    const c = await buildCast('cn-user');
    const started = await startApp(c.owner, c.p1);
    const stolen = await api('GET', returnPath(started), c.admin);
    expect(stolen.statusCode).toBe(403);
    expect(await rowsOf(c.orgId)).toEqual([]);
  });

  it('a state signed for an org the user is not a member of is 403', async () => {
    const c = await buildCast('cn-foreign');
    const state = signState(t.config.BETTER_AUTH_SECRET, {
      orgId: c.orgId,
      userId: await userIdOf(t, 'cn-foreign-s'),
      projectId: c.p1,
    });
    const cb = await api('GET', `/api/connections/fake/callback?state=${encodeURIComponent(state)}`, c.stranger);
    expect(cb.statusCode).toBe(403);
    expect(await rowsOf(c.orgId)).toEqual([]);
  });

  it('BR-13 project admin of P1 redeeming a P2 state is refused, nothing saved', async () => {
    const c = await buildCast('cn-br13');
    const state = signState(t.config.BETTER_AUTH_SECRET, {
      orgId: c.orgId,
      userId: await userIdOf(t, 'cn-br13-p'),
      provider: 'fake',
      methodId: 'app',
      projectId: c.p2,
    });
    const cb = await api(
      'GET',
      `/api/connections/fake/callback?state=${encodeURIComponent(state)}&account=1`,
      c.adminP1,
    );
    expect(cb.statusCode).toBe(403);
    expect(await rowsOf(c.orgId)).toEqual([]);
  });

  it('member and viewer callbacks are refused', async () => {
    const c = await buildCast('cn-lower');
    for (const [handle, cookie] of [
      ['cn-lower-m', c.member],
      ['cn-lower-v', c.viewer],
    ] as const) {
      const state = signState(t.config.BETTER_AUTH_SECRET, {
        orgId: c.orgId,
        userId: await userIdOf(t, handle),
        provider: 'fake',
        methodId: 'app',
        projectId: c.p1,
      });
      const cb = await api(
        'GET',
        `/api/connections/fake/callback?state=${encodeURIComponent(state)}&account=1`,
        cookie,
      );
      expect(cb.statusCode, handle).toBe(403);
    }
    expect(await rowsOf(c.orgId)).toEqual([]);
  });

  it('a callback after another start overwrote the pending setup saves nothing for a foreign installation', async () => {
    const c = await buildCast('cn-overwrite');
    const first = await startApp(c.owner, c.p1, {}, { ...APP, appId: '111' });
    const second = await startApp(c.owner, c.p1, {}, { ...APP, appId: '222' });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    // One slot per project and provider: only the last start's values wait there.
    expect(await host.readConnectSetup(c.orgId, c.p1, 'fake')).toMatchObject({ appId: '222' });
    // The installation the first start led to is not one of the App now in the slot: the provider refuses it.
    const cb = await api(
      'GET',
      `${installCallbackPath((first.json() as { url: string }).url)}&account=not-a-number`,
      c.owner,
    );
    expect(cb.statusCode).toBe(302);
    expect(String(cb.headers['location'])).toContain('connectError=fake');
    expect(await rowsOf(c.orgId)).toEqual([]);
    // The values were not spent by the refusal: the second start still completes with its own App.
    const ok = await api('GET', returnPath(second), c.owner);
    expect(ok.statusCode).toBe(302);
    expect((await listOf(c.owner, c.p1))[0]?.displayValues).toEqual([{ label: 'App ID', value: '222' }]);
  });

  it('a replayed callback after completion is harmless', async () => {
    const c = await buildCast('cn-replay');
    const started = await startApp(c.owner, c.p1);
    const path = returnPath(started);
    const first = await api('GET', path, c.owner);
    expect(first.statusCode).toBe(302);
    const before = await listOf(c.owner, c.p1);
    const replay = await api('GET', path, c.owner);
    expect(replay.statusCode).toBe(302);
    const after = await listOf(c.owner, c.p1);
    expect(after).toHaveLength(1);
    expect(after[0]).toEqual(before[0]);
    expect(await host.readConnectSetup(c.orgId, c.p1, 'fake')).toBeNull();
  });

  it('R1-1 deleting a project removes the pending connect setup Secret of a start that never returned', async () => {
    const c = await buildCast('cn-setup-del');
    expect((await startApp(c.owner, c.p1)).statusCode).toBe(201);
    expect(await host.readConnectSetup(c.orgId, c.p1, 'fake')).not.toBeNull();
    const gone = await api('DELETE', `/api/projects/${c.p1}`, c.owner);
    expect(gone.statusCode, gone.body).toBe(204);
    expect(await host.readConnectSetup(c.orgId, c.p1, 'fake')).toBeNull();
  });

  it('R1-6 BR-37 a completed callback writes a project audit row without values', async () => {
    const c = await buildCast('cn-audit-cb');
    const cb = await api('GET', returnPath(await startApp(c.owner, c.p1)), c.owner);
    expect(cb.statusCode).toBe(302);
    const rows = await withOrg(t.db, c.orgId, (tx) =>
      tx.select().from(auditLog).where(eq(auditLog.action, 'connection.connected')),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.projectIds).toEqual([c.p1]);
    expect(JSON.stringify(rows[0]?.payload)).not.toContain('MIIfake');
  });

  it('R1-6 BR-37 a refused callback writes a project audit row and keeps the pending values', async () => {
    const c = await buildCast('cn-audit-refused');
    const started = await startApp(c.owner, c.p1);
    const cb = await api(
      'GET',
      `${installCallbackPath((started.json() as { url: string }).url)}&account=not-a-number`,
      c.owner,
    );
    expect(String(cb.headers['location'])).toContain('connectError=fake');
    const rows = await withOrg(t.db, c.orgId, (tx) =>
      tx.select().from(auditLog).where(eq(auditLog.action, 'connection.connect_refused')),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.projectIds).toEqual([c.p1]);
  });

  it('BR-56 the same account again refreshes the row and keeps its sides; another account makes a second row', async () => {
    const c = await buildCast('cn-same');
    const id = connectionOf(await connectApp(c.owner, c.p1));
    const set = await api('PATCH', base(c.p1), c.owner, { repository: { connectionId: id, path: 'dev/demo' } });
    expect(set.statusCode, set.body).toBe(200);
    expect(connectionOf(await connectApp(c.owner, c.p1))).toBe(id);
    const items = await listOf(c.owner, c.p1);
    expect(items.map((i) => i.id)).toEqual([id]);
    expect(items[0]?.usedBy).toEqual({ code: true, board: false });
    const second = connectionOf(await connectApp(c.owner, c.p1, { account: '2' }));
    expect(second).not.toBe(id);
    expect(await listOf(c.owner, c.p1)).toHaveLength(2);
  });

  it('two projects can each connect the same account (project-specific rows)', async () => {
    const c = await buildCast('cn-two');
    const a = connectionOf(await connectApp(c.owner, c.p1));
    const b = connectionOf(await connectApp(c.owner, c.p2));
    expect(a).not.toBe(b);
    expect((await rowsOf(c.orgId)).map((r) => r.owner).sort()).toEqual([c.p1, c.p2].sort());
  });

  it('BR-7 after reconnect the list shows the new display values', async () => {
    const c = await buildCast('cn-recon');
    const id = connectionOf(await connectApp(c.owner, c.p1));
    expect((await listOf(c.owner, c.p1))[0]?.displayValues).toEqual([{ label: 'App ID', value: '123' }]);
    const again = connectionOf(await connectApp(c.owner, c.p1, { connectionId: id, setup: { ...APP, appId: '456' } }));
    expect(again).toBe(id);
    expect((await listOf(c.owner, c.p1))[0]?.displayValues).toEqual([{ label: 'App ID', value: '456' }]);
  });

  describe("a reconnect with the project's own App reuses the row by an immutable provider id only", () => {
    const rowsOf = (orgId: string) =>
      withOrg(t.db, orgId, (tx) =>
        tx.select({ externalId: connections.externalId }).from(connections).where(eq(connections.orgId, orgId)),
      );

    /** Completes as the provider would, but with the installation id and account id the case names. */
    async function connectAs(
      c: Awaited<ReturnType<typeof buildCast>>,
      who: { externalId: string; accountId?: string },
      connectionId?: string,
    ) {
      const connect = host.registry.get('fake')?.runtime().connect;
      if (!connect) throw new Error('fake plugin missing');
      const real = connect.completeConnect.bind(connect);
      const spy = vi.spyOn(connect, 'completeConnect').mockImplementation(async (i) => {
        const done = await real(i);
        return {
          ...done,
          externalId: who.externalId,
          accountName: 'renamed-login',
          config: { ...done.config, ...(who.accountId ? { accountId: who.accountId } : {}) },
        };
      });
      try {
        return await connectApp(c.owner, c.p1, connectionId ? { connectionId } : {});
      } finally {
        spy.mockRestore();
      }
    }

    it('the same account name with another installation and another account id does not take over the row', async () => {
      const c = await buildCast('cn-m3-name');
      const id = connectionOf(await connectAs(c, { externalId: 'inst-1', accountId: 'acct-1' }));
      const refused = await connectAs(c, { externalId: 'inst-2', accountId: 'acct-2' }, id);
      expect(refused.searchParams.get('connectError')).toBe('fake');
      expect(refused.searchParams.get('connection')).toBeNull();
      const rows = await rowsOf(c.orgId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.externalId).toBe('inst-1');
    });

    it('a reconnect with no account id on the new result fails closed even when the name matches', async () => {
      const c = await buildCast('cn-m3-noid');
      const id = connectionOf(await connectAs(c, { externalId: 'inst-1', accountId: 'acct-1' }));
      const refused = await connectAs(c, { externalId: 'inst-2' }, id);
      expect(refused.searchParams.get('connectError')).toBe('fake');
      expect(refused.searchParams.get('connection')).toBeNull();
      expect((await rowsOf(c.orgId))[0]?.externalId).toBe('inst-1');
    });

    it('the same account id on a new installation keeps the row', async () => {
      const c = await buildCast('cn-m3-sameid');
      const id = connectionOf(await connectAs(c, { externalId: 'inst-1', accountId: 'acct-1' }));
      expect(connectionOf(await connectAs(c, { externalId: 'inst-2', accountId: 'acct-1' }, id))).toBe(id);
      const rows = await rowsOf(c.orgId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.externalId).toBe('inst-2');
    });

    it('the same installation id keeps the row', async () => {
      const c = await buildCast('cn-m3-sameinst');
      const id = connectionOf(await connectAs(c, { externalId: 'inst-1', accountId: 'acct-1' }));
      expect(connectionOf(await connectAs(c, { externalId: 'inst-1', accountId: 'acct-1' }, id))).toBe(id);
    });
  });

  it('a successful callback resumes the revoked polling of the connection owner; a failed unpause keeps token_revoked for retry', async () => {
    const c = await buildCast('cn-resume');
    const id = connectionOf(await connectApp(c.owner, c.p1));
    const set = await api('PATCH', base(c.p1), c.owner, {
      repository: { connectionId: id, path: 'dev/demo' },
      codeTriggerMode: 'polling',
      codePollIntervalSeconds: 300,
    });
    expect(set.statusCode, set.body).toBe(200);
    await sql(
      c.orgId,
      "update poll_cursors set paused_reason = 'token_revoked', last_error = 'x', failures = 2 where project_id = $1",
      [c.p1],
    );
    const reasonOf = async () =>
      (
        await sql<{ paused_reason: string | null }>(
          c.orgId,
          'select paused_reason from poll_cursors where project_id = $1',
          [c.p1],
        )
      )[0]?.paused_reason ?? null;

    const schedules = t.app.get(ProjectSchedules);
    const spy = vi.spyOn(schedules, 'unpause').mockRejectedValue(new Error('temporal down'));
    await connectApp(c.owner, c.p1);
    expect(await reasonOf()).toBe('token_revoked');

    spy.mockRestore();
    t.temporal.reset();
    await connectApp(c.owner, c.p1);
    expect(await reasonOf()).toBeNull();
    expect(t.temporal.callsOfKind('scheduleUnpause').map((x) => x.scheduleId)).toEqual([`poll-${c.p1}`]);
    expect(
      (await sql(c.orgId, 'select last_error, failures from poll_cursors where project_id = $1', [c.p1]))[0],
    ).toEqual({ last_error: null, failures: 0 });
  });

  it('the landing page completion route is gone: POST on the callback is a 404', async () => {
    const c = await buildCast('cn-gone');
    const body = { state: 'x', params: {} };
    expect((await api('POST', '/api/connections/fake/callback', c.owner, body)).statusCode).toBe(404);
    expect(
      (await t.app.inject({ method: 'POST', url: '/api/connections/fake/callback', payload: body })).statusCode,
    ).toBe(404);
  });
});

describe('credential update and repositories (project routes)', () => {
  it('PUT credential replaces the token of a form connection on the same account and answers the connection', async () => {
    const c = await buildCast('cn-cred');
    const made = await api('POST', `${base(c.p1)}/connections`, c.owner, {
      provider: 'fake',
      method: 'token',
      fields: { token: 'fake-secret-cred1' },
    });
    const id = (made.json() as ConnectionDto).id;
    const put = await api('PUT', `${base(c.p1)}/connections/${id}/credential`, c.owner, {
      method: 'token',
      fields: { token: 'fake-secret-cred1' },
    });
    expect(put.statusCode, put.body).toBe(200);
    expect((expectContract('projectConnections.credentialUpdate', put) as ConnectionDto).id).toBe(id);
    expect(put.body).not.toContain('fake-secret-cred1');
    // Another account behind the new token is not this connection.
    const other = await api('PUT', `${base(c.p1)}/connections/${id}/credential`, c.owner, {
      method: 'token',
      fields: { token: 'fake-secret-cred2' },
    });
    expect(other.statusCode).toBe(409);
    expect(await t.secrets.get(connectionSecretName(c.orgId, id))).toEqual({ token: 'fake-secret-cred1' });
  });

  it('repos and boards answer for an owned connection and 404 for another project connection', async () => {
    const c = await buildCast('cn-repos');
    const mine = connectionOf(await connectApp(c.owner, c.p1));
    const theirs = connectionOf(await connectApp(c.owner, c.p2));
    const repos = await api('GET', `${base(c.p1)}/connections/${mine}/repos`, c.owner);
    expect((expectContract('projectConnections.repos', repos) as unknown[]).length).toBeGreaterThan(0);
    expect((await api('GET', `${base(c.p1)}/connections/${mine}/boards`, c.owner)).statusCode).toBe(200);
    expect((await api('GET', `${base(c.p1)}/connections/${theirs}/repos`, c.owner)).statusCode).toBe(404);
    expect((await api('GET', `${base(c.p1)}/connections/${theirs}/boards`, c.owner)).statusCode).toBe(404);
    expect((await api('GET', `${base(c.p1)}/connections/${randomUUID()}/repos`, c.owner)).statusCode).toBe(404);
  });
});

describe('a connector plugin that is disabled (BR-15, BR-20, BR-21, X5)', () => {
  const CAPABILITIES = ['fake-code', 'fake-board'];
  const availabilityOf = () => t.app.get<PluginAvailability>(PLUGIN_AVAILABILITY);
  const setOrg = async (orgId: string, enabled: boolean) => {
    for (const id of CAPABILITIES) await availabilityOf().setOrg(orgId, id, enabled, 'test');
  };
  const TOKEN = { provider: 'fake', method: 'token', fields: { token: 'fake-secret-off1' } };

  it('connect (form and redirect start) and reconnect answer 409 plugin_unavailable and save nothing; the row stays readable; re-enabled it works with the saved credential', async () => {
    const c = await buildCast('cn-off');
    const made = await api('POST', `${base(c.p1)}/connections`, c.owner, TOKEN);
    expect(made.statusCode, made.body).toBe(201);
    const id = (made.json() as ConnectionDto).id;
    const rowsBefore = await rowsOf(c.orgId);
    await setOrg(c.orgId, false);
    try {
      const form = await api('POST', `${base(c.p1)}/connections`, c.owner, {
        ...TOKEN,
        fields: { token: 'fake-secret-off2' },
      });
      expect(form.statusCode, form.body).toBe(409);
      expect(form.json()).toMatchObject({ type: PLUGIN_UNAVAILABLE_PROBLEM_TYPE });
      const redirect = await startApp(c.owner, c.p1);
      expect(redirect.statusCode, redirect.body).toBe(409);
      expect(redirect.json()).toMatchObject({ type: PLUGIN_UNAVAILABLE_PROBLEM_TYPE });
      const reconnect = await api('PUT', `${base(c.p1)}/connections/${id}/credential`, c.owner, {
        method: 'token',
        fields: { token: 'fake-secret-off1' },
      });
      expect(reconnect.statusCode, reconnect.body).toBe(409);
      expect(reconnect.json()).toMatchObject({ type: PLUGIN_UNAVAILABLE_PROBLEM_TYPE });
      expect(await rowsOf(c.orgId)).toEqual(rowsBefore);
      expect(await t.secrets.get(connectionSecretName(c.orgId, id))).toEqual({ token: 'fake-secret-off1' });
      // The row stays viewable.
      expect((await listOf(c.owner, c.p1)).map((r) => r.id)).toContain(id);
    } finally {
      await setOrg(c.orgId, true);
    }
    const back = await api('PUT', `${base(c.p1)}/connections/${id}/credential`, c.owner, {
      method: 'token',
      fields: { token: 'fake-secret-off1' },
    });
    expect(back.statusCode, back.body).toBe(200);
  });

  it('a platform-disabled connector is refused the same way, and another org that disabled nothing is unchanged', async () => {
    const c = await buildCast('cn-off-plat');
    const other = await buildCast('cn-off-other');
    await setOrg(other.orgId, false);
    for (const id of CAPABILITIES) await availabilityOf().setPlatform(id, false, 'test');
    try {
      const refused = await api('POST', `${base(c.p1)}/connections`, c.owner, TOKEN);
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toMatchObject({ type: PLUGIN_UNAVAILABLE_PROBLEM_TYPE });
    } finally {
      for (const id of CAPABILITIES) await availabilityOf().setPlatform(id, true, 'test');
    }
    expect((await api('POST', `${base(c.p1)}/connections`, c.owner, TOKEN)).statusCode).toBe(201);
    // `other` disabled it at its own org only: it is refused, the first org is not.
    expect((await api('POST', `${base(other.p1)}/connections`, other.owner, TOKEN)).statusCode).toBe(409);
  });
});

describe('disconnect (BR-8, BR-20, BR-21, BR-45)', () => {
  /** A project with a fake connection (repository and board) and a fake-board connection (board). */
  async function twoConnections(c: Cast, projectId = c.p1) {
    const both = connectionOf(await connectApp(c.owner, projectId));
    const board = await api('POST', `${base(projectId)}/connections`, c.owner, {
      provider: 'fake-board',
      method: 'key',
      fields: BOARD_FIELDS,
    });
    expect(board.statusCode, board.body).toBe(201);
    return { both, board: (board.json() as ConnectionDto).id };
  }
  const sidesOf = async (c: Cast, projectId = c.p1) => {
    const res = await api('GET', base(projectId), c.owner);
    const p = res.json() as ProjectDto;
    return { code: p.codeConnectionId, board: p.boardConnectionId };
  };
  const cursorSides = async (c: Cast, projectId = c.p1) =>
    (
      await sql<{ side: string }>(c.orgId, 'select side from poll_cursors where project_id = $1 order by side', [
        projectId,
      ])
    ).map((r) => r.side);

  it('a connection that serves the repository only clears the repository, its cursor and its Secrets', async () => {
    const c = await buildCast('cn-d-repo');
    const { both, board } = await twoConnections(c);
    expect(
      (
        await api('PATCH', base(c.p1), c.owner, {
          repository: { connectionId: both, path: 'dev/demo' },
          board: { connectionId: board, path: 'dev/demo' },
        })
      ).statusCode,
    ).toBe(200);
    const gone = await api('DELETE', `${base(c.p1)}/connections/${both}`, c.owner);
    expect(gone.statusCode).toBe(204);
    expect(await sidesOf(c)).toEqual({ code: null, board });
    // A board is polled only while a repository is set (BR-43): its cursor goes with the repository's.
    expect(await cursorSides(c)).toEqual([]);
    expect((await listOf(c.owner, c.p1)).map((i) => i.id)).toEqual([board]);
    expect(t.secrets.names().some((n) => n.includes(both))).toBe(false);
    expect(await host.webhookSecret(c.orgId, both)).toBeNull();
    expect(await rowsOf(c.orgId)).not.toContainEqual(expect.objectContaining({ id: both }));
  });

  it('a connection that serves the board only clears the board and keeps the repository', async () => {
    const c = await buildCast('cn-d-board');
    const { both, board } = await twoConnections(c);
    await api('PATCH', base(c.p1), c.owner, {
      repository: { connectionId: both, path: 'dev/demo' },
      board: { connectionId: board, path: 'dev/demo' },
    });
    expect((await api('DELETE', `${base(c.p1)}/connections/${board}`, c.owner)).statusCode).toBe(204);
    expect(await sidesOf(c)).toEqual({ code: both, board: null });
    expect(await cursorSides(c)).toEqual(['code']);
    expect(t.secrets.names().some((n) => n.includes(board))).toBe(false);
  });

  it('BR-45 one connection serving both sides clears both', async () => {
    const c = await buildCast('cn-d-both');
    const both = connectionOf(await connectApp(c.owner, c.p1));
    expect(
      (
        await api('PATCH', base(c.p1), c.owner, {
          repository: { connectionId: both, path: 'dev/demo' },
          board: { connectionId: both, path: 'dev/demo-2' },
        })
      ).statusCode,
    ).toBe(200);
    expect((await listOf(c.owner, c.p1))[0]?.usedBy).toEqual({ code: true, board: true });
    expect((await api('DELETE', `${base(c.p1)}/connections/${both}`, c.owner)).statusCode).toBe(204);
    expect(await sidesOf(c)).toEqual({ code: null, board: null });
    expect(await cursorSides(c)).toEqual([]);
    expect(await listOf(c.owner, c.p1)).toEqual([]);
  });

  it('a failing Secret delete still updates the poll schedules of the cleared sides', async () => {
    const c = await buildCast('cn-d-secret-fails');
    const both = connectionOf(await connectApp(c.owner, c.p1));
    expect(
      (
        await api('PATCH', base(c.p1), c.owner, {
          repository: { connectionId: both, path: 'dev/demo' },
          board: { connectionId: both, path: 'dev/demo-2' },
        })
      ).statusCode,
    ).toBe(200);
    t.temporal.reset();
    const spy = vi.spyOn(host, 'deleteConnectionSecrets').mockRejectedValue(new Error('secret store is down'));
    try {
      const gone = await api('DELETE', `${base(c.p1)}/connections/${both}`, c.owner);
      expect(gone.statusCode, gone.body).toBe(204);
    } finally {
      spy.mockRestore();
    }
    expect(await sidesOf(c)).toEqual({ code: null, board: null });
    expect(t.temporal.callsOfKind('scheduleDelete').map((x) => x.scheduleId)).toEqual([`poll-${c.p1}`]);
  });

  it('BR-21 connections of different providers: each disconnect clears only what it served', async () => {
    const c = await buildCast('cn-d-diff');
    const { both, board } = await twoConnections(c);
    await api('PATCH', base(c.p1), c.owner, {
      repository: { connectionId: both, path: 'dev/demo' },
      board: { connectionId: board, path: 'dev/demo' },
    });
    expect((await api('DELETE', `${base(c.p1)}/connections/${board}`, c.owner)).statusCode).toBe(204);
    expect(await sidesOf(c)).toEqual({ code: both, board: null });
    expect((await api('DELETE', `${base(c.p1)}/connections/${both}`, c.owner)).statusCode).toBe(204);
    expect(await sidesOf(c)).toEqual({ code: null, board: null });
  });

  it('keeps run history: a run of the project is still there after its connection is gone', async () => {
    const c = await buildCast('cn-d-hist');
    const both = connectionOf(await connectApp(c.owner, c.p1));
    await api('PATCH', base(c.p1), c.owner, { repository: { connectionId: both, path: 'dev/demo' } });
    const [agent] = await sql<{ id: string }>(c.orgId, 'select id from agents where project_id = $1', [c.p1]);
    const [run] = await sql<{ id: string }>(
      c.orgId,
      `insert into runs (org_id, project_id, agent_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, status, trigger_source)
       values ($1, $2, $3, 'fix', 'fix', '1', 'issue', 'main', 'succeeded', 'manual') returning id`,
      [c.orgId, c.p1, agent?.id],
    );
    expect((await api('DELETE', `${base(c.p1)}/connections/${both}`, c.owner)).statusCode).toBe(204);
    expect(await sql(c.orgId, 'select id from runs where id = $1', [run?.id])).toHaveLength(1);
  });

  it.each(['queued', 'starting', 'running', 'idle', 'paused'])(
    'BR-20 a run %s answers 409 on DELETE and changes nothing',
    async (status) => {
      const c = await buildCast(`cn-d-${status}`);
      const both = connectionOf(await connectApp(c.owner, c.p1));
      await host.setWebhookSecret(c.orgId, both, 'a-good-secret-of-16-chars');
      await api('PATCH', base(c.p1), c.owner, { repository: { connectionId: both, path: 'dev/demo' } });
      const [agent] = await sql<{ id: string }>(c.orgId, 'select id from agents where project_id = $1', [c.p1]);
      await sql(
        c.orgId,
        `insert into runs (org_id, project_id, agent_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, status, trigger_source)
         values ($1, $2, $3, 'fix', 'fix', '1', 'issue', 'main', $4, 'manual')`,
        [c.orgId, c.p1, agent?.id, status],
      );
      const res = await api('DELETE', `${base(c.p1)}/connections/${both}`, c.owner);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ type: 'runs-in-progress', status: 409, runsInProgress: 1 });
      expect(await sidesOf(c)).toEqual({ code: both, board: null });
      expect((await listOf(c.owner, c.p1)).map((i) => i.id)).toEqual([both]);
      expect(await host.webhookSecret(c.orgId, both)).not.toBeNull();
    },
  );

  it('a Not used connection deletes with no 409, even while a run is in progress', async () => {
    const c = await buildCast('cn-d-unused');
    const used = connectionOf(await connectApp(c.owner, c.p1));
    const unused = connectionOf(await connectApp(c.owner, c.p1, { account: '2' }));
    await api('PATCH', base(c.p1), c.owner, { repository: { connectionId: used, path: 'dev/demo' } });
    const [agent] = await sql<{ id: string }>(c.orgId, 'select id from agents where project_id = $1', [c.p1]);
    await sql(
      c.orgId,
      `insert into runs (org_id, project_id, agent_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, status, trigger_source)
       values ($1, $2, $3, 'fix', 'fix', '1', 'issue', 'main', 'running', 'manual')`,
      [c.orgId, c.p1, agent?.id],
    );
    expect((await api('DELETE', `${base(c.p1)}/connections/${unused}`, c.owner)).statusCode).toBe(204);
    expect((await listOf(c.owner, c.p1)).map((i) => i.id)).toEqual([used]);
  });

  it('a stopped or finished run does not block a disconnect', async () => {
    const c = await buildCast('cn-d-done');
    const both = connectionOf(await connectApp(c.owner, c.p1));
    await api('PATCH', base(c.p1), c.owner, { repository: { connectionId: both, path: 'dev/demo' } });
    const [agent] = await sql<{ id: string }>(c.orgId, 'select id from agents where project_id = $1', [c.p1]);
    await sql(
      c.orgId,
      `insert into runs (org_id, project_id, agent_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, status, trigger_source)
       values ($1, $2, $3, 'fix', 'fix', '1', 'issue', 'main', 'cancelled', 'manual')`,
      [c.orgId, c.p1, agent?.id],
    );
    expect((await api('DELETE', `${base(c.p1)}/connections/${both}`, c.owner)).statusCode).toBe(204);
  });

  it('a connection of another project is a 404 and stays', async () => {
    const c = await buildCast('cn-d-other');
    const theirs = connectionOf(await connectApp(c.owner, c.p2));
    expect((await api('DELETE', `${base(c.p1)}/connections/${theirs}`, c.owner)).statusCode).toBe(404);
    expect((await listOf(c.owner, c.p2)).map((i) => i.id)).toEqual([theirs]);
  });
});

describe('connections: permission (BR-24, BR-54, connection:create re-check on the callback)', () => {
  it('a member and a viewer get 403 on every connection route before any id lookup, and nothing is created', async () => {
    const c = await buildCast('cn-perm');
    const id = randomUUID();
    for (const cookie of [c.member, c.viewer]) {
      const calls: [Parameters<typeof api>[0], string, object?][] = [
        ['GET', `${base(c.p1)}/connections`],
        [
          'POST',
          `${base(c.p1)}/connections`,
          { provider: 'fake', method: 'token', fields: { token: 'fake-secret-x' } },
        ],
        ['POST', `${base(c.p1)}/connection-requests`, { provider: 'fake', method: 'app', setup: APP }],
        ['PUT', `${base(c.p1)}/connections/${id}/credential`, { fields: { token: 'fake-secret-x' } }],
        ['DELETE', `${base(c.p1)}/connections/${id}`],
        ['GET', `${base(c.p1)}/connections/${id}/repos`],
        ['GET', `${base(c.p1)}/connections/${id}/boards`],
      ];
      for (const [method, url, body] of calls)
        expect((await api(method, url, cookie, body)).statusCode, `${method} ${url}`).toBe(403);
    }
    expect(await rowsOf(c.orgId)).toEqual([]);
  });

  it('a project admin may manage P1 and gets 404 on P2; an org admin may manage both; another org sees 404', async () => {
    const c = await buildCast('cn-scope');
    const mine = connectionOf(await connectApp(c.adminP1, c.p1));
    expect((await listOf(c.adminP1, c.p1)).map((i) => i.id)).toEqual([mine]);
    const theirs = connectionOf(await connectApp(c.admin, c.p2));
    expect((await listOf(c.admin, c.p1)).map((i) => i.id)).toEqual([mine]);
    expect((await listOf(c.admin, c.p2)).map((i) => i.id)).toEqual([theirs]);
    expect((await api('GET', `${base(c.p2)}/connections`, c.adminP1)).statusCode).toBe(404);
    expect((await startApp(c.adminP1, c.p2)).statusCode).toBe(404);
    expect((await api('DELETE', `${base(c.p2)}/connections/${theirs}`, c.adminP1)).statusCode).toBe(404);
    expect((await api('GET', `${base(c.p1)}/connections`, c.stranger)).statusCode).toBe(404);
    expect((await api('DELETE', `${base(c.p1)}/connections/${mine}`, c.stranger)).statusCode).toBe(404);
  });

  it('the callback refuses a state minted for an owner once the owner is only a project member', async () => {
    const c = await buildCast('cn-demoted');
    const dan = await inviteAndLogin(t, c.orgId, 'cn-demoted-dan', 'member', { type: 'project', projectIds: [c.p1] });
    const state = signState(t.config.BETTER_AUTH_SECRET, {
      orgId: c.orgId,
      userId: await userIdOf(t, 'cn-demoted-dan'),
      provider: 'fake',
      methodId: 'app',
      projectId: c.p1,
    });
    const cb = await api('GET', `/api/connections/fake/callback?state=${encodeURIComponent(state)}&account=1`, dan);
    expect(cb.statusCode).toBe(403);
    expect(await rowsOf(c.orgId)).toEqual([]);
  });
});

describe('managed webhooks on connect, disconnect and reconnect', () => {
  const controls = () => fakeDevControls(new FakeStore(stateDir, () => new Date()));

  /** A project with a fake-board connection (an account of its own, so a scripted failure stays with it) that owns the board `dev/demo`. */
  async function managed(c: Cast, projectId = c.p1) {
    const fields = { ...BOARD_FIELDS, email: `${c.slug}@example.test` };
    const made = await api('POST', `${base(projectId)}/connections`, c.owner, {
      provider: 'fake-board',
      method: 'key',
      fields,
    });
    expect(made.statusCode, made.body).toBe(201);
    const id = (made.json() as ConnectionDto).id;
    const saved = await api('PATCH', base(projectId), c.owner, { board: { connectionId: id, path: 'dev/demo' } });
    expect(saved.statusCode, saved.body).toBe(200);
    const [row] = await sql<{ external_id: string }>(c.orgId, 'select external_id from connections where id = $1', [
      id,
    ]);
    return { id, project: projectId, external: row?.external_id ?? '', fields };
  }
  const withHook = async (c: Cast, m: { id: string; project: string }) => {
    const created = await api('POST', `${base(m.project)}/webhooks`, c.owner, { connectionId: m.id });
    expect(created.statusCode, created.body).toBe(201);
    const mode = await api('PATCH', base(m.project), c.owner, { triggerMode: 'webhook' });
    expect(mode.statusCode, mode.body).toBe(200);
  };
  const modeOf = async (c: Cast, project = c.p1) =>
    (await sql<{ m: string }>(c.orgId, 'select trigger_mode as m from projects where id = $1', [project]))[0]?.m;
  const flagOf = async (c: Cast, id: string) =>
    (
      await sql<{ at: Date | null }>(c.orgId, 'select webhook_configured_at as at from connections where id = $1', [id])
    )[0]?.at ?? null;
  const reconnect = (c: Cast, id: string, fields: Record<string, string>, cookie = c.owner, project = c.p1) =>
    api('PUT', `${base(project)}/connections/${id}/credential`, cookie, { method: 'key', fields });
  const script = (c: Cast, external: string, op: 'list' | 'remove', failure: string) =>
    api('POST', `/dev/fake/connections/${external}/managed-failure`, c.owner, { op, failure });

  it('connect creates no webhook at the provider', async () => {
    const c = await buildCast('cn-mw-connect');
    const m = await managed(c);
    expect(await controls().managedHooks(m.external)).toEqual([]);
    expect(await flagOf(c, m.id)).toBeNull();
  });

  describe('disconnect', () => {
    it('removes the webhook at the provider, then the connection', async () => {
      const c = await buildCast('cn-mw-disc');
      const m = await managed(c);
      await withHook(c, m);
      expect(await controls().managedHooks(m.external)).toHaveLength(1);
      expect((await api('DELETE', `${base(c.p1)}/connections/${m.id}`, c.owner)).statusCode).toBe(204);
      expect(await controls().managedHooks(m.external)).toEqual([]);
      expect(await listOf(c.owner, c.p1)).toEqual([]);
    });

    it('still disconnects when the provider fails to list or remove', async () => {
      for (const op of ['list', 'remove'] as const) {
        const c = await buildCast(`cn-mw-disc-${op}`);
        const m = await managed(c);
        await withHook(c, m);
        expect((await script(c, m.external, op, 'unavailable')).statusCode).toBeLessThan(300);
        expect((await api('DELETE', `${base(c.p1)}/connections/${m.id}`, c.owner)).statusCode).toBe(204);
        expect(await listOf(c.owner, c.p1)).toEqual([]);
        expect(t.secrets.names().some((n) => n.includes(m.id))).toBe(false);
      }
    });

    it('still disconnects, and re-syncs the schedules, when the secret read throws', async () => {
      const c = await buildCast('cn-mw-disc-secret');
      const m = await managed(c);
      await withHook(c, m);
      const name = connectionSecretName(c.orgId, m.id);
      const realGet = t.secrets.get.bind(t.secrets);
      const get = vi.spyOn(t.secrets, 'get').mockImplementation((n: string) => {
        if (n === name) return Promise.reject(new Error('kubernetes api unavailable'));
        return realGet(n);
      });
      try {
        expect((await api('DELETE', `${base(c.p1)}/connections/${m.id}`, c.owner)).statusCode).toBe(204);
      } finally {
        get.mockRestore();
      }
      expect(await listOf(c.owner, c.p1)).toEqual([]);
      expect(await modeOf(c)).toBe('polling');
    });

    it('removes nothing when a run in progress refuses it', async () => {
      const c = await buildCast('cn-mw-disc-run');
      const m = await managed(c);
      await withHook(c, m);
      const [agent] = await sql<{ id: string }>(c.orgId, 'select id from agents where project_id = $1', [c.p1]);
      await sql(
        c.orgId,
        `insert into runs (org_id, project_id, agent_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, status, trigger_source)
         values ($1, $2, $3, 'fix', 'fix', '1', 'issue', 'main', 'running', 'manual')`,
        [c.orgId, c.p1, agent?.id],
      );
      expect((await api('DELETE', `${base(c.p1)}/connections/${m.id}`, c.owner)).statusCode).toBe(409);
      expect(await controls().managedHooks(m.external)).toHaveLength(1);
      expect((await listOf(c.owner, c.p1)).map((i) => i.id)).toEqual([m.id]);
    });

    it('a member and a viewer get 403, another project 404, another org 404, and nothing is removed', async () => {
      const c = await buildCast('cn-mw-disc-acl');
      const m = await managed(c);
      await withHook(c, m);
      const url = `${base(c.p1)}/connections/${m.id}`;
      expect((await api('DELETE', url, c.member)).statusCode).toBe(403);
      expect((await api('DELETE', url, c.viewer)).statusCode).toBe(403);
      expect((await api('DELETE', `${base(c.p2)}/connections/${m.id}`, c.owner)).statusCode).toBe(404);
      expect((await api('DELETE', `${base(c.p2)}/connections/${m.id}`, c.adminP1)).statusCode).toBe(404);
      expect((await api('DELETE', url, c.stranger)).statusCode).toBe(404);
      expect(await controls().managedHooks(m.external)).toHaveLength(1);
    });
  });

  describe('reconnect', () => {
    it('a new key removes the webhook with the old credential, clears the flag and returns to Polling', async () => {
      const c = await buildCast('cn-mw-key');
      const m = await managed(c);
      await withHook(c, m);
      expect(await modeOf(c)).toBe('webhook');
      const res = await reconnect(c, m.id, { ...m.fields, apiKey: 'fake-secret-board2' });
      expect(res.statusCode, res.body).toBe(200);
      expect(await controls().managedHooks(m.external)).toEqual([]);
      expect(await flagOf(c, m.id)).toBeNull();
      expect(await modeOf(c)).toBe('polling');
      expect(await t.secrets.get(connectionSecretName(c.orgId, m.id))).toEqual({ apiKey: 'fake-secret-board2' });
    });

    it('connecting the same account again with a new key removes the old webhook and clears the flag', async () => {
      const c = await buildCast('cn-mw-connect-again');
      const m = await managed(c);
      await withHook(c, m);
      expect(await modeOf(c)).toBe('webhook');
      const again = await api('POST', `${base(c.p1)}/connections`, c.owner, {
        provider: 'fake-board',
        method: 'key',
        fields: { ...m.fields, apiKey: 'fake-secret-board6' },
      });
      expect(again.statusCode, again.body).toBe(201);
      expect((again.json() as ConnectionDto).id).toBe(m.id);
      expect(await controls().managedHooks(m.external)).toEqual([]);
      expect(await flagOf(c, m.id)).toBeNull();
      expect(await modeOf(c)).toBe('polling');
      expect(await t.secrets.get(connectionSecretName(c.orgId, m.id))).toEqual({ apiKey: 'fake-secret-board6' });
    });

    it('only a new secret keeps the webhook, the flag and the mode', async () => {
      const c = await buildCast('cn-mw-secret');
      const m = await managed(c);
      await withHook(c, m);
      const res = await reconnect(c, m.id, { ...m.fields, apiSecret: 'fake-secret-bsecret2' });
      expect(res.statusCode, res.body).toBe(200);
      expect(await controls().managedHooks(m.external)).toHaveLength(1);
      expect(await flagOf(c, m.id)).not.toBeNull();
      expect(await modeOf(c)).toBe('webhook');
      expect(await host.webhookSecret(c.orgId, m.id)).toBe('fake-secret-bsecret2');
    });

    it('the same key and secret again keeps everything', async () => {
      const c = await buildCast('cn-mw-same');
      const m = await managed(c);
      await withHook(c, m);
      expect((await reconnect(c, m.id, m.fields)).statusCode).toBe(200);
      expect(await controls().managedHooks(m.external)).toHaveLength(1);
      expect(await flagOf(c, m.id)).not.toBeNull();
      expect(await modeOf(c)).toBe('webhook');
    });

    it('the order is: accept the new values, remove with the old credential, save the new one', async () => {
      const c = await buildCast('cn-mw-order');
      const m = await managed(c);
      await withHook(c, m);
      const order: string[] = [];
      const connect = host.registry.get('fake-board')?.runtime().connect;
      if (!connect) throw new Error('fake-board is not installed');
      const completeConnect = connect.completeConnect.bind(connect);
      const accept = vi.spyOn(connect, 'completeConnect').mockImplementation((arg) => {
        order.push('accept');
        return completeConnect(arg);
      });
      const seen: unknown[] = [];
      const real = ManagedWebhooksService.prototype.removeAll;
      const removeAll = vi.spyOn(t.app.get(ManagedWebhooksService), 'removeAll').mockImplementation(function (
        this: ManagedWebhooksService,
        ...a
      ) {
        order.push('remove');
        seen.push(a[2]);
        return real.apply(this, a);
      });
      const realSave = host.saveCredential.bind(host);
      const save = vi.spyOn(host, 'saveCredential');
      save.mockImplementation(async (...a) => {
        order.push('save');
        return realSave(...a);
      });
      try {
        expect((await reconnect(c, m.id, { ...m.fields, apiKey: 'fake-secret-board3' })).statusCode).toBe(200);
      } finally {
        accept.mockRestore();
        removeAll.mockRestore();
        save.mockRestore();
      }
      expect(order).toEqual(['accept', 'remove', 'save']);
      expect(seen).toEqual([{ apiKey: m.fields.apiKey }]);
    });

    it('a refused value, or another account, removes nothing and keeps the credential', async () => {
      const c = await buildCast('cn-mw-refused');
      const m = await managed(c);
      await withHook(c, m);
      expect((await reconnect(c, m.id, { ...m.fields, apiKey: 'refuse-key' })).statusCode).toBe(400);
      expect(
        (await reconnect(c, m.id, { ...m.fields, email: 'someone-else@example.test', apiKey: 'fake-secret-x1' }))
          .statusCode,
      ).toBe(409);
      expect(await controls().managedHooks(m.external)).toHaveLength(1);
      expect(await flagOf(c, m.id)).not.toBeNull();
      expect(await modeOf(c)).toBe('webhook');
      expect(await t.secrets.get(connectionSecretName(c.orgId, m.id))).toEqual({ apiKey: m.fields.apiKey });
    });

    it('a removal the provider fails still reconnects, on Polling', async () => {
      const c = await buildCast('cn-mw-rmfail');
      const m = await managed(c);
      await withHook(c, m);
      expect((await script(c, m.external, 'list', 'unavailable')).statusCode).toBeLessThan(300);
      const res = await reconnect(c, m.id, { ...m.fields, apiKey: 'fake-secret-board4' });
      expect(res.statusCode, res.body).toBe(200);
      expect(await flagOf(c, m.id)).toBeNull();
      expect(await modeOf(c)).toBe('polling');
      expect(await t.secrets.get(connectionSecretName(c.orgId, m.id))).toEqual({ apiKey: 'fake-secret-board4' });
    });

    it('a member and a viewer get 403, another project 404, another org 404, and nothing changes', async () => {
      const c = await buildCast('cn-mw-acl');
      const m = await managed(c);
      await withHook(c, m);
      const next = { ...m.fields, apiKey: 'fake-secret-board5' };
      expect((await reconnect(c, m.id, next, c.member)).statusCode).toBe(403);
      expect((await reconnect(c, m.id, next, c.viewer)).statusCode).toBe(403);
      expect((await reconnect(c, m.id, next, c.adminP1, c.p2)).statusCode).toBe(404);
      expect((await reconnect(c, m.id, next, c.owner, c.p2)).statusCode).toBe(404);
      expect((await reconnect(c, m.id, next, c.stranger)).statusCode).toBe(404);
      expect(await controls().managedHooks(m.external)).toHaveLength(1);
      expect(await modeOf(c)).toBe('webhook');
    });
  });
});

// GitLab connections (BR-2 to BR-10, BR-22, BR-23, BR-31): a gitlab.com stand-in answers every plugin request; any
// other host is refused, so nothing reaches the network.
const GL_SELF_OK = { scopes: ['api', 'write_repository'], active: true, revoked: false, expires_at: '2099-06-30' };
const GL_PROJECTS: Record<string, string> = { '3': 'acme/widgets', '4': 'acme/other' };
const glPerson = { id: 1, username: 'john_smith', bot: false };
const glProjectBot = (project: number) => ({
  id: 40 + project,
  username: `project_${project}_bot_x${project}`,
  bot: true,
});
const glTokens = new Map<string, { user: object; self: object }>();
const gl = { calls: [] as string[], outage: false, reposStatus: 200 };
let glSeq = 0;

/** Registers a token the stand-in knows, with the user behind it and the fields of `/personal_access_tokens/self`. */
function glToken(user: object, self: object = {}): string {
  glSeq += 1;
  const token = `glpat-int${String(glSeq).padStart(4, '0')}aaaaaaaaaaaa`;
  glTokens.set(token, { user, self: { ...GL_SELF_OK, ...self } });
  return token;
}

function gitlabStandIn(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.hostname === JIRA_HOST) return jiraStandIn(url, init);
  if (url.hostname !== 'gitlab.com') return Promise.reject(new Error(`no network in tests: ${url.hostname}`));
  const method = init?.method ?? 'GET';
  const path = url.pathname.replace(/^\/api\/v4/, '');
  gl.calls.push(`${method} ${path}`);
  const answer = (data: unknown, status = 200): Promise<Response> =>
    Promise.resolve(new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } }));
  if (gl.outage) return answer({}, 503);
  const entry = glTokens.get((new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, ''));
  if (!entry) return answer({ message: '401 Unauthorized' }, 401);
  if (path === '/user') return answer(entry.user);
  if (path === '/personal_access_tokens/self') return answer(entry.self);
  const project = /^\/projects\/(\d+)$/.exec(path);
  if (project?.[1] && GL_PROJECTS[project[1]]) {
    return answer({ id: Number(project[1]), path_with_namespace: GL_PROJECTS[project[1]] });
  }
  if (path === '/groups/10') return answer({ id: 10, full_path: 'acme' });
  if (path === '/projects') {
    if (gl.reposStatus !== 200) return answer({}, gl.reposStatus);
    return answer([
      {
        id: 3,
        path_with_namespace: 'acme/widgets',
        visibility: 'private',
        default_branch: 'main',
        last_activity_at: '2026-11-10T09:30:00.000Z',
        open_issues_count: 2,
        namespace: { full_path: 'acme' },
      },
    ]);
  }
  return answer({ message: '404 Not Found' }, 404);
}

// Jira connections (BR-18): an acme.atlassian.net stand-in answers the plugin's requests; any other host is refused.
const JIRA_HOST = 'acme.atlassian.net';
const JIRA_TOKEN = 'jira-int-token-0001';
const JIRA_FIELDS = { site: `https://${JIRA_HOST}`, email: 'mia@example.test', apiToken: JIRA_TOKEN };
const jira = { calls: [] as string[], outage: false, forbidden: false };

function jiraStandIn(url: URL, init?: RequestInit): Promise<Response> {
  jira.calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
  // Jira unreachable: the request never gets an answer.
  if (jira.outage) return Promise.reject(new TypeError('fetch failed'));
  const answer = (data: unknown, status = 200): Promise<Response> =>
    Promise.resolve(new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } }));
  // Jira refuses the whole account (an IP allowlist or a CAPTCHA challenge), whatever the token.
  if (jira.forbidden) return answer({ message: 'Forbidden' }, 403);
  const wanted = `Basic ${Buffer.from(`${JIRA_FIELDS.email}:${JIRA_TOKEN}`).toString('base64')}`;
  if ((new Headers(init?.headers).get('authorization') ?? '') !== wanted) return answer({}, 401);
  if (url.pathname === '/rest/api/3/myself') {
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

describe('Jira connections', () => {
  it('BR-18: a jira connection is disconnected with Jira unreachable, and Jira is not called', async () => {
    const c = await buildCast('cn-jira-disc');
    const made = await api('POST', `${base(c.p1)}/connections`, c.owner, {
      provider: 'jira',
      method: 'token',
      fields: JIRA_FIELDS,
    });
    expect(made.statusCode, made.body).toBe(201);
    const id = (made.json() as ConnectionDto).id;
    // The board of the project is on this connection: disconnecting clears it.
    await sql(c.orgId, 'update projects set board_connection_id = $1, board_path = $2 where id = $3', [
      id,
      'ABC',
      c.p1,
    ]);
    expect((await listOf(c.owner, c.p1)).map((i) => i.id)).toEqual([id]);
    jira.outage = true;
    jira.calls.length = 0;
    try {
      const gone = await api('DELETE', `${base(c.p1)}/connections/${id}`, c.owner);
      expect(gone.statusCode, gone.body).toBe(204);
    } finally {
      jira.outage = false;
    }
    expect(jira.calls).toEqual([]);
    expect(await listOf(c.owner, c.p1)).toEqual([]);
    expect(await sql(c.orgId, 'select board_connection_id as b from projects where id = $1', [c.p1])).toEqual([
      { b: null },
    ]);
    expect(t.secrets.names().some((n) => n.includes(id))).toBe(false);
  });
});

describe('Jira connections: a refusal of the whole account (BR-6)', () => {
  const connectJira = (cookie: string, projectId: string) =>
    api('POST', `${base(projectId)}/connections`, cookie, { provider: 'jira', method: 'token', fields: JIRA_FIELDS });

  it('a 403 on connect answers the reauthorization problem the form shows as its banner, and saves no row and no secret', async () => {
    const c = await buildCast('cn-jira-403');
    const names = t.secrets.names().length;
    jira.forbidden = true;
    try {
      const res = await connectJira(c.owner, c.p1);
      expect(res.statusCode, res.body).toBe(409);
      expect((JSON.parse(res.body) as { type?: string }).type).toContain('provider-reauthorization-required');
      expect(problemOf(res.body)).toEqual([]);
      expect(res.body).not.toContain(JIRA_TOKEN);
    } finally {
      jira.forbidden = false;
    }
    expect(await rowsOf(c.orgId)).toEqual([]);
    expect(t.secrets.names().length).toBe(names);
  });

  it('a 403 on a reconnect leaves the connection active with its old secret', async () => {
    const c = await buildCast('cn-jira-403-re');
    const made = await connectJira(c.owner, c.p1);
    expect(made.statusCode, made.body).toBe(201);
    const id = (made.json() as ConnectionDto).id;
    jira.forbidden = true;
    try {
      const put = await api('PUT', `${base(c.p1)}/connections/${id}/credential`, c.owner, {
        method: 'token',
        fields: JIRA_FIELDS,
      });
      expect(put.statusCode, put.body).toBe(409);
      expect((JSON.parse(put.body) as { type?: string }).type).toContain('provider-reauthorization-required');
    } finally {
      jira.forbidden = false;
    }
    expect((await rowsOf(c.orgId)).map((r) => r.status)).toEqual(['active']);
    expect(await t.secrets.get(connectionSecretName(c.orgId, id))).toMatchObject({ apiToken: JIRA_TOKEN });
  });
});

describe('GitLab connections', () => {
  const connectGl = (cookie: string, projectId: string, token: string, method = 'bot') =>
    api('POST', `${base(projectId)}/connections`, cookie, { provider: 'gitlab', method, fields: { token } });
  const replaceGl = (cookie: string, projectId: string, id: string, token: string, method = 'bot') =>
    api('PUT', `${base(projectId)}/connections/${id}/credential`, cookie, { method, fields: { token } });
  const storedToken = async (orgId: string, id: string) =>
    (await t.secrets.get(connectionSecretName(orgId, id)))?.token;
  const secretCount = () => t.secrets.names().length;
  const BOT_MESSAGE =
    'Paste a service account, project or group access token with the api and write_repository scopes that has not expired.';

  it('a new project token for the same project replaces the credential', async () => {
    const c = await buildCast('gl-replace');
    const first = glToken(glProjectBot(3));
    const made = await connectGl(c.owner, c.p1, first);
    expect(made.statusCode, made.body).toBe(201);
    const dto = expectContract('projectConnections.connect', made) as ConnectionDto;
    expect(dto).toMatchObject({ provider: 'gitlab', accountName: 'acme/widgets' });
    const set = await api('PATCH', base(c.p1), c.owner, { repository: { connectionId: dto.id, path: 'acme/widgets' } });
    expect(set.statusCode, set.body).toBe(200);
    // The mapping route asks the provider who the user is; seed the row the way an earlier save left it.
    const ownerId = await userIdOf(t, `${c.slug}-o`);
    await sql(
      c.orgId,
      `insert into provider_user_mappings (org_id, connection_id, provider_user_id, label, user_id, created_by)
       values ($1, $2, '1', 'john_smith', $3, $3)`,
      [c.orgId, dto.id, ownerId],
    );
    const before = await listOf(c.owner, c.p1);

    const second = glToken(glProjectBot(3));
    const put = await replaceGl(c.owner, c.p1, dto.id, second);
    expect(put.statusCode, put.body).toBe(200);
    expect((expectContract('projectConnections.credentialUpdate', put) as ConnectionDto).id).toBe(dto.id);
    expect(put.body).not.toContain(second);
    expect(await rowsOf(c.orgId)).toHaveLength(1);
    expect(await storedToken(c.orgId, dto.id)).toBe(second);
    const after = await listOf(c.owner, c.p1);
    expect(after.map((i) => ({ ...i, displayValues: undefined }))).toEqual(
      before.map((i) => ({ ...i, displayValues: undefined })),
    );
    const maps = await api('GET', `${base(c.p1)}/connections/${dto.id}/user-mappings`, c.owner);
    expect((maps.json() as { total: number }).total).toBe(1);
  });

  it('BR-4 BR-5 BR-6 a wrong kind, a missing scope and an expired token answer 400 at /fields/token and store nothing', async () => {
    const c = await buildCast('gl-refused');
    const names = secretCount();
    const bad = [
      glToken(glPerson),
      glToken(glProjectBot(3), { scopes: ['api'] }),
      glToken(glProjectBot(3), { expires_at: '2020-01-01' }),
      glToken(glProjectBot(3), { revoked: true }),
      'glpat-unknown00000000000000',
    ];
    for (const token of bad) {
      const res = await connectGl(c.owner, c.p1, token);
      expect(res.statusCode, res.body).toBe(400);
      expect(problemOf(res.body)).toEqual([{ pointer: '/fields/token', detail: BOT_MESSAGE }]);
      expect(res.body).not.toContain(token);
    }
    expect(await rowsOf(c.orgId)).toEqual([]);
    expect(secretCount()).toBe(names);
  });

  it('BR-22 GitLab answering 503 is a provider-unavailable problem and saves no row', async () => {
    const c = await buildCast('gl-down');
    const token = glToken(glProjectBot(3));
    gl.outage = true;
    try {
      const res = await connectGl(c.owner, c.p1, token);
      expect(res.statusCode, res.body).toBeGreaterThanOrEqual(500);
      expect(problemOf(res.body).filter((e) => e.pointer.startsWith('/fields'))).toEqual([]);
    } finally {
      gl.outage = false;
    }
    expect(await rowsOf(c.orgId)).toEqual([]);
  });

  it('BR-8 a token of another project is refused with 409 and the old secret stays', async () => {
    const c = await buildCast('gl-other');
    const first = glToken(glProjectBot(3));
    const id = ((await connectGl(c.owner, c.p1, first)).json() as ConnectionDto).id;
    const put = await replaceGl(c.owner, c.p1, id, glToken(glProjectBot(4)));
    expect(put.statusCode, put.body).toBe(409);
    expect(await storedToken(c.orgId, id)).toBe(first);
  });

  it('BR-23 the same identity twice in a project is one row with the new token; another project has its own row', async () => {
    const c = await buildCast('gl-identity');
    const a = glToken(glProjectBot(3));
    const b = glToken(glProjectBot(3));
    const one = (await connectGl(c.owner, c.p1, a)).json() as ConnectionDto;
    const two = (await connectGl(c.owner, c.p1, b)).json() as ConnectionDto;
    expect(two.id).toBe(one.id);
    expect(await rowsOf(c.orgId)).toHaveLength(1);
    expect(await storedToken(c.orgId, one.id)).toBe(b);
    const other = (await connectGl(c.owner, c.p2, a)).json() as ConnectionDto;
    expect(other.id).not.toBe(one.id);
    expect((await rowsOf(c.orgId)).map((r) => r.owner).sort()).toEqual([c.p1, c.p2].sort());
  });

  it('BR-10 a token GitLab refuses on use reads needs_reconnect, and a valid one clears it', async () => {
    const c = await buildCast('gl-reauth');
    const id = ((await connectGl(c.owner, c.p1, glToken(glProjectBot(3)))).json() as ConnectionDto).id;
    gl.reposStatus = 401;
    try {
      const used = await api('GET', `${base(c.p1)}/connections/${id}/repos`, c.owner);
      expect(used.statusCode).not.toBe(200);
    } finally {
      gl.reposStatus = 200;
    }
    expect((await listOf(c.owner, c.p1))[0]).toMatchObject({ id, health: 'needs_reconnect' });
    const put = await replaceGl(c.owner, c.p1, id, glToken(glProjectBot(3)));
    expect(put.statusCode, put.body).toBe(200);
    expect((await listOf(c.owner, c.p1))[0]).toMatchObject({ id, health: 'working' });
  });

  it('BR-31 a reconnect keeps the URL, the signing token and the mode, and writes no hook in GitLab', async () => {
    const c = await buildCast('gl-keep');
    const id = ((await connectGl(c.owner, c.p1, glToken(glProjectBot(3)))).json() as ConnectionDto).id;
    const signing = 'whsec_c2lnbmluZy1rZXktZm9yLXRlc3Rz';
    const configUrl = `${base(c.p1)}/connections/${id}/webhook-configuration`;
    expect((await api('PUT', configUrl, c.owner, { secret: signing })).statusCode).toBe(200);
    // The project routes for the mode are another task's: set the side and the mode in SQL, as the webhook tests do.
    const modeOf = () =>
      sql(c.orgId, 'select code_connection_id, repo_path, code_trigger_mode from projects where id = $1', [c.p1]);
    await sql(
      c.orgId,
      `update projects set code_connection_id = $1, repo_path = 'acme/widgets', code_trigger_mode = 'webhook' where id = $2`,
      [id, c.p1],
    );
    const before = (await api('GET', configUrl, c.owner)).json() as { url: string; configured: boolean };
    const modeBefore = await modeOf();
    expect(modeBefore).toEqual([{ code_connection_id: id, repo_path: 'acme/widgets', code_trigger_mode: 'webhook' }]);
    gl.calls.length = 0;

    const put = await replaceGl(c.owner, c.p1, id, glToken(glProjectBot(3)));
    expect(put.statusCode, put.body).toBe(200);

    const after = (await api('GET', configUrl, c.owner)).json() as { url: string; configured: boolean };
    expect(after).toMatchObject({ url: before.url, configured: true });
    expect(await t.secrets.get(connectionWebhookSecretName(c.orgId, id))).toEqual({ secret: signing });
    expect(await modeOf()).toEqual(modeBefore);
    expect(gl.calls.filter((call) => call.includes('/hooks'))).toEqual([]);
    const raw = readFileSync(
      new URL('../../../plugins/gitlab-scm/test/fixtures/note.issue.json', import.meta.url),
      'utf8',
    );
    const stamp = String(Math.floor(Date.now() / 1000));
    const key = Buffer.from(signing.slice('whsec_'.length), 'base64');
    const signature = `v1,${createHmac('sha256', key).update(`msg_keep_1.${stamp}.${raw}`).digest('base64')}`;
    const delivered = await t.app.inject({
      method: 'POST',
      url: `/webhooks/gitlab/${c.orgId}/${id}`,
      headers: {
        'content-type': 'application/json',
        'webhook-id': 'msg_keep_1',
        'webhook-timestamp': stamp,
        'webhook-signature': signature,
        'x-gitlab-event': 'Note Hook',
      },
      payload: raw,
    });
    // Accepted by the signature and routed to intake (the fixture's project is not this one, so no run starts); the 202
    // that starts a run after a reconnect is proved in webhooks.int.test.ts.
    expect(delivered.statusCode, delivered.body).toBe(200);
    expect(delivered.json()).toEqual({ outcome: 'ignored_unknown_project' });
  });

  it('BR-9 a member and a viewer cannot connect or replace; a P1 admin is scoped to P1; another org gets 404', async () => {
    const c = await buildCast('gl-roles');
    const made = (await connectGl(c.owner, c.p1, glToken(glProjectBot(3)))).json() as ConnectionDto;
    const names = secretCount();
    const token = glToken(glProjectBot(4));
    for (const who of [c.member, c.viewer]) {
      expect((await connectGl(who, c.p1, token)).statusCode).toBe(403);
      expect((await replaceGl(who, c.p1, made.id, token)).statusCode).toBe(403);
    }
    expect((await connectGl(c.adminP1, c.p2, token)).statusCode).toBe(404);
    expect((await connectGl(c.stranger, c.p1, token)).statusCode).toBe(404);
    expect((await replaceGl(c.stranger, c.p1, made.id, token)).statusCode).toBe(404);
    expect(await rowsOf(c.orgId)).toHaveLength(1);
    expect(secretCount()).toBe(names);
    expect((await connectGl(c.adminP1, c.p1, glToken(glProjectBot(4)))).statusCode).toBe(201);
  });
});

describe('runsRefused on a saved connection', () => {
  const methodOf = async (cookie: string, projectId: string, id: string) =>
    (await listOf(cookie, projectId)).find((x) => x.id === id)?.method;

  it.each([
    ['github', 'token'],
    ['gitlab', 'pat'],
  ])(
    'flags the %s personal access token runsRefused in production, and not with the opt-in',
    async (provider, method) => {
      const c = await buildCast(`cn-refuse-${provider}`);
      const config = t.app.get<Config>(CONFIG);
      const before = { ...config };
      const refused = async () =>
        ((await api('GET', '/api/providers', c.owner)).json() as ProviderDto[])
          .find((p) => p.id === provider)
          ?.connect.find((m) => m.id === method)?.runsRefused;
      try {
        Object.assign(config, { NODE_ENV: 'production', RUN_CREDENTIAL_BROKER: 'on', RUN_ALLOW_PERSON_TOKENS: false });
        expect(await refused()).toBe(true);
        Object.assign(config, { RUN_ALLOW_PERSON_TOKENS: true });
        expect(await refused()).toBe(false);
      } finally {
        Object.assign(config, before);
      }
    },
  );

  it('is true for a person-token connection in production with the broker on and no opt-in; saving it is not blocked', async () => {
    const c = await buildCast('cn-refuse');
    const config = t.app.get<Config>(CONFIG);
    const before = { ...config };
    Object.assign(config, { NODE_ENV: 'production', RUN_CREDENTIAL_BROKER: 'on', RUN_ALLOW_PERSON_TOKENS: false });
    try {
      const made = await api('POST', `${base(c.p1)}/connections`, c.owner, {
        provider: 'fake',
        method: 'token',
        fields: { token: 'fake-secret-refuse1' },
      });
      expect(made.statusCode, made.body).toBe(201);
      const dto = expectContract('projectConnections.connect', made) as ConnectionDto;
      expect(dto.method).toMatchObject({ id: 'token', runsRefused: true });
      expect(await methodOf(c.owner, c.p1, dto.id)).toMatchObject({ id: 'token', runsRefused: true });

      Object.assign(config, { RUN_ALLOW_PERSON_TOKENS: true });
      expect(await methodOf(c.owner, c.p1, dto.id)).toMatchObject({ id: 'token', runsRefused: false });
      Object.assign(config, { RUN_ALLOW_PERSON_TOKENS: false, NODE_ENV: 'test' });
      expect(await methodOf(c.owner, c.p1, dto.id)).toMatchObject({ id: 'token', runsRefused: false });
    } finally {
      Object.assign(config, before);
    }
  });

  it('is false for a method that is not a person credential, even when person tokens are refused', async () => {
    const c = await buildCast('cn-refuse-app');
    const config = t.app.get<Config>(CONFIG);
    const before = { ...config };
    Object.assign(config, { NODE_ENV: 'production', RUN_CREDENTIAL_BROKER: 'on', RUN_ALLOW_PERSON_TOKENS: false });
    try {
      const id = connectionOf(await connectApp(c.owner, c.p1));
      expect(await methodOf(c.owner, c.p1, id)).toMatchObject({ id: 'app', runsRefused: false });
    } finally {
      Object.assign(config, before);
    }
  });
});
