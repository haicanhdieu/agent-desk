import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectionSecretName, type InstalledProvider, type PluginHost } from '@agentdesk/core';
import type {
  AvailablePluginsDto,
  BoardDto,
  ConnectionDto,
  LoginPluginDto,
  ProjectConnectionItemDto,
  ProviderDto,
  RepoDto,
} from '@agentdesk/contracts';
import { CONFIG, type Config } from '../src/config/config.module';
import { PLUGIN_HOST } from '../src/providers/plugin-host.module';
import { createTestApp, type TestApp } from './helpers/app';
import { asPlatformAdmin, createOrg, inviteAndLogin } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { fakeHooks, freshStateDir } from './helpers/fixtures';

const PLUGINS =
  'github-code,github-board,fake-code,fake-board,fake-board-board,trello-board,claude-agent,codex-agent,opencode-agent';
type InstalledConnect = ReturnType<InstalledProvider['runtime']>['connect'];
/** What the fake App method asks for before it starts: sent with every redirect request to the fake plugin. */
const APP = { appId: '123', privateKey: '-----BEGIN PRIVATE KEY-----\nMIIfake\n-----END PRIVATE KEY-----' };
const BOARD_FIELDS = {
  site: 'https://fake-board.example.test',
  email: 'kim@example.test',
  apiKey: 'fake-secret-board1',
  apiSecret: 'fake-secret-bsecret1',
};

let t: TestApp;
let host: PluginHost;
let orgId: string;
let admin: string;
let member: string;
let viewer: string;
let projectAdmin: string;
/** The project the connections of these tests belong to, and a second one (the project admin has no grant there). */
let p1: string;
let p2: string;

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
  p1 = await newProject('Prov one');
  p2 = await newProject('Prov two');
  projectAdmin = await inviteAndLogin(t, orgId, 'prov-padmin', 'admin', { type: 'project', projectIds: [p1] });
  await connectRedirect(admin, 'fake', 'app', '2');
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

const inject = (method: 'GET' | 'POST' | 'PUT', url: string, cookie?: string, payload?: unknown) =>
  t.app.inject({ method, url, ...(cookie ? { headers: { cookie } } : {}), ...(payload ? { payload } : {}) });

/** A project made by name through the API, as an org admin. */
async function newProject(name: string): Promise<string> {
  const res = await t.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { cookie: admin },
    payload: { name },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { id: string }).id;
}

const connectionsUrl = (projectId = p1) => `/api/projects/${projectId}/connections`;
const requestsUrl = (projectId = p1) => `/api/projects/${projectId}/connection-requests`;

const list = async (cookie: string, projectId = p1) =>
  expectContract(
    'projectConnections.list',
    await inject('GET', connectionsUrl(projectId), cookie),
  ) as ProjectConnectionItemDto[];

/** Installs through a redirect method and completes the callback as the provider would. Returns the connection. */
async function connectRedirect(
  cookie: string,
  provider: string,
  method?: string,
  account = '1',
  projectId = p1,
): Promise<ConnectionDto> {
  const before = (await list(cookie, projectId)).map((c) => c.id);
  const res = await inject('POST', requestsUrl(projectId), cookie, {
    provider,
    ...(method ? { method } : {}),
    ...(provider === 'fake' ? { setup: APP } : {}),
  });
  expect(res.statusCode, res.body).toBe(201);
  const url = new URL((expectContract('projectConnections.requestsCreate', res) as { url: string }).url);
  const state = url.searchParams.get('state') ?? '';
  const redirect = new URL(url.searchParams.get('redirect_uri') ?? '');
  const cb = await inject('GET', `${redirect.pathname}?state=${encodeURIComponent(state)}&account=${account}`, cookie);
  expect(cb.statusCode, cb.body).toBe(302);
  const after = await list(cookie, projectId);
  return after.find((c) => !before.includes(c.id)) ?? (after.at(-1) as ConnectionDto);
}

const connectBoard = (cookie: string, fields: Record<string, string> = BOARD_FIELDS, projectId = p1) =>
  inject('POST', connectionsUrl(projectId), cookie, { provider: 'fake-board', method: 'key', fields });

