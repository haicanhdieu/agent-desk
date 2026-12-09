import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { connectionSecretName, webhookCheckWorkflowId, type InstalledProvider, type PluginHost } from '@agentdesk/core';
import type { BoardDto, ConnectionDto, ProviderDto, RepoDto } from '@agentdesk/contracts';
import { PLUGIN_HOST } from '../src/providers/plugin-host.module';
import { ProjectSchedules } from '../src/projects/project-schedules';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { fakeHooks, freshStateDir, installFakeToken, makeProject } from './helpers/fixtures';

const PLUGINS = 'github-code,github-board,fake-code,fake-board,fake-board-board';
type InstalledConnect = ReturnType<InstalledProvider['runtime']>['connect'];
const BOARD_FIELDS = {
  site: 'https://fake-board.example.test',
  email: 'kim@example.test',
  apiKey: 'fake-secret-board1',
};

let t: TestApp;
let host: PluginHost;
let orgId: string;
let admin: string;
let member: string;
let viewer: string;
let projectAdmin: string;

beforeAll(async () => {
  t = await createTestApp({
    env: { FAKE_STATE_DIR: freshStateDir(), PROVIDER_PLUGINS: PLUGINS },
    wideFakeRepos: true,
  });
  host = t.app.get<PluginHost>(PLUGIN_HOST);
  orgId = (await createOrg(t, 'Prov', 'prov')).id;
  admin = await inviteAndLogin(t, orgId, 'prov-admin', 'admin', { type: 'org' });
  member = await inviteAndLogin(t, orgId, 'prov-member', 'member', { type: 'org' });
  viewer = await inviteAndLogin(t, orgId, 'prov-viewer', 'viewer', { type: 'org' });
  const first = await connectRedirect(admin, 'fake', 'app', '2');
  const { projectId } = await makeProject(t, admin, first.id);
  projectAdmin = await inviteAndLogin(t, orgId, 'prov-padmin', 'admin', { type: 'project', projectIds: [projectId] });
});
afterAll(async () => {
  await t.close();
});

