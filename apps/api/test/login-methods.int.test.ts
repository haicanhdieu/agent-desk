import { randomUUID } from 'node:crypto';
import pg from 'pg';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoginMethodDto, LoginPluginDto, Page, SignInMethodsDto } from '@agentdesk/contracts';
import { FORBIDDEN_DETAIL } from '../src/access/authorize';
import { SETUP_CODE_SECRET } from '../src/login-methods/setup-code';
import { createTestApp, type TestApp } from './helpers/app';
import { asPlatformAdmin, createOrg, grantPlatformAdmin, inviteAndLogin, loginAs } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { installFake, makeProject } from './helpers/fixtures';

let t: TestApp;
let admin: string;
const logLines: string[] = [];

const SECRET = 'sup3r-secret-value-0001';
const SECRET_2 = 'sup3r-secret-value-0002';

beforeAll(async () => {
  const logger = pino(
    { level: 'debug' },
    {
      write: (line: string) => {
        logLines.push(line);
      },
    },
  );
  t = await createTestApp({ logger, wideFakeRepos: true });
  admin = await asPlatformAdmin(t);
});
afterAll(async () => {
  await t.close();
});

// The table is platform-wide and shared by every test, so each starts from an empty one (and no leftover secret).
beforeEach(async () => {
  const owner = new pg.Client({ connectionString: t.pg.ownerUrl });
  await owner.connect();
  try {
    await owner.query('delete from platform_login_methods');
    await owner.query(`delete from platform_audit_log where action like 'login_method.%'`);
  } finally {
    await owner.end();
  }
  for (const name of t.secrets.names()) if (name.startsWith('platform-login-')) await t.secrets.delete(name);
  logLines.length = 0;
});

type Payload = Record<string, unknown>;
const headers = (cookie: string | undefined) => (cookie === undefined ? {} : { cookie });

const listMethods = (cookie: string | undefined) =>
  t.app.inject({ method: 'GET', url: '/api/platform/login-methods', headers: headers(cookie) });
const listPlugins = (cookie: string | undefined) =>
  t.app.inject({ method: 'GET', url: '/api/platform/login-plugins', headers: headers(cookie) });
const create = (cookie: string | undefined, payload: Payload) =>
  t.app.inject({ method: 'POST', url: '/api/platform/login-methods', headers: headers(cookie), payload });
const update = (cookie: string | undefined, id: string, payload: Payload) =>
  t.app.inject({ method: 'PATCH', url: `/api/platform/login-methods/${id}`, headers: headers(cookie), payload });
const remove = (cookie: string | undefined, id: string) =>
  t.app.inject({ method: 'DELETE', url: `/api/platform/login-methods/${id}`, headers: headers(cookie) });
const signInMethods = () => t.app.inject({ method: 'GET', url: '/api/auth-methods' });

const google = (slug = 'google', name = 'Google'): Payload => ({
  pluginId: 'google',
  slug,
  name,
  config: { clientId: 'google-client-id' },
  secrets: { clientSecret: SECRET },
});

const createOk = async (payload: Payload): Promise<LoginMethodDto> =>
  expectContract('platformLoginMethods.create', await create(admin, payload)) as LoginMethodDto;

const pointers = (res: { json: () => unknown }): string[] =>
  (res.json() as { errors?: { pointer: string }[] }).errors?.map((e) => e.pointer) ?? [];

const rows = async () => (await t.db.pool.query('select * from platform_login_methods')).rows;
const auditRows = async () =>
  (await t.db.pool.query(`select * from platform_audit_log where action like 'login_method.%' order by created_at, id`))
    .rows as { action: string; target_type: string; target_id: string; payload: Record<string, unknown> }[];