/** Connects the fake code plugin with a pasted token, as an admin of the project. */
async function connectToken(label: string, projectId = p1): Promise<{ id: string; externalId: string }> {
  const token = `fake-secret-${label}`;
  const res = await inject('POST', connectionsUrl(projectId), admin, {
    provider: 'fake',
    method: 'token',
    fields: { token },
  });
  expect(res.statusCode, res.body).toBe(201);
  const externalId = `fake-token-${createHash('sha1').update(token).digest('hex').slice(0, 8)}`;
  return { id: (res.json() as ConnectionDto).id, externalId };
}

describe('GET /api/providers', () => {
  it('lists the installed providers sorted by display name for any signed-in user', async () => {
    for (const cookie of [admin, member, viewer, projectAdmin]) {
      const res = await inject('GET', '/api/providers', cookie);
      const providers = expectContract('providers.list', res) as ProviderDto[];
      expect(providers.map((p) => p.displayName)).toEqual(['Fake', 'Fake Board', 'GitHub', 'Trello']);
    }
    const fake = ((await inject('GET', '/api/providers', admin)).json() as ProviderDto[]).find((p) => p.id === 'fake');
    expect(fake?.connect.map((m) => m.id)).toEqual(['app', 'token']);
  });

  it('gives a method that asks for an allowed origin the origin of PUBLIC_ORIGIN', async () => {
    const providers = (await inject('GET', '/api/providers', admin)).json() as ProviderDto[];
    const method = providers.find((p) => p.id === 'trello')?.connect.find((m) => m.kind === 'form');
    const origin = new URL(t.app.get<Config>(CONFIG).PUBLIC_ORIGIN).origin;
    expect(method?.kind === 'form' ? method.origin?.value : undefined).toBe(origin);
  });

  it('lists connect methods with no runsRefused field in production', async () => {
    const config = t.app.get<Config>(CONFIG);
    const before = { ...config };
    Object.assign(config, { NODE_ENV: 'production', RUN_CREDENTIAL_BROKER: 'on' });
    try {
      const res = await inject('GET', '/api/providers', admin);
      expect(res.statusCode, res.body).toBe(200);
      const fake = (res.json() as ProviderDto[]).find((p) => p.id === 'fake');
      expect(fake?.connect.map((m) => m.id)).toEqual(['app', 'token']);
      expect(res.body).not.toContain('runsRefused');
    } finally {
      Object.assign(config, before);
    }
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

describe('access to the project connection routes', () => {
  const someId = '11111111-1111-4111-8111-111111111111';
  const calls: [string, 'GET' | 'POST' | 'PUT', (projectId: string) => string, unknown?][] = [
    ['requestsCreate', 'POST', requestsUrl, { provider: 'fake' }],
    ['requestsGet', 'GET', (p) => `${requestsUrl(p)}/${someId}`],
    ['requestCompletionsCreate', 'POST', (p) => `${requestsUrl(p)}/${someId}/completion`, { accountId: '1' }],
    ['connect', 'POST', connectionsUrl, { provider: 'fake-board', method: 'key', fields: BOARD_FIELDS }],
    [
      'credentialUpdate',
      'PUT',
      (p) => `${connectionsUrl(p)}/${someId}/credential`,
      { method: 'token', fields: { token: 'fake-secret-x' } },
    ],
    ['boards', 'GET', (p) => `${connectionsUrl(p)}/${someId}/boards`],
  ];

  it.each(calls)(
    '%s: a member and a viewer are refused with 403 before any id lookup',
    async (_n, method, url, body) => {
      for (const cookie of [member, viewer]) {
        expect((await inject(method, url(p1), cookie, body)).statusCode).toBe(403);
      }
    },
  );

  it.each(calls)('%s: an admin of P1 gets 404 on P2', async (_n, method, url, body) => {
    expect((await inject(method, url(p2), projectAdmin, body)).statusCode).toBe(404);
  });

  it('an org admin and the admin of the project are allowed', async () => {
    expect((await inject('POST', requestsUrl(p1), admin, { provider: 'fake', setup: APP })).statusCode).toBe(201);
    expect((await connectBoard(admin)).statusCode).toBe(201);
    expect((await inject('POST', requestsUrl(p1), projectAdmin, { provider: 'fake', setup: APP })).statusCode).toBe(
      201,
    );
    expect((await connectBoard(projectAdmin, { ...BOARD_FIELDS, email: 'padmin@example.test' })).statusCode).toBe(201);
  });

  it("another org's admin gets 404 for this org's project and connection, and sees none of its rows", async () => {
    const mine = await connectRedirect(admin, 'fake');
    const otherOrg = (await createOrg(t, 'Prov B', 'prov-b')).id;
    const other = await inviteAndLogin(t, otherOrg, 'prov-b-admin', 'admin', { type: 'org' });
    expect((await inject('GET', connectionsUrl(p1), other)).statusCode).toBe(404);
    expect((await inject('POST', requestsUrl(p1), other, { provider: 'fake', connectionId: mine.id })).statusCode).toBe(
      404,
    );
    expect((await inject('GET', `${connectionsUrl(p1)}/${mine.id}/boards`, other)).statusCode).toBe(404);
    expect((await inject('GET', `${connectionsUrl(p1)}/${mine.id}/repos`, other)).statusCode).toBe(404);
  });

  it('an unknown provider is a 404 on a request and on a form connect', async () => {
    expect((await inject('POST', requestsUrl(p1), admin, { provider: 'nope' })).statusCode).toBe(404);
    expect(
      (await inject('POST', connectionsUrl(p1), admin, { provider: 'nope', method: 'key', fields: {} })).statusCode,
    ).toBe(404);
  });
});

describe('form connect', () => {
  it('stores the secret in the SecretStore and returns no secret field (BR-11)', async () => {
    const res = await connectBoard(admin);
    expect(res.statusCode, res.body).toBe(201);
    const dto = expectContract('projectConnections.connect', res) as ConnectionDto;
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
    // The signing secret the form carries is the webhook secret; no webhook is created at the provider.
    expect(await host.webhookSecret(orgId, dto.id)).toBe(BOARD_FIELDS.apiSecret);
  });

  it("a missing declared field answers 400 with that field's error", async () => {
    const res = await connectBoard(admin, {
      site: BOARD_FIELDS.site,
      email: BOARD_FIELDS.email,
      apiSecret: BOARD_FIELDS.apiSecret,
    });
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
    expect(
      (await inject('POST', connectionsUrl(), admin, { provider: 'fake', method: 'app', fields: {} })).statusCode,
    ).toBe(400);
    expect(
      (await inject('POST', connectionsUrl(), admin, { provider: 'fake', method: 'nope', fields: {} })).statusCode,
    ).toBe(400);
  });

  it('a request refuses a form method, and an unknown one, with 400', async () => {
    expect((await inject('POST', requestsUrl(), admin, { provider: 'fake', method: 'token' })).statusCode).toBe(400);
    expect((await inject('POST', requestsUrl(), admin, { provider: 'fake', method: 'nope' })).statusCode).toBe(400);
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

  describe('a refused value', () => {
    const warnings = () => {
      const spy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      return () => spy.mock.calls.map((c) => String(c[0])).join('\n');
    };
    const logged = /provider=fake-board method=key code=\S+ upstreamStatus=\S+/;
    afterEach(() => vi.restoreAllMocks());

    it.each([
      ['refuse-key', 'apiKey'],
      ['refuse-token', 'apiSecret'],
    ])(
      'connect: a provider that refuses %s answers 400 on /fields/%s, with no secret in the body or log',
      async (apiKey, field) => {
        const log = warnings();
        const before = (await list(admin)).length;
        const res = await connectBoard(admin, { ...BOARD_FIELDS, apiKey, email: `${apiKey}@example.test` });
        expect(res.statusCode, res.body).toBe(400);
        const errors = (res.json() as { errors: { pointer: string; detail: string }[] }).errors;
        expect(errors.map((e) => e.pointer)).toEqual([`/fields/${field}`]);
        expect(errors[0]?.detail).toBeTruthy();
        expect(res.body).not.toContain(BOARD_FIELDS.apiSecret);
        expect((await list(admin)).length).toBe(before);
        expect(log()).toMatch(logged);
        expect(log()).not.toContain(BOARD_FIELDS.apiSecret);
        expect(log()).not.toContain(apiKey);
      },
    );

    it('credential update: a refused key answers 400 on /fields/apiKey and keeps the stored credential', async () => {
      const email = 'refused-put@example.test';
      const conn = (await connectBoard(admin, { ...BOARD_FIELDS, email })).json() as ConnectionDto;
      const log = warnings();
      const res = await inject('PUT', `${connectionsUrl()}/${conn.id}/credential`, admin, {
        fields: { ...BOARD_FIELDS, email, apiKey: 'refuse-key' },
      });
      expect(res.statusCode, res.body).toBe(400);
      expect((res.json() as { errors: { pointer: string }[] }).errors.map((e) => e.pointer)).toEqual([
        '/fields/apiKey',
      ]);
      expect(await t.secrets.get(connectionSecretName(orgId, conn.id))).toEqual({ apiKey: BOARD_FIELDS.apiKey });
      expect(log()).toMatch(logged);
    });

    it('a refusal that names no value is a 409 reauth, an outage is a 503', async () => {
      const reauth = await connectBoard(admin, {
        ...BOARD_FIELDS,
        apiKey: 'refuse-unknown',
        email: 'unknown@example.test',
      });
      expect(reauth.statusCode, reauth.body).toBe(409);
      const down = await connectBoard(admin, { ...BOARD_FIELDS, apiKey: 'refuse', email: 'down@example.test' });
      expect(down.statusCode, down.body).toBe(503);
    });

    it('one character is a good secret, spaces only are refused', async () => {
      const ok = await connectBoard(admin, { ...BOARD_FIELDS, apiSecret: 'a', email: 'one-char@example.test' });
      expect(ok.statusCode, ok.body).toBe(201);
      const blank = await connectBoard(admin, { ...BOARD_FIELDS, apiSecret: '   ', email: 'blank@example.test' });
      expect(blank.statusCode, blank.body).toBe(400);
      expect((blank.json() as { errors: { pointer: string }[] }).errors.map((e) => e.pointer)).toEqual([
        '/fields/apiSecret',
      ]);
    });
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
      const token = await connectToken('nohook1');
      await connectRedirect(admin, 'fake', 'app', '7');
      expect(legacy).not.toHaveBeenCalled();
      expect(target).not.toHaveBeenCalled();
      expect(await fakeHooks(t, token.externalId)).toEqual([]);
      expect(await host.webhookSecret(orgId, token.id)).toBeNull();
    } finally {
      target.mockRestore();
      delete connect.registerWebhook;
    }
  });
});

describe('reconnect starts no webhook check (BR-5)', () => {
  const reconnectToken = (id: string, label: string) =>
    inject('PUT', `${connectionsUrl()}/${id}/credential`, admin, {
      method: 'token',
      fields: { token: `fake-secret-${label}` },
    });

  it('a reconnect starts no webhook-check workflow and registers nothing inline', async () => {
    const conn = await connectToken('recon-wh1');
    const connect = host.registry.get('fake')?.runtime().connect;
    if (!connect) throw new Error('fake plugin is not installed');
    const target = vi.spyOn(connect, 'registerWebhookTarget');
    t.temporal.reset();
    try {
      const res = await reconnectToken(conn.id, 'recon-wh1');
      expect(res.statusCode, res.body).toBeLessThan(300);
      expect(t.temporal.callsOfKind('start').filter((c) => c.workflowId?.startsWith('webhook-check-'))).toEqual([]);
      expect(target).not.toHaveBeenCalled();
      expect(await fakeHooks(t, conn.externalId)).toEqual([]);
    } finally {
      target.mockRestore();
    }
  });

  it('a first connect starts no webhook check', async () => {
    t.temporal.reset();
    await connectToken('recon-wh3');
    expect(t.temporal.callsOfKind('start').filter((c) => c.workflowId?.startsWith('webhook-check-'))).toEqual([]);
  });
});

describe('reconnect of a connection with no stored method', () => {
  const rowOf = async (id: string) =>
    (
      await sql<{ config: Record<string, unknown>; external_id: string; account_name: string; status: string }>(
        'select config, external_id, account_name, status from connections where id = $1',
        [id],
      )
    )[0];
  const dropMethod = (id: string) =>
    sql(`update connections set config = (config - 'method') || '{"keep":"me"}' where id = $1`, [id]);
  /** Starts a reconnect of the connection (a redirect) as the given user. */
  const requestReconnect = (id: string, body: Record<string, unknown>, cookie = admin) =>
    inject('POST', requestsUrl(), cookie, { provider: 'fake', connectionId: id, setup: APP, ...body });
  const reconnectForm = (id: string, body: unknown, cookie = admin) =>
    inject('PUT', `${connectionsUrl()}/${id}/credential`, cookie, body);

  it.each(['revoked', 'suspended'])('a %s legacy connection gets a redirect and is left alone', async (status) => {
    const conn = await connectRedirect(admin, 'fake', 'app', `46${status.length}`);
    await dropMethod(conn.id);
    await sql('update connections set status = $2 where id = $1', [conn.id, status]);
    const before = await rowOf(conn.id);
    const res = await requestReconnect(conn.id, { method: 'app' });
    expect(res.statusCode, res.body).toBe(201);
    expect(expectContract('projectConnections.requestsCreate', res)).toMatchObject({ url: expect.any(String) });
    expect(await rowOf(conn.id)).toEqual(before);
  });

  it('a connection with a stored method still gets a redirect', async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '42');
    const res = await requestReconnect(conn.id, { method: 'app' });
    expect(res.statusCode, res.body).toBe(201);
    expect(expectContract('projectConnections.requestsCreate', res)).toMatchObject({ url: expect.any(String) });
  });

  it('a legacy connection whose plugin refuses the method still gets a redirect and is left alone', async () => {
    const conn = await connectToken('recon-legacy1');
    await dropMethod(conn.id);
    const before = await rowOf(conn.id);
    const res = await requestReconnect(conn.id, { method: 'app' });
    expect(res.statusCode, res.body).toBe(201);
    expect(expectContract('projectConnections.requestsCreate', res)).toMatchObject({ url: expect.any(String) });
    expect(await rowOf(conn.id)).toEqual(before);
  });

  it('a form reconnect of a legacy token connection still completes the new token and refuses another account', async () => {
    const conn = await connectToken('recon-legacy2');
    await dropMethod(conn.id);
    const connect = host.registry.get('fake')?.runtime().connect;
    if (!connect) throw new Error('fake plugin is not installed');
    const complete = vi.spyOn(connect, 'completeConnect');
    try {
      const same = await reconnectForm(conn.id, { method: 'token', fields: { token: 'fake-secret-recon-legacy2' } });
      expect(same.statusCode, same.body).toBeLessThan(300);
      expect(expectContract('projectConnections.credentialUpdate', same)).toMatchObject({ id: conn.id });
      expect(complete).toHaveBeenCalledTimes(1);
      expect((await rowOf(conn.id))?.config['method']).toBe('token');

      await dropMethod(conn.id);
      const other = await reconnectForm(conn.id, { method: 'token', fields: { token: 'fake-secret-someone-else' } });
      expect(other.statusCode, other.body).toBe(409);
      expect(other.body).toContain('The details belong to a different account');
      expect((await rowOf(conn.id))?.config['method']).toBeUndefined();
    } finally {
      complete.mockRestore();
    }
  });

  it('a refresh of a row with no recorded method ends with the method from the signed state saved', async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '47');
    await dropMethod(conn.id);
    expect((await rowOf(conn.id))?.config['method']).toBeUndefined();
    const rows = (await list(admin)).length;
    await connectRedirect(admin, 'fake', 'app', '47');
    expect((await list(admin)).length).toBe(rows);
    const after = await rowOf(conn.id);
    expect(after?.config['method']).toBe('app');
    expect(after?.config['keep']).toBe('me');
  });

  it("another org's admin gets 404 and the row is left alone", async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '43');
    await dropMethod(conn.id);
    const before = await rowOf(conn.id);
    const otherOrg = (await createOrg(t, 'Prov Legacy', 'prov-legacy')).id;
    const other = await inviteAndLogin(t, otherOrg, 'prov-legacy-admin', 'admin', { type: 'org' });
    expect((await requestReconnect(conn.id, { method: 'app' }, other)).statusCode).toBe(404);
    expect(await rowOf(conn.id)).toEqual(before);
  });
});