/** Raw SQL under the org's row-level security, as the app role. */
async function sql<R extends Record<string, unknown> = Record<string, unknown>>(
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

/** A project with no repository or board, to own a connection seeded straight into the table. */
async function ownerProject(name: string): Promise<string> {
  const rows = await sql<{ id: string }>(
    "insert into projects (org_id, name, repo_path) values ($1, $2, '') returning id",
    [orgId, name],
  );
  return rows[0]?.id ?? '';
}

const inject = (method: 'GET' | 'POST', url: string, cookie?: string, payload?: unknown) =>
  t.app.inject({ method, url, ...(cookie ? { headers: { cookie } } : {}), ...(payload ? { payload } : {}) });

const list = async (cookie: string, as = 'connections.list') =>
  expectContract(as, await inject('GET', '/api/connections', cookie)) as ConnectionDto[];

/** Installs through a redirect method and completes the callback as the provider would. Returns the connection. */
async function connectRedirect(
  cookie: string,
  provider: string,
  method?: string,
  account = '1',
): Promise<ConnectionDto> {
  const before = (await list(cookie)).map((c) => c.id);
  const res = await inject('POST', `/api/connections/${provider}/install`, cookie, method ? { method } : {});
  expect(res.statusCode, res.body).toBe(201);
  const url = new URL((expectContract('connections.install', res) as { url: string }).url);
  const state = url.searchParams.get('state') ?? '';
  const redirect = new URL(url.searchParams.get('redirect_uri') ?? '');
  const cb = await inject('GET', `${redirect.pathname}?state=${encodeURIComponent(state)}&account=${account}`, cookie);
  expect(cb.statusCode, cb.body).toBe(302);
  const after = await list(cookie);
  return after.find((c) => !before.includes(c.id)) ?? (after.at(-1) as ConnectionDto);
}

const connectBoard = (cookie: string, fields: Record<string, string> = BOARD_FIELDS) =>
  inject('POST', '/api/connections/fake-board', cookie, { method: 'key', fields });

describe('GET /api/providers', () => {
  it('lists the installed providers sorted by display name for any signed-in user', async () => {
    for (const cookie of [admin, member, viewer, projectAdmin]) {
      const res = await inject('GET', '/api/providers', cookie);
      const providers = expectContract('providers.list', res) as ProviderDto[];
      expect(providers.map((p) => p.displayName)).toEqual(['Fake', 'Fake Board', 'GitHub']);
    }
    const fake = ((await inject('GET', '/api/providers', admin)).json() as ProviderDto[]).find((p) => p.id === 'fake');
    expect(fake?.connect.map((m) => m.id)).toEqual(['app', 'token']);
  });

  it('is 401 without a session', async () => {
    expect((await inject('GET', '/api/providers')).statusCode).toBe(401);
  });

  it('never carries a plugin runtime, secret shape or other internals', async () => {
    const body = (await inject('GET', '/api/providers', admin)).body;
    expect(body).not.toContain('secretShapes');
    expect(body).not.toContain('contractVersion');
  });
});

describe('access to the new connection routes', () => {
  const someId = '11111111-1111-4111-8111-111111111111';
  const calls: [string, 'GET' | 'POST', string, unknown?][] = [
    ['install', 'POST', '/api/connections/fake/install', {}],
    ['connectForm', 'POST', '/api/connections/fake-board', { method: 'key', fields: BOARD_FIELDS }],
    ['reconnect', 'POST', `/api/connections/${someId}/reconnect`, {}],
    ['boards', 'GET', `/api/connections/${someId}/boards`],
  ];

  it.each(calls)(
    '%s: a member, a viewer and a project admin are refused with 403 before any id lookup',
    async (_n, method, url, body) => {
      for (const cookie of [member, viewer, projectAdmin]) {
        expect((await inject(method, url, cookie, body)).statusCode).toBe(403);
      }
    },
  );

  it('an org admin is allowed', async () => {
    expect((await inject('POST', '/api/connections/fake/install', admin, {})).statusCode).toBe(201);
    expect((await connectBoard(admin)).statusCode).toBe(201);
  });

  it("another org's admin gets 404 for this org's connection id, and sees none of its rows", async () => {
    const mine = await connectRedirect(admin, 'fake');
    const otherOrg = (await createOrg(t, 'Prov B', 'prov-b')).id;
    const other = await inviteAndLogin(t, otherOrg, 'prov-b-admin', 'admin', { type: 'org' });
    expect((await inject('POST', `/api/connections/${mine.id}/reconnect`, other, {})).statusCode).toBe(404);
    expect((await inject('GET', `/api/connections/${mine.id}/boards`, other)).statusCode).toBe(404);
    expect((await inject('GET', `/api/connections/${mine.id}/repos`, other)).statusCode).toBe(404);
    expect(await list(other)).toEqual([]);
  });

  it('an unknown provider is a 404 on install, form connect and sync', async () => {
    expect((await inject('POST', '/api/connections/nope/install', admin, {})).statusCode).toBe(404);
    expect((await inject('POST', '/api/connections/nope', admin, { method: 'key', fields: {} })).statusCode).toBe(404);
    expect((await inject('POST', '/api/connections/nope/sync', admin)).statusCode).toBe(404);
  });
});

describe('form connect', () => {
  it('stores the secret in the SecretStore and returns no secret field (BR-11)', async () => {
    const res = await connectBoard(admin);
    expect(res.statusCode, res.body).toBe(201);
    const dto = expectContract('connections.connectForm', res) as ConnectionDto;
    expect(res.body).not.toContain(BOARD_FIELDS.apiKey);
    expect(JSON.stringify(await list(admin))).not.toContain(BOARD_FIELDS.apiKey);
    expect(dto).toMatchObject({
      provider: 'fake-board',
      accountName: BOARD_FIELDS.email,
      health: 'working',
      capabilities: { code: false, board: true },
      method: { id: 'key', label: 'Use an API key' },
    });
    expect(await t.secrets.get(connectionSecretName(orgId, dto.id))).toEqual({ apiKey: BOARD_FIELDS.apiKey });
    expect(await host.webhookSecret(orgId, dto.id)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a missing declared field answers 400 with that field's error", async () => {
    const res = await connectBoard(admin, { site: BOARD_FIELDS.site, email: BOARD_FIELDS.email });
    expect(res.statusCode).toBe(400);
    const errors = (res.json() as { errors: { pointer: string; detail: string }[] }).errors;
    expect(errors.map((e) => e.pointer)).toEqual(['/fields/apiKey']);
    expect(errors[0]?.detail).toBeTruthy();
  });

  it('an empty required field, an unknown key and a non-https url field are each a 400 on that field', async () => {
    const pointers = async (fields: Record<string, string>) =>
      ((await connectBoard(admin, fields)).json() as { errors: { pointer: string }[] }).errors.map((e) => e.pointer);
    expect(await pointers({ ...BOARD_FIELDS, email: '  ' })).toEqual(['/fields/email']);
    expect(await pointers({ ...BOARD_FIELDS, extra: 'x' })).toEqual(['/fields/extra']);
    expect(await pointers({ ...BOARD_FIELDS, site: 'http://fake-board.example.test' })).toEqual(['/fields/site']);
    expect(await pointers({ ...BOARD_FIELDS, site: 'not a url' })).toEqual(['/fields/site']);
  });

  it("a method that is not a form method, or not the provider's, is a 400", async () => {
    expect((await inject('POST', '/api/connections/fake', admin, { method: 'app', fields: {} })).statusCode).toBe(400);
    expect((await inject('POST', '/api/connections/fake', admin, { method: 'nope', fields: {} })).statusCode).toBe(400);
  });

  it('install refuses a form method, and an unknown one, with 400', async () => {
    expect((await inject('POST', '/api/connections/fake/install', admin, { method: 'token' })).statusCode).toBe(400);
    expect((await inject('POST', '/api/connections/fake/install', admin, { method: 'nope' })).statusCode).toBe(400);
  });

  it('a provider that refuses the details is an error response, adds no row and stores no secret', async () => {
    const before = (await list(admin)).length;
    const names = t.secrets.names().length;
    const res = await connectBoard(admin, { ...BOARD_FIELDS, apiKey: 'refuse' });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.body).not.toContain('refuse');
    expect((await list(admin)).length).toBe(before);
    expect(t.secrets.names().length).toBe(names);
  });

  it('connecting the same account again refreshes the one row', async () => {
    const first = (await connectBoard(admin, { ...BOARD_FIELDS, email: 'twice@example.test' })).json() as ConnectionDto;
    const second = (
      await connectBoard(admin, { ...BOARD_FIELDS, email: 'twice@example.test', apiKey: 'fake-secret-board2' })
    ).json() as ConnectionDto;
    expect(second.id).toBe(first.id);
    expect(await t.secrets.get(connectionSecretName(orgId, first.id))).toEqual({ apiKey: 'fake-secret-board2' });
  });
});

describe('connecting registers no hook (BR-4)', () => {
  it('a token connect and an App-style redirect call neither registration method and record no hook', async () => {
    const connect = host.registry.get('fake')?.runtime().connect;
    if (!connect) throw new Error('fake plugin is not installed');
    const legacy = vi.fn<NonNullable<InstalledConnect['registerWebhook']>>().mockResolvedValue(undefined);
    connect.registerWebhook = legacy;
    const target = vi.spyOn(connect, 'registerWebhookTarget');
    try {
      const token = await installFakeToken(t, admin, 'nohook1');
      await connectRedirect(admin, 'fake', 'app', '7');
      expect(legacy).not.toHaveBeenCalled();
      expect(target).not.toHaveBeenCalled();
      expect(await fakeHooks(t, token.externalId)).toEqual([]);
      expect(await host.webhookSecret(orgId, token.id)).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      target.mockRestore();
      delete connect.registerWebhook;
    }
  });
});

describe('reconnect re-checks webhook targets (BR-5, BR-7)', () => {
  const targetsOf = async (connectionId: string) =>
    sql('select path, status from webhook_targets where connection_id = $1 order by path', [connectionId]);
  const reasonOf = async (connectionId: string) =>
    (await sql('select webhook_reason from connections where id = $1', [connectionId]))[0]?.['webhook_reason'] ?? null;
  const seedTargets = async (connectionId: string) => {
    for (const path of ['dev/a', 'dev/b']) {
      await sql(
        "insert into webhook_targets (org_id, connection_id, path, status, reason) values ($1, $2, $3, 'failed', 'no_permission')",
        [orgId, connectionId, path],
      );
    }
    await sql("update connections set webhook_reason = 'secret_missing' where id = $1", [connectionId]);
  };
  const reconnectToken = (id: string, label: string) =>
    inject('POST', `/api/connections/${id}/reconnect`, admin, {
      method: 'token',
      fields: { token: `fake-secret-${label}` },
    });

  it('deletes the connection targets and its reason, then starts the webhook-check workflow and registers nothing inline', async () => {
    const conn = await installFakeToken(t, admin, 'recon-wh1');
    await seedTargets(conn.id);
    const connect = host.registry.get('fake')?.runtime().connect;
    if (!connect) throw new Error('fake plugin is not installed');
    const target = vi.spyOn(connect, 'registerWebhookTarget');
    t.temporal.reset();
    try {
      const res = await reconnectToken(conn.id, 'recon-wh1');
      expect(res.statusCode, res.body).toBeLessThan(300);
      expect(await targetsOf(conn.id)).toEqual([]);
      expect(await reasonOf(conn.id)).toBeNull();
      const starts = t.temporal.callsOfKind('start').filter((c) => c.workflowId === webhookCheckWorkflowId(conn.id));
      expect(starts).toHaveLength(1);
      expect(starts[0]?.args[1]).toMatchObject({ args: [{ orgId, connectionId: conn.id }] });
      expect(target).not.toHaveBeenCalled();
      expect(await fakeHooks(t, conn.externalId)).toEqual([]);
    } finally {
      target.mockRestore();
    }
  });

  it('a second reconnect starts the same workflow id again, so a running check is replaced', async () => {
    const conn = await installFakeToken(t, admin, 'recon-wh2');
    const schedules = t.app.get(ProjectSchedules);
    const start = vi.spyOn(schedules, 'startWebhookCheck');
    try {
      await reconnectToken(conn.id, 'recon-wh2');
      await reconnectToken(conn.id, 'recon-wh2');
      expect(start.mock.calls).toEqual([
        [orgId, conn.id],
        [orgId, conn.id],
      ]);
    } finally {
      start.mockRestore();
    }
  });

  it('a first connect starts no webhook check', async () => {
    t.temporal.reset();
    await installFakeToken(t, admin, 'recon-wh3');
    expect(t.temporal.callsOfKind('start').filter((c) => c.workflowId?.startsWith('webhook-check-'))).toEqual([]);
  });

  it('a reconnect clears the connection-wide skip, so Webhook is offered again', async () => {
    const conn = await installFakeToken(t, admin, 'recon-wh4');
    await sql("update connections set webhook_reason = 'secret_missing' where id = $1", [conn.id]);
    expect((await list(admin)).find((c) => c.id === conn.id)?.webhook).toEqual({
      delivery: 'per_target',
      available: false,
      reason: 'secret_missing',
    });
    await reconnectToken(conn.id, 'recon-wh4');
    expect((await list(admin)).find((c) => c.id === conn.id)?.webhook).toEqual({
      delivery: 'per_target',
      available: true,
      reason: null,
    });
  });

  it('a failed check start is logged by name and the reconnect still succeeds', async () => {
    const conn = await installFakeToken(t, admin, 'recon-wh5');
    const schedules = t.app.get(ProjectSchedules);
    const start = vi.spyOn(schedules, 'startWebhookCheck').mockRejectedValue(new Error('temporal down'));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const res = await reconnectToken(conn.id, 'recon-wh5');
      expect(res.statusCode, res.body).toBeLessThan(300);
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('webhook check start failed');
    } finally {
      start.mockRestore();
      warn.mockRestore();
    }
  });
});