describe('access', () => {
  it('401 unauthenticated, 403 org owner admin and member, 200 platform admin', async () => {
    const org = await createOrg(t, 'Login Guard', 'login-guard');
    const cookies = {
      owner: await inviteAndLogin(t, org.id, 'lm-owner', 'owner', { type: 'org' }),
      admin: await inviteAndLogin(t, org.id, 'lm-admin', 'admin', { type: 'org' }),
      member: await inviteAndLogin(t, org.id, 'lm-member', 'member', { type: 'org' }),
    };
    const saved = await createOk(google());
    const calls = (cookie: string | undefined) => [
      listMethods(cookie),
      listPlugins(cookie),
      create(cookie, google('google-two', 'Google two')),
      update(cookie, saved.id, { name: 'Renamed' }),
      remove(cookie, saved.id),
    ];
    for (const res of await Promise.all(calls(undefined))) expect(res.statusCode, res.body).toBe(401);
    for (const cookie of Object.values(cookies)) {
      for (const res of await Promise.all(calls(cookie))) {
        expect(res.statusCode, res.body).toBe(403);
        expect(res.json<{ detail?: string }>().detail).toBe(FORBIDDEN_DETAIL);
        expect(res.body).not.toContain('Google');
      }
    }
    expect((await rows()).map((r: { name: string }) => r.name)).toEqual(['Google']);
    expectContract('platformLoginMethods.list', await listMethods(admin));
    expectContract('platformLoginPlugins.list', await listPlugins(admin));
  });

  it('org A owner cannot list or read', async () => {
    const orgA = await createOrg(t, 'Login Org A', 'login-org-a');
    const orgB = await createOrg(t, 'Login Org B', 'login-org-b');
    const ownerA = await inviteAndLogin(t, orgA.id, 'lm-owner-a', 'owner', { type: 'org' });
    await inviteAndLogin(t, orgB.id, 'lm-owner-b', 'owner', { type: 'org' });
    await createOk(google());
    const res = await listMethods(ownerA);
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain('google-client-id');
    const plugins = await listPlugins(ownerA);
    expect(plugins.statusCode).toBe(403);
  });

  it('a project-scope admin gets nothing', async () => {
    const org = await createOrg(t, 'Login Scope', 'login-scope');
    const owner = await inviteAndLogin(t, org.id, 'lm-scope-owner', 'owner', { type: 'org' });
    const conn = await installFake(t, owner);
    const { projectId } = await makeProject(t, owner, conn);
    const scoped = await inviteAndLogin(t, org.id, 'lm-scope-admin', 'admin', {
      type: 'project',
      projectIds: [projectId],
    });
    const saved = await createOk(google());
    for (const res of [
      await listMethods(scoped),
      await create(scoped, google('google-x', 'Google X')),
      await update(scoped, saved.id, { name: 'Taken over' }),
      await remove(scoped, saved.id),
    ]) {
      expect(res.statusCode, res.body).toBe(403);
    }
    expect((await rows()).map((r: { name: string }) => r.name)).toEqual(['Google']);
  });

  it('a platform admin who is an org member changes nothing org-scoped', async () => {
    const org = await createOrg(t, 'Login Member', 'login-member');
    await inviteAndLogin(t, org.id, 'lm-both', 'member', { type: 'org' });
    expect((await grantPlatformAdmin(t, admin, 'lm-both@dev.local')).statusCode).toBeLessThan(300);
    const both = await loginAs(t, 'lm-both');
    const before = await t.db.pool.query(
      'select (select count(*) from audit_log) as audit, (select count(*) from role_assignments) as roles, (select count(*) from projects) as projects',
    );
    const saved = expectContract('platformLoginMethods.create', await create(both, google())) as LoginMethodDto;
    expect((await update(both, saved.id, { name: 'Renamed by both' })).statusCode).toBe(200);
    const after = await t.db.pool.query(
      'select (select count(*) from audit_log) as audit, (select count(*) from role_assignments) as roles, (select count(*) from projects) as projects',
    );
    expect(after.rows).toEqual(before.rows);
  });
});

