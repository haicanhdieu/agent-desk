import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { connectionSecretName, type InstalledProvider, type PluginHost } from '@agentdesk/core';
import type { ConnectionDto, ProviderDto } from '@agentdesk/contracts';
import { PLUGIN_HOST } from '../src/providers/plugin-host.module';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { freshStateDir, makeProject, wideFakeRepos } from './helpers/fixtures';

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
    wrapAdapters: wideFakeRepos,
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
    expect(fake?.connect.map((m) => m.id)).toEqual(['app', 'token', 'person']);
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

describe('webhook registration on connect', () => {
  it('registers the per-connection url with a fresh secret for a form connection, and an App-style redirect does not', async () => {
    const connect = host.registry.get('fake')?.runtime().connect;
    if (!connect) throw new Error('fake plugin is not installed');
    const register = vi.fn<NonNullable<InstalledConnect['registerWebhook']>>().mockResolvedValue(undefined);
    connect.registerWebhook = register;
    try {
      const res = await inject('POST', '/api/connections/fake', admin, {
        method: 'token',
        fields: { token: 'fake-secret-tok1' },
      });
      expect(res.statusCode, res.body).toBe(201);
      const dto = res.json() as ConnectionDto;
      expect(register).toHaveBeenCalledTimes(1);
      const [ctx, input] = register.mock.calls[0] ?? [];
      expect(input?.url).toBe(`${t.config.PUBLIC_ORIGIN}/webhooks/fake/${orgId}/${dto.id}`);
      expect(input?.secret).toBe(await host.webhookSecret(orgId, dto.id));
      expect(ctx?.connectionId).toBe(dto.id);

      await connectRedirect(admin, 'fake', 'app', '7');
      expect(register).toHaveBeenCalledTimes(1);
    } finally {
      delete connect.registerWebhook;
    }
  });

  it('a registration failure is logged by code and the connection still works', async () => {
    const connect = host.registry.get('fake')?.runtime().connect;
    if (!connect) throw new Error('fake plugin is not installed');
    connect.registerWebhook = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('unavailable'), { code: 'unavailable' }));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const res = await inject('POST', '/api/connections/fake', admin, {
        method: 'token',
        fields: { token: 'fake-secret-tok2' },
      });
      expect(res.statusCode, res.body).toBe(201);
      expect((res.json() as ConnectionDto).health).toBe('working');
      const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('webhook registration failed');
      expect(logged).toContain('code=unavailable');
      expect(logged).not.toContain('fake-secret-tok2');
    } finally {
      warn.mockRestore();
      delete connect.registerWebhook;
    }
  });
});

describe('connection list', () => {
  it('person connect shows actingAs and who connected it', async () => {
    const conn = await connectRedirect(admin, 'fake', 'person', '3');
    expect(conn).toMatchObject({ actingAs: 'e2e-3', method: { id: 'person' }, health: 'working', status: 'active' });
    expect(conn.connectedBy).toBeTruthy();
  });

  it('an app connection shows no actingAs', async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '4');
    expect(conn.actingAs).toBeNull();
    expect(conn.method?.id).toBe('app');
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
        `insert into connections (org_id, provider, capabilities, external_id, account_name)
         values ($1, 'gitlab', '{"code":true,"board":true}', 'gl-1', 'gitlab-co') returning id`,
        [orgId],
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
        `insert into connections (org_id, provider, capabilities, external_id, account_name)
         values ($1, 'github', '{"code":true,"board":true}', '4242', 'old-app') returning id`,
        [orgId],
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
        `insert into connections (org_id, provider, capabilities, external_id, account_name)
         values ($1, 'fake-board', '{"code":true,"board":true}', 'fb-extra', 'extra') returning id`,
        [orgId],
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