describe('reconnect repairs a legacy connection in place', () => {
  const rowOf = async (id: string) =>
    (
      await sql<{ config: Record<string, unknown>; external_id: string; account_name: string; status: string }>(
        'select config, external_id, account_name, status from connections where id = $1',
        [id],
      )
    )[0];
  const dropMethod = (id: string) =>
    sql(`update connections set config = (config - 'method') || '{"keep":"me"}' where id = $1`, [id]);
  const reconnect = (id: string, body: unknown, cookie = admin) =>
    inject('POST', `/api/connections/${id}/reconnect`, cookie, body);

  it('stores the confirmed method, keeps the rest, rechecks webhooks and answers connected', async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '41');
    await dropMethod(conn.id);
    await sql("update connections set webhook_reason = 'secret_missing' where id = $1", [conn.id]);
    const before = await rowOf(conn.id);
    const secret = await host.webhookSecret(orgId, conn.id);
    const legacy = (await list(admin)).find((c) => c.id === conn.id);
    expect(legacy?.method).toBeNull();
    expect(legacy?.webhook).toMatchObject({ available: false });
    t.temporal.reset();

    const res = await reconnect(conn.id, { method: 'app' });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const body = expectContract('connections.reconnect', res) as { kind: string; connection: ConnectionDto };
    expect(body.kind).toBe('connected');
    expect(body.connection.id).toBe(conn.id);
    expect(body.connection.method?.id).toBe('app');
    expect(body.connection.webhook).toEqual({ delivery: 'app_level', available: true, reason: null });

    const after = await rowOf(conn.id);
    expect(after?.config).toEqual({ ...before?.config, method: 'app' });
    expect(after?.config['keep']).toBe('me');
    expect(after?.external_id).toBe(before?.external_id);
    expect(after?.account_name).toBe(before?.account_name);
    expect(after?.status).toBe(before?.status);
    expect(await host.webhookSecret(orgId, conn.id)).toBe(secret);
    expect(
      t.temporal.callsOfKind('start').filter((c) => c.workflowId === webhookCheckWorkflowId(conn.id)),
    ).toHaveLength(1);
  });

  it.each(['revoked', 'suspended'])('a %s legacy connection gets a redirect and is left alone', async (status) => {
    const conn = await connectRedirect(admin, 'fake', 'app', `46${status.length}`);
    await dropMethod(conn.id);
    await sql('update connections set status = $2 where id = $1', [conn.id, status]);
    const before = await rowOf(conn.id);
    const res = await reconnect(conn.id, { method: 'app' });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(expectContract('connections.reconnect', res)).toMatchObject({ kind: 'redirect' });
    expect(await rowOf(conn.id)).toEqual(before);
  });

  it('a connection with a stored method still gets a redirect', async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '42');
    const res = await reconnect(conn.id, { method: 'app' });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(expectContract('connections.reconnect', res)).toMatchObject({ kind: 'redirect' });
  });

  it('a legacy connection whose plugin refuses the method still gets a redirect and is left alone', async () => {
    const conn = await installFakeToken(t, admin, 'recon-legacy1');
    await dropMethod(conn.id);
    const before = await rowOf(conn.id);
    const res = await reconnect(conn.id, { method: 'app' });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(expectContract('connections.reconnect', res)).toMatchObject({ kind: 'redirect' });
    expect(await rowOf(conn.id)).toEqual(before);
  });

  it('a form reconnect of a legacy token connection still completes the new token and refuses another account', async () => {
    const conn = await installFakeToken(t, admin, 'recon-legacy2');
    await dropMethod(conn.id);
    const connect = host.registry.get('fake')?.runtime().connect;
    if (!connect) throw new Error('fake plugin is not installed');
    const confirm = vi.spyOn(connect, 'confirmMethod');
    const complete = vi.spyOn(connect, 'completeConnect');
    try {
      const same = await reconnect(conn.id, { method: 'token', fields: { token: 'fake-secret-recon-legacy2' } });
      expect(same.statusCode, same.body).toBeLessThan(300);
      expect(expectContract('connections.reconnect', same)).toMatchObject({ kind: 'connected' });
      expect(complete).toHaveBeenCalledTimes(1);
      expect(confirm).not.toHaveBeenCalled();
      expect((await rowOf(conn.id))?.config['method']).toBe('token');

      await dropMethod(conn.id);
      const other = await reconnect(conn.id, { method: 'token', fields: { token: 'fake-secret-someone-else' } });
      expect(other.statusCode, other.body).toBe(409);
      expect(other.body).toContain('The details belong to a different account');
      expect((await rowOf(conn.id))?.config['method']).toBeUndefined();
    } finally {
      confirm.mockRestore();
      complete.mockRestore();
    }
  });

  it('a row that got a method while the plugin was asked is not overwritten, gets a redirect and no check starts', async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '44');
    await dropMethod(conn.id);
    const connect = host.registry.get('fake')?.runtime().connect;
    if (!connect) throw new Error('fake plugin is not installed');
    const confirm = vi.spyOn(connect, 'confirmMethod').mockImplementation(async () => {
      await sql(`update connections set config = config || '{"method":"token"}' where id = $1`, [conn.id]);
      return true;
    });
    t.temporal.reset();
    try {
      const res = await reconnect(conn.id, { method: 'app' });
      expect(res.statusCode, res.body).toBeLessThan(300);
      expect(expectContract('connections.reconnect', res)).toMatchObject({ kind: 'redirect' });
      expect((await rowOf(conn.id))?.config['method']).toBe('token');
      expect(t.temporal.callsOfKind('start').filter((c) => c.workflowId === webhookCheckWorkflowId(conn.id))).toEqual(
        [],
      );
    } finally {
      confirm.mockRestore();
    }
  });

  it('a credential read that throws does not turn the redirect into a 500 and logs only the name and id', async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '45');
    await dropMethod(conn.id);
    const connect = host.registry.get('fake')?.runtime().connect;
    if (!connect) throw new Error('fake plugin is not installed');
    const confirm = vi.spyOn(connect, 'confirmMethod').mockRejectedValue(new Error('decrypt failed s3cret'));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const res = await reconnect(conn.id, { method: 'app' });
      expect(res.statusCode, res.body).toBeLessThan(300);
      expect(expectContract('connections.reconnect', res)).toMatchObject({ kind: 'redirect' });
      const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain(conn.id);
      expect(logged).not.toContain('s3cret');
      expect((await rowOf(conn.id))?.config['method']).toBeUndefined();
    } finally {
      confirm.mockRestore();
      warn.mockRestore();
    }
  });

  it("another org's admin gets 404 and the row is not repaired", async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '43');
    await dropMethod(conn.id);
    const otherOrg = (await createOrg(t, 'Prov Legacy', 'prov-legacy')).id;
    const other = await inviteAndLogin(t, otherOrg, 'prov-legacy-admin', 'admin', { type: 'org' });
    expect((await reconnect(conn.id, { method: 'app' }, other)).statusCode).toBe(404);
    expect((await rowOf(conn.id))?.config['method']).toBeUndefined();
  });
});