describe('create', () => {
  it('create stores secret only in the SecretStore and returns secretsSet', async () => {
    const saved = await createOk(google());
    expect(saved).toMatchObject({
      pluginId: 'google',
      slug: 'google',
      name: 'Google',
      enabled: true,
      config: { clientId: 'google-client-id' },
      secretsSet: ['clientSecret'],
      callbackUrl: 'http://localhost:5173/auth/callback/google',
    });
    expect(await t.secrets.get(`platform-login-${saved.id}`)).toEqual({ clientSecret: SECRET });
    const stored = JSON.stringify(await rows());
    expect(stored).not.toContain(SECRET);
    expect(stored).toContain('google-client-id');
    const listed = expectContract('platformLoginMethods.list', await listMethods(admin)) as Page<LoginMethodDto>;
    expect(listed.items.map((m) => m.slug)).toEqual(['google']);
    expect(JSON.stringify(listed)).not.toContain(SECRET);
  });

  it('response, audit payload, error body and logs hold no secret value', async () => {
    const saved = await createOk(google());
    const bad = await create(admin, {
      ...google('google-bad', 'Google bad'),
      config: {},
      secrets: { clientSecret: SECRET_2 },
    });
    expect(bad.statusCode).toBe(422);
    await update(admin, saved.id, { secrets: { clientSecret: SECRET_2 } });
    const dup = await create(admin, google('google', 'Google again'));
    expect(dup.statusCode).toBe(409);
    for (const text of [
      JSON.stringify(await auditRows()),
      bad.body,
      dup.body,
      JSON.stringify(saved),
      logLines.join('\n'),
    ]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(SECRET_2);
    }
  });

  it('422 names the field for a missing or invalid field', async () => {
    const missingSecret = await create(admin, { ...google(), secrets: {} });
    expect(missingSecret.statusCode).toBe(422);
    expect(pointers(missingSecret)).toEqual(['/secrets/clientSecret']);

    const keycloak = {
      pluginId: 'keycloak',
      slug: 'keycloak',
      name: 'Keycloak',
      config: { baseUrl: 'http://kc.example.com', realm: 'bad realm', clientId: 'c' },
      secrets: { clientSecret: SECRET },
    };
    const invalid = await create(admin, keycloak);
    expect(invalid.statusCode).toBe(422);
    expect(pointers(invalid).sort()).toEqual(['/config/baseUrl', '/config/realm']);

    const missingConfig = await create(admin, { ...keycloak, config: { clientId: 'c' } });
    expect(pointers(missingConfig).sort()).toEqual(['/config/baseUrl', '/config/realm']);

    const unknownPlugin = await create(admin, { ...google(), pluginId: 'nope', slug: 'nope' });
    expect(unknownPlugin.statusCode).toBe(422);
    expect(pointers(unknownPlugin)).toEqual(['/pluginId']);
    expect(await rows()).toEqual([]);
    expect(t.secrets.names().filter((n) => n.startsWith('platform-login-'))).toEqual([]);
  });

  it('slug takeover is rejected', async () => {
    const res = await create(admin, google('github', 'Google posing'));
    expect(res.statusCode).toBe(422);
    expect(pointers(res)).toEqual(['/slug']);
    expect(await rows()).toEqual([]);
    expect((await create(admin, google('google-acme', 'Google Acme'))).statusCode).toBe(201);
  });

  it('409 on duplicate name and duplicate slug', async () => {
    await createOk(google());
    const sameSlug = await create(admin, google('google', 'Another name'));
    expect(sameSlug.statusCode).toBe(409);
    expect(pointers(sameSlug)).toEqual(['/slug']);
    const sameName = await create(admin, google('google-two', 'GOOGLE'));
    expect(sameName.statusCode).toBe(409);
    expect(pointers(sameName)).toEqual(['/name']);
    expect(await rows()).toHaveLength(1);
    expect(t.secrets.names().filter((n) => n.startsWith('platform-login-'))).toHaveLength(1);
  });
});