describe('webhook state on connection DTOs and trigger modes (BR-29, BR-30)', () => {
  const webhookOf = async (id: string, projectId = p1) =>
    (await list(admin, projectId)).find((c) => c.id === id)?.webhook;
  const reposOf = async (id: string) =>
    expectContract(
      'projectConnections.repos',
      await inject('GET', `${connectionsUrl()}/${id}/repos`, admin),
    ) as RepoDto[];
  const configure = (id: string) =>
    inject('PUT', `${connectionsUrl()}/${id}/webhook-configuration`, admin, { secret: 'a-secret-of-16-chars' });

  it('a new connection is available and not configured; saving the configuration marks it configured', async () => {
    const conn = await connectToken('avail1');
    expect(await webhookOf(conn.id)).toEqual({ available: true, configured: false, configuredAt: null });
    expect((await configure(conn.id)).statusCode).toBe(200);
    const after = await webhookOf(conn.id);
    expect(after).toMatchObject({ available: true, configured: true });
    expect(after?.configuredAt).not.toBeNull();
  });

  it('/repos: every mode is offered; a not configured connection carries the reason not_configured', async () => {
    const conn = await connectToken('avail3');
    const repos = await reposOf(conn.id);
    expect(repos.length).toBeGreaterThan(0);
    for (const r of repos)
      expect(r).toMatchObject({ triggerModes: ['webhook', 'polling', 'none'], webhookReason: 'not_configured' });
  });

  it('/repos and /boards: a configured connection has no reason', async () => {
    const conn = await connectToken('avail4');
    expect((await configure(conn.id)).statusCode).toBe(200);
    const repos = await reposOf(conn.id);
    for (const r of repos)
      expect(r).toMatchObject({ triggerModes: ['webhook', 'polling', 'none'], webhookReason: null });
    const boards = expectContract(
      'projectConnections.boards',
      await inject('GET', `${connectionsUrl()}/${conn.id}/boards`, admin),
    ) as BoardDto[];
    expect(boards.length).toBeGreaterThan(0);
    for (const b of boards)
      expect(b).toMatchObject({ triggerModes: ['webhook', 'polling', 'none'], webhookReason: null });
  });

  it("another org's admin cannot read this connection's modes (404)", async () => {
    const conn = await connectToken('avail5');
    const otherOrg = (await createOrg(t, 'Prov C', 'prov-c')).id;
    const other = await inviteAndLogin(t, otherOrg, 'prov-c-admin', 'admin', { type: 'org' });
    expect((await inject('GET', `${connectionsUrl()}/${conn.id}/repos`, other)).statusCode).toBe(404);
    expect((await inject('GET', `${connectionsUrl()}/${conn.id}/boards`, other)).statusCode).toBe(404);
  });

  it("another project's connection is not readable through this project (404)", async () => {
    const conn = await connectToken('avail6', p2);
    expect((await inject('GET', `${connectionsUrl(p1)}/${conn.id}/repos`, admin)).statusCode).toBe(404);
    expect((await inject('GET', `${connectionsUrl(p1)}/${conn.id}/boards`, admin)).statusCode).toBe(404);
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

  it('the person connect method no longer exists (BR-28): a request with it is a 400 and adds no row', async () => {
    const before = (await list(admin)).length;
    const res = await inject('POST', requestsUrl(), admin, { provider: 'fake', method: 'person' });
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
    const owner = await ownerProject('gl-1');
    const id = (
      await sql<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
         values ($1, 'gitlab', '{"code":true,"board":true}', 'gl-1', 'gitlab-co', $2) returning id`,
        [orgId, owner],
      )
    )[0]?.id;
    const listed = (await list(admin, owner)).find((c) => c.id === id);
    expect(listed).toMatchObject({ health: 'unavailable', capabilities: { code: false, board: false }, method: null });
    expect(await sql('select 1 from connections where id = $1', [id])).toHaveLength(1);
    expect((await inject('GET', `${connectionsUrl(owner)}/${id}/boards`, admin)).statusCode).toBe(409);
  });

  it('an existing App connection with no secret still lists working (BR-28)', async () => {
    const owner = await ownerProject('4242');
    const id = (
      await sql<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
         values ($1, 'github', '{"code":true,"board":true}', '4242', 'old-app', $2) returning id`,
        [orgId, owner],
      )
    )[0]?.id;
    expect(await t.secrets.get(connectionSecretName(orgId, id ?? ''))).toBeNull();
    expect((await list(admin, owner)).find((c) => c.id === id)).toMatchObject({
      health: 'working',
      method: null,
      actingAs: null,
    });
  });

  it('capabilities are limited to what the installed plugin serves', async () => {
    const owner = await ownerProject('fb-extra');
    const id = (
      await sql<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
         values ($1, 'fake-board', '{"code":true,"board":true}', 'fb-extra', 'extra', $2) returning id`,
        [orgId, owner],
      )
    )[0]?.id;
    expect((await list(admin, owner)).find((c) => c.id === id)).toMatchObject({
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

    const res = await inject('PUT', `${connectionsUrl()}/${conn.id}/credential`, admin, {
      method: 'key',
      fields: { ...BOARD_FIELDS, email: 'recon@example.test', apiKey: 'fake-secret-board9' },
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const out = expectContract('projectConnections.credentialUpdate', res) as ConnectionDto;
    expect(out).toMatchObject({ id: conn.id, health: 'working', status: 'active' });
    expect(res.body).not.toContain('fake-secret-board9');
    expect(await t.secrets.get(connectionSecretName(orgId, conn.id))).toEqual({ apiKey: 'fake-secret-board9' });
    expect((await list(admin)).filter((c) => c.id === conn.id)).toHaveLength(1);
  });

  it('a form reconnect defaults to the method the connection was made with, and a missing field is a 400', async () => {
    const conn = (await connectBoard(admin, { ...BOARD_FIELDS, email: 'recon2@example.test' })).json() as ConnectionDto;
    const res = await inject('PUT', `${connectionsUrl()}/${conn.id}/credential`, admin, {
      fields: { site: BOARD_FIELDS.site },
    });
    expect(res.statusCode).toBe(400);
  });

  it('a redirect reconnect answers a redirect and completing it updates the same row', async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '6');
    await sql("update connections set status = 'revoked' where id = $1", [conn.id]);
    const res = await inject('POST', requestsUrl(), admin, { provider: 'fake', connectionId: conn.id, setup: APP });
    expect(res.statusCode, res.body).toBe(201);
    const url = new URL((expectContract('projectConnections.requestsCreate', res) as { url: string }).url);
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
    const res = await inject('POST', requestsUrl(), admin, { provider: 'fake', connectionId: conn.id, setup: APP });
    const url = new URL((res.json() as { url: string }).url);
    const cb = await inject(
      'GET',
      `${new URL(url.searchParams.get('redirect_uri') ?? '').pathname}?state=${encodeURIComponent(url.searchParams.get('state') ?? '')}&account=9`,
      admin,
    );
    expect(cb.statusCode).toBe(302);
    expect(String(cb.headers['location'])).toContain(`/p/${p1}/desk/connections?connectError=fake`);
    expect((await list(admin)).find((c) => c.id === conn.id)?.accountName).toBe('Fake account 8');
    expect((await list(admin)).some((c) => c.accountName === 'Fake account 9')).toBe(false);
  });
});

describe('boards and repos', () => {
  it('lists the boards and repositories the connection reaches, through its plugin', async () => {
    const conn = await connectRedirect(admin, 'fake', 'app', '10');
    const boards = expectContract(
      'projectConnections.boards',
      await inject('GET', `${connectionsUrl()}/${conn.id}/boards`, admin),
    );
    expect((boards as { path: string }[]).length).toBeGreaterThan(0);
    const repos = expectContract(
      'projectConnections.repos',
      await inject('GET', `${connectionsUrl()}/${conn.id}/repos`, admin),
    );
    expect((repos as { repoPath: string }[]).length).toBeGreaterThan(0);
  });
});

describe('plugin setup guides on the real catalog', () => {
  const origin = () => t.app.get<Config>(CONFIG).PUBLIC_ORIGIN.replace(/\/+$/, '');
  const methodOf = async (provider: string, method: string) => {
    const res = await inject('GET', '/api/providers', admin);
    const providers = expectContract('providers.list', res) as ProviderDto[];
    return providers.find((p) => p.id === provider)?.connect.find((m) => m.id === method);
  };
  /** A guide is Markdown with this deployment's address in place of the placeholder. */
  const expectFilled = (guide: string | undefined) => {
    expect(guide).toMatch(/^#/);
    expect(guide).not.toContain('<PUBLIC_ORIGIN>');
  };

  it("every installed method's guide arrives with the origin filled", async () => {
    for (const [provider, method] of [
      ['github', 'app'],
      ['github', 'token'],
      ['trello', 'key'],
    ] as const) {
      expectFilled((await methodOf(provider, method))?.guide);
    }
    expect((await methodOf('github', 'app'))?.guide).toContain(`${origin()}/api/connections/github/callback`);
    expect((await methodOf('trello', 'key'))?.guide).toContain(origin());
  });

  it('available-plugins and login-plugins carry filled guides', async () => {
    const available = expectContract(
      'projectPlugins.list',
      await inject('GET', `/api/projects/${p1}/available-plugins`, admin),
    ) as AvailablePluginsDto;
    expect(available.agents.map((a) => a.id).sort()).toEqual(['claude', 'codex', 'opencode']);
    for (const agent of available.agents) {
      expect(agent.capabilities.credentialTypes.length).toBeGreaterThan(0);
      for (const type of agent.capabilities.credentialTypes) expectFilled(type.guide);
    }
    expectFilled(available.agents.find((a) => a.id === 'opencode')?.capabilities.noCredentialGuide);

    const platform = await asPlatformAdmin(t);
    const logins = expectContract(
      'platformLoginPlugins.list',
      await inject('GET', '/api/platform/login-plugins', platform),
    ) as LoginPluginDto[];
    expect(logins.map((p) => p.id).sort()).toEqual(['github', 'gitlab', 'google', 'keycloak', 'oidc']);
    for (const login of logins) {
      expectFilled(login.guide);
      expect(login.guide).toContain(`${origin()}/auth/callback/<slug>`);
    }
  });

  it('GitHub App callback equals the redirect_uri of the connect start', async () => {
    const method = await methodOf('github', 'app');
    const callback = method?.kind === 'redirect' ? method.callback?.value : undefined;
    expect(callback).toBe(`${origin()}/api/connections/github/callback`);
    const connect = host.registry.get('github')?.runtime().connect;
    if (!connect) throw new Error('the GitHub plugin is not installed');
    const start = vi.spyOn(connect, 'startConnect').mockResolvedValue({ url: 'https://github.com/apps/my-app' });
    try {
      const res = await inject('POST', requestsUrl(), admin, {
        provider: 'github',
        method: 'app',
        setup: { ...APP, slug: 'my-app' },
      });
      expect(res.statusCode, res.body).toBe(201);
      expect(start).toHaveBeenCalledTimes(1);
      expect(start.mock.calls[0]?.[0].redirectUri).toBe(callback);
    } finally {
      start.mockRestore();
    }
  });
});