describe('webhook availability on connection DTOs (BR-29, BR-30)', () => {
  const webhookOf = async (id: string) => (await list(admin)).find((c) => c.id === id)?.webhook;

  it('an App-style connection is app_level and available when the deployment is ready', async () => {
    const app = await connectRedirect(admin, 'fake', 'app', '31');
    expect(await webhookOf(app.id)).toEqual({ delivery: 'app_level', available: true, reason: null });
  });

  it('a token connection is per_target; a connection reason makes it unavailable with that reason', async () => {
    const conn = await installFakeToken(t, admin, 'avail1');
    expect(await webhookOf(conn.id)).toEqual({ delivery: 'per_target', available: true, reason: null });
    await sql("update connections set webhook_reason = 'secret_missing' where id = $1", [conn.id]);
    expect(await webhookOf(conn.id)).toEqual({ delivery: 'per_target', available: false, reason: 'secret_missing' });
  });

  it('a connection that cannot deliver webhooks says none', async () => {
    // The fake board now carries webhook targets, so a connection with no known connect method stands for "cannot".
    const id = (
      await sql<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
         values ($1, 'github', '{"code":true,"board":true}', 'no-hook-1', 'no-hook', $2) returning id`,
        [orgId, await ownerProject('no-hook-1')],
      )
    )[0]?.id;
    expect(await webhookOf(id ?? '')).toEqual({ delivery: 'none', available: false, reason: null });
  });

  it('/repos: a failed target keeps Webhook in triggerModes with its reason; other repositories have none', async () => {
    const conn = await installFakeToken(t, admin, 'avail2');
    const before = expectContract(
      'connections.repos',
      await inject('GET', `/api/connections/${conn.id}/repos`, admin),
    ) as RepoDto[];
    const failed = before[0]?.repoPath ?? '';
    await sql(
      "insert into webhook_targets (org_id, connection_id, path, status, reason) values ($1, $2, $3, 'failed', 'no_permission')",
      [orgId, conn.id, failed],
    );
    const repos = expectContract(
      'connections.repos',
      await inject('GET', `/api/connections/${conn.id}/repos`, admin),
    ) as RepoDto[];
    expect(repos.find((r) => r.repoPath === failed)).toMatchObject({
      triggerModes: ['webhook', 'polling'],
      webhookReason: 'no_permission',
    });
    for (const r of repos.filter((x) => x.repoPath !== failed)) {
      expect(r).toMatchObject({ triggerModes: ['webhook', 'polling'], webhookReason: null });
    }
  });

  it('/repos: a connection reason leaves only Polling for every repository', async () => {
    const conn = await installFakeToken(t, admin, 'avail3');
    await sql("update connections set webhook_reason = 'secret_missing' where id = $1", [conn.id]);
    const repos = expectContract(
      'connections.repos',
      await inject('GET', `/api/connections/${conn.id}/repos`, admin),
    ) as RepoDto[];
    expect(repos.length).toBeGreaterThan(0);
    for (const r of repos) expect(r).toMatchObject({ triggerModes: ['polling'], webhookReason: 'secret_missing' });
  });

  it('/boards: a connection reason secret_missing leaves only Polling with that reason', async () => {
    const conn = await installFakeToken(t, admin, 'avail4');
    await sql("update connections set webhook_reason = 'secret_missing' where id = $1", [conn.id]);
    const boards = expectContract(
      'connections.boards',
      await inject('GET', `/api/connections/${conn.id}/boards`, admin),
    ) as BoardDto[];
    expect(boards.length).toBeGreaterThan(0);
    for (const b of boards) expect(b).toMatchObject({ triggerModes: ['polling'], webhookReason: 'secret_missing' });
  });

  it("another org's admin cannot read this connection's modes (404)", async () => {
    const conn = await installFakeToken(t, admin, 'avail5');
    const otherOrg = (await createOrg(t, 'Prov C', 'prov-c')).id;
    const other = await inviteAndLogin(t, otherOrg, 'prov-c-admin', 'admin', { type: 'org' });
    expect((await inject('GET', `/api/connections/${conn.id}/repos`, other)).statusCode).toBe(404);
    expect((await inject('GET', `/api/connections/${conn.id}/boards`, other)).statusCode).toBe(404);
  });
});

describe('GET /api/providers tips (BR-30)', () => {
  it("returns each installed plugin's webhookTip and docsUrl", async () => {
    const res = await inject('GET', '/api/providers', admin);
    const providers = expectContract('providers.list', res) as ProviderDto[];
    const fake = providers.find((p) => p.id === 'fake');
    expect(fake?.webhookTip).toBe(host.registry.get('fake')?.manifest.webhookTip);
    expect(fake?.docsUrl).toBe(host.registry.get('fake')?.manifest.docsUrl);
    const github = providers.find((p) => p.id === 'github');
    expect(github?.webhookTip).toBe(host.registry.get('github')?.manifest.webhookTip);
    expect(github?.docsUrl).toMatch(/^https:\/\//);
  });
});

describe('connection list', () => {
  it('an app connection shows no actingAs', async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '4');
    expect(conn.actingAs).toBeNull();
    expect(conn.method?.id).toBe('app');
  });

  it('the person connect method no longer exists (BR-28): install with it is a 400 and adds no row', async () => {
    const before = (await list(admin)).length;
    const res = await inject('POST', '/api/connections/fake/install', admin, { method: 'person' });
    expect(res.statusCode, res.body).toBe(400);
    expect(await list(admin)).toHaveLength(before);
  });

  it('suspended lists as needs_reconnect', async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '5');
    await sql("update connections set status = 'suspended' where id = $1", [conn.id]);
    expect((await list(admin)).find((c) => c.id === conn.id)).toMatchObject({
      status: 'suspended',
      health: 'needs_reconnect',
    });
  });

  it('a connection whose plugin is not installed lists as unavailable and is not deleted (BR-6)', async () => {
    const id = (
      await sql<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
         values ($1, 'gitlab', '{"code":true,"board":true}', 'gl-1', 'gitlab-co', $2) returning id`,
        [orgId, await ownerProject('gl-1')],
      )
    )[0]?.id;
    const listed = (await list(admin)).find((c) => c.id === id);
    expect(listed).toMatchObject({ health: 'unavailable', capabilities: { code: false, board: false }, method: null });
    expect(await sql('select 1 from connections where id = $1', [id])).toHaveLength(1);
    expect((await inject('GET', `/api/connections/${id}/boards`, admin)).statusCode).toBe(409);
  });

  it('an existing App connection with no secret still lists working (BR-28)', async () => {
    const id = (
      await sql<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
         values ($1, 'github', '{"code":true,"board":true}', '4242', 'old-app', $2) returning id`,
        [orgId, await ownerProject('4242')],
      )
    )[0]?.id;
    expect(await t.secrets.get(connectionSecretName(orgId, id ?? ''))).toBeNull();
    expect((await list(admin)).find((c) => c.id === id)).toMatchObject({
      health: 'working',
      method: null,
      actingAs: null,
    });
  });

  it('capabilities are limited to what the installed plugin serves', async () => {
    const id = (
      await sql<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
         values ($1, 'fake-board', '{"code":true,"board":true}', 'fb-extra', 'extra', $2) returning id`,
        [orgId, await ownerProject('fb-extra')],
      )
    )[0]?.id;
    expect((await list(admin)).find((c) => c.id === id)).toMatchObject({
      capabilities: { code: false, board: true },
      health: 'unavailable',
    });
  });
});