describe('update', () => {
  it('blank secret on update keeps the old one; a new value replaces it', async () => {
    const saved = await createOk(google());
    const blank = await update(admin, saved.id, { secrets: { clientSecret: '' } });
    expect(blank.statusCode, blank.body).toBe(200);
    expect(await t.secrets.get(`platform-login-${saved.id}`)).toEqual({ clientSecret: SECRET });
    expect((blank.json() as LoginMethodDto).secretsSet).toEqual(['clientSecret']);
    const replaced = await update(admin, saved.id, { secrets: { clientSecret: SECRET_2 } });
    expect(replaced.statusCode).toBe(200);
    expect(await t.secrets.get(`platform-login-${saved.id}`)).toEqual({ clientSecret: SECRET_2 });
    expect(JSON.stringify(replaced.json())).not.toContain(SECRET_2);
  });

  it('update changes the name and the config and answers 404 for an unknown id', async () => {
    const saved = await createOk(google());
    const res = await update(admin, saved.id, { name: 'Google Workspace', config: { clientId: 'new-id' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ name: 'Google Workspace', config: { clientId: 'new-id' } });
    expect((await update(admin, randomUUID(), { name: 'x' })).statusCode).toBe(404);
    expect((await remove(admin, randomUUID())).statusCode).toBe(404);
    const bad = await update(admin, saved.id, { config: { clientId: '' } });
    expect(bad.statusCode).toBe(422);
    expect(pointers(bad)).toEqual(['/config/clientId']);
  });
});

describe('last enabled method', () => {
  /** The same database and sessions, with dev login off: the cookie from the dev-login app still works. */
  let strict: TestApp;
  beforeAll(async () => {
    strict = await createTestApp({ pg: t.pg, seedDevAdmin: false, env: { AUTH_DEV_LOGIN: 'false' } });
  });
  afterAll(async () => {
    await strict.close();
  });
  const patch = (id: string, payload: Payload) =>
    strict.app.inject({
      method: 'PATCH',
      url: `/api/platform/login-methods/${id}`,
      headers: { cookie: admin },
      payload,
    });
  const del = (id: string) =>
    strict.app.inject({ method: 'DELETE', url: `/api/platform/login-methods/${id}`, headers: { cookie: admin } });

  it('409 on disabling or deleting the last enabled method with dev login off, and nothing changes', async () => {
    const only = await createOk(google());
    const disabled = await patch(only.id, { enabled: false });
    expect(disabled.statusCode, disabled.body).toBe(409);
    const deleted = await del(only.id);
    expect(deleted.statusCode, deleted.body).toBe(409);
    expect(await rows()).toMatchObject([{ id: only.id, enabled: true }]);
    expect(await t.secrets.get(`platform-login-${only.id}`)).toEqual({ clientSecret: SECRET });
    expect((await auditRows()).map((r) => r.action)).toEqual(['login_method.created']);
    // with a second enabled method the first may go
    await createOk(google('google-two', 'Google two'));
    expect((await patch(only.id, { enabled: false })).statusCode).toBe(200);
  });

  it('dev login on allows it', async () => {
    const only = await createOk(google());
    expect((await update(admin, only.id, { enabled: false })).statusCode).toBe(200);
    expect((await update(admin, only.id, { enabled: true })).statusCode).toBe(200);
    expect((await remove(admin, only.id)).statusCode).toBe(204);
    expect(await rows()).toEqual([]);
  });

  it('removing every method with dev login on makes a setup code that the setup route accepts', async () => {
    const first = await createOk(google());
    const second = await createOk(google('google-two', 'Google two'));
    expect(await t.secrets.get(SETUP_CODE_SECRET)).toBeNull();
    expect((await remove(admin, first.id)).statusCode).toBe(204);
    // A method is left: setup stays closed and no code is made.
    expect(await t.secrets.get(SETUP_CODE_SECRET)).toBeNull();
    expect((await remove(admin, second.id)).statusCode).toBe(204);

    expect((await signInMethods()).json()).toMatchObject({ setupRequired: true, methods: [] });
    const code = (await t.secrets.get(SETUP_CODE_SECRET))?.['value'] ?? '';
    expect(code).not.toBe('');
    const listed = await t.app.inject({
      method: 'GET',
      url: '/api/login-setup/login-plugins',
      headers: { 'x-setup-code': code },
    });
    expect(listed.statusCode, listed.body).toBe(200);
  });
});

describe('removal when the setup-code boot fails', () => {
  it('answers 204 for the committed delete and drops the method from the sign-in methods', async () => {
    const only = await createOk(google());
    expect(signInMethodsOf(await signInMethods()).methods.map((m) => m.id)).toEqual(['google']);
    const put = vi.spyOn(t.secrets, 'put').mockRejectedValueOnce(new Error('secret store down'));
    try {
      expect((await remove(admin, only.id)).statusCode).toBe(204);
    } finally {
      put.mockRestore();
    }
    expect(await rows()).toEqual([]);
    expect(signInMethodsOf(await signInMethods()).methods).toEqual([]);
  });
});

describe('effect on sign-in', () => {
  it('disable removes the button from auth-methods and enable restores it without restart', async () => {
    const first = await createOk(google());
    await createOk(google('google-two', 'Google two'));
    const slugs = async (): Promise<string[]> =>
      signInMethodsOf(await signInMethods())
        .methods.map((m) => m.id)
        .sort();
    expect(await slugs()).toEqual(['google', 'google-two']);
    expect((await update(admin, first.id, { enabled: false })).statusCode).toBe(200);
    expect(await slugs()).toEqual(['google-two']);
    expect((await update(admin, first.id, { enabled: true })).statusCode).toBe(200);
    expect(await slugs()).toEqual(['google', 'google-two']);
  });

  it('delete removes the secret and leaves account rows', async () => {
    const first = await createOk(google());
    await createOk(google('google-two', 'Google two'));
    await t.db.pool.query(
      `insert into account (id, account_id, provider_id, user_id, created_at, updated_at)
       select $1, 'sub-1', 'google', id, now(), now() from "user" where email = 'admin@dev.local'`,
      ['acc-login-methods-1'],
    );
    expect(t.secrets.names()).toContain(`platform-login-${first.id}`);
    expect((await remove(admin, first.id)).statusCode).toBe(204);
    expect(t.secrets.names()).not.toContain(`platform-login-${first.id}`);
    const accounts = await t.db.pool.query(`select id from account where id = 'acc-login-methods-1'`);
    expect(accounts.rows).toHaveLength(1);
    expect((await auditRows()).map((r) => r.action)).toContain('login_method.deleted');
  });
});

describe('plugins', () => {
  it('lists the built-in login plugins with a callback template', async () => {
    const plugins = expectContract('platformLoginPlugins.list', await listPlugins(admin)) as LoginPluginDto[];
    expect(plugins.map((p) => p.id).sort()).toEqual(['github', 'gitlab', 'google', 'keycloak', 'oidc']);
    for (const p of plugins) expect(p.callbackUrl).toBe(`http://localhost:5173/auth/callback/{slug}`);
  });
});

function signInMethodsOf(res: { json: () => unknown }): SignInMethodsDto {
  return res.json() as SignInMethodsDto;
}