describe('reconnect (BR-5)', () => {
  it('keeps the row id and health becomes working again after a form reconnect', async () => {
    const conn = (await connectBoard(admin, { ...BOARD_FIELDS, email: 'recon@example.test' })).json() as ConnectionDto;
    await sql("update connections set status = 'revoked' where id = $1", [conn.id]);
    expect((await list(admin)).find((c) => c.id === conn.id)?.health).toBe('needs_reconnect');

    const res = await inject('POST', `/api/connections/${conn.id}/reconnect`, admin, {
      method: 'key',
      fields: { ...BOARD_FIELDS, email: 'recon@example.test', apiKey: 'fake-secret-board9' },
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const out = expectContract('connections.reconnect', res) as { kind: string; connection?: ConnectionDto };
    expect(out.kind).toBe('connected');
    expect(out.connection).toMatchObject({ id: conn.id, health: 'working', status: 'active' });
    expect(res.body).not.toContain('fake-secret-board9');
    expect(await t.secrets.get(connectionSecretName(orgId, conn.id))).toEqual({ apiKey: 'fake-secret-board9' });
    expect((await list(admin)).filter((c) => c.id === conn.id)).toHaveLength(1);
  });

  it('a form reconnect defaults to the method the connection was made with, and a missing field is a 400', async () => {
    const conn = (await connectBoard(admin, { ...BOARD_FIELDS, email: 'recon2@example.test' })).json() as ConnectionDto;
    const res = await inject('POST', `/api/connections/${conn.id}/reconnect`, admin, {
      fields: { site: BOARD_FIELDS.site },
    });
    expect(res.statusCode).toBe(400);
  });

  it('a redirect reconnect answers a redirect and completing it updates the same row', async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '6');
    await sql("update connections set status = 'revoked' where id = $1", [conn.id]);
    const res = await inject('POST', `/api/connections/${conn.id}/reconnect`, admin, {});
    const out = expectContract('connections.reconnect', res) as { kind: string; url: string };
    expect(out.kind).toBe('redirect');
    const url = new URL(out.url);
    const cb = await inject(
      'GET',
      `${new URL(url.searchParams.get('redirect_uri') ?? '').pathname}?state=${encodeURIComponent(url.searchParams.get('state') ?? '')}&account=6`,
      admin,
    );
    expect(cb.statusCode).toBe(302);
    const rows = (await list(admin)).filter((c) => c.provider === 'fake' && c.accountName === 'Fake account 6');
    expect(rows.map((c) => [c.id, c.health])).toEqual([[conn.id, 'working']]);
  });

  it('a redirect that comes back as a different account is refused and changes nothing', async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '8');
    const res = await inject('POST', `/api/connections/${conn.id}/reconnect`, admin, {});
    const url = new URL((res.json() as { url: string }).url);
    const cb = await inject(
      'GET',
      `${new URL(url.searchParams.get('redirect_uri') ?? '').pathname}?state=${encodeURIComponent(url.searchParams.get('state') ?? '')}&account=9`,
      admin,
    );
    expect(cb.statusCode).toBe(302);
    expect(String(cb.headers['location'])).toContain('/settings/connections?connectError=fake');
    expect((await list(admin)).find((c) => c.id === conn.id)?.accountName).toBe('Fake account 8');
    expect((await list(admin)).some((c) => c.accountName === 'Fake account 9')).toBe(false);
  });
});

describe('boards and repos', () => {
  it('lists the boards and repositories the connection reaches, through its plugin', async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '10');
    const boards = expectContract(
      'connections.boards',
      await inject('GET', `/api/connections/${conn.id}/boards`, admin),
    );
    expect((boards as { path: string }[]).length).toBeGreaterThan(0);
    const repos = expectContract('connections.repos', await inject('GET', `/api/connections/${conn.id}/repos`, admin));
    expect((repos as { repoPath: string }[]).length).toBeGreaterThan(0);
  });
});

describe('sync', () => {
  it('needs connection:create at org level and answers the org connections (no sign-in token)', async () => {
    for (const cookie of [member, viewer, projectAdmin]) {
      expect((await inject('POST', '/api/connections/fake/sync', cookie)).statusCode).toBe(403);
    }
    const res = await inject('POST', '/api/connections/fake/sync', admin);
    expect(res.statusCode).toBe(201);
    expect((expectContract('connections.sync', res) as ConnectionDto[]).length).toBe((await list(admin)).length);
  });
});
