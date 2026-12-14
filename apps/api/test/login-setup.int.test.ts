import pg from 'pg';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeAccess, type SignInMethodsDto } from '@agentdesk/contracts';
import { routeEntryFor } from '../src/access/route-entry';
import { SETUP_CODE_SECRET, ensureSetupCode, runSetupCodeBoot } from '../src/login-methods/setup-code';
import { createTestApp, type TestApp } from './helpers/app';
import { asPlatformAdmin, createOrg, inviteAndLogin } from './helpers/auth';
import { expectContract } from './helpers/contract';

let t: TestApp;
let admin: string;
let code: string;
const logLines: string[] = [];

const SECRET = 'first-run-secret-value-0001';

beforeAll(async () => {
  const logger = pino(
    { level: 'debug' },
    {
      write: (line: string) => {
        logLines.push(line);
      },
    },
  );
  t = await createTestApp({ logger });
  admin = await asPlatformAdmin(t);
});
afterAll(async () => {
  await t.close();
});

const ownerQuery = async (text: string): Promise<void> => {
  const owner = new pg.Client({ connectionString: t.pg.ownerUrl });
  await owner.connect();
  try {
    await owner.query(text);
  } finally {
    await owner.end();
  }
};

// The table is platform-wide: each case starts with no method row, no leftover secret and a fresh setup code.
beforeEach(async () => {
  await ownerQuery('delete from platform_login_methods');
  await ownerQuery(`delete from platform_audit_log where action like 'login_method.%'`);
  for (const name of t.secrets.names()) if (name.startsWith('platform-login-')) await t.secrets.delete(name);
  await ensureSetupCode(t.secrets, 0);
  code = (await t.secrets.get(SETUP_CODE_SECRET))?.['value'] ?? '';
  logLines.length = 0;
});

type Payload = Record<string, unknown>;
const withCode = (value: string | undefined): Record<string, string> =>
  value === undefined ? {} : { 'x-setup-code': value };

const plugins = (headers: Record<string, string> = {}, url = '/api/login-setup/login-plugins') =>
  t.app.inject({ method: 'GET', url, headers });
const setup = (headers: Record<string, string>, payload: Payload, url = '/api/login-setup/login-methods') =>
  t.app.inject({ method: 'POST', url, headers, payload });

const google = (slug = 'google', name = 'Google'): Payload => ({
  pluginId: 'google',
  slug,
  name,
  config: { clientId: 'google-client-id' },
  secrets: { clientSecret: SECRET },
});

const rows = async () => (await t.db.pool.query('select * from platform_login_methods')).rows;
const auditRows = async () =>
  (await t.db.pool.query(`select * from platform_audit_log where action like 'login_method.%' order by created_at, id`))
    .rows as { actor_user_id: string | null; action: string; payload: Record<string, unknown> }[];
const insertRow = (enabled: boolean) =>
  ownerQuery(
    `insert into platform_login_methods (id, plugin_id, slug, name, config, enabled) values (gen_random_uuid(), 'google', 'google', 'Existing', '{"clientId":"x"}', ${enabled})`,
  );

describe('first-run setup routes', () => {
  it('403 for missing, empty and wrong code with no plugin list', async () => {
    for (const headers of [withCode(undefined), withCode(''), withCode('wrong'), withCode(`${code}0`)]) {
      const list = await plugins(headers);
      expect(list.statusCode, list.body).toBe(403);
      const made = await setup(headers, google());
      expect(made.statusCode, made.body).toBe(403);
      for (const res of [list, made]) {
        for (const leak of ['google', 'github', 'fields', 'callbackUrl', 'guidance']) {
          expect(res.body.toLowerCase()).not.toContain(leak);
        }
      }
    }
    expect(await rows()).toEqual([]);
  });

  it('ignores the code in the query or body', async () => {
    for (const url of [
      `/api/login-setup/login-plugins?x-setup-code=${code}`,
      `/api/login-setup/login-plugins?setupCode=${code}`,
    ]) {
      expect((await plugins({}, url)).statusCode).toBe(403);
    }
    const inBody = await setup({}, { ...google(), setupCode: code, 'x-setup-code': code });
    expect(inBody.statusCode, inBody.body).toBe(403);
    expect(await rows()).toEqual([]);
  });

  it('404 on both routes when any row exists, enabled or disabled, even with a valid code', async () => {
    for (const enabled of [true, false]) {
      await ownerQuery('delete from platform_login_methods');
      await insertRow(enabled);
      const headers = withCode(code);
      expect((await plugins(headers)).statusCode).toBe(404);
      const made = await setup(headers, google('google-two', 'Google two'));
      expect(made.statusCode, made.body).toBe(404);
      expect(made.body).not.toContain(code);
      expect(await rows()).toHaveLength(1);
    }
  });

  it('201 creates the first method enabled, writes an audit row with null actor and source first-run-setup, and deletes the code', async () => {
    const listed = await plugins(withCode(code));
    expect(listed.statusCode, listed.body).toBe(200);
    expectContract('loginSetup.plugins', listed);

    const made = await setup(withCode(code), google());
    expect(made.statusCode, made.body).toBe(201);
    const dto = expectContract('loginSetup.create', made) as { slug: string; enabled: boolean };
    expect(dto).toMatchObject({ slug: 'google', enabled: true });

    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ enabled: true, slug: 'google' });
    const audit = await auditRows();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_user_id: null, action: 'login_method.created' });
    expect(audit[0]?.payload).toMatchObject({ source: 'first-run-setup', slug: 'google' });
    expect(await t.secrets.get(SETUP_CODE_SECRET)).toBeNull();

    // the facade was invalidated: the sign-in page no longer asks for setup and offers the new method
    const methods = (await t.app.inject({ method: 'GET', url: '/api/auth-methods' })).json<SignInMethodsDto>();
    expect(methods.setupRequired).toBe(false);
    expect(methods.methods.map((m) => m.id)).toContain('google');
  });

  it('a failed commit leaves no stored secret behind and keeps the code', async () => {
    const real = t.db.orm.transaction.bind(t.db.orm);
    // The callback ran (so the secret was written); the commit then fails and the transaction rolls back.
    const spy = vi.spyOn(t.db.orm, 'transaction').mockImplementationOnce(((run: Parameters<typeof real>[0]) =>
      real(async (tx) => {
        await run(tx);
        throw new Error('commit failed');
      })) as typeof real);
    try {
      expect((await setup(withCode(code), google())).statusCode).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(await rows()).toEqual([]);
    expect([...t.secrets.names()].filter((n) => n.startsWith('platform-login-') && n !== SETUP_CODE_SECRET)).toEqual(
      [],
    );
  });

  it('a second use of the code is 404', async () => {
    const headers = withCode(code);
    expect((await setup(headers, google())).statusCode).toBe(201);
    expect((await setup(headers, google('google-two', 'Google two'))).statusCode).toBe(404);
    expect((await plugins(headers)).statusCode).toBe(404);
    expect(await rows()).toHaveLength(1);
  });

  it('invalid field gives 422 and the code still works', async () => {
    const bad = await setup(withCode(code), { ...google(), config: {} });
    expect(bad.statusCode, bad.body).toBe(422);
    expect(JSON.stringify(bad.json())).toContain('/config/clientId');
    expect(await rows()).toEqual([]);
    expect((await t.secrets.get(SETUP_CODE_SECRET))?.['value']).toBe(code);
    expect((await setup(withCode(code), google())).statusCode).toBe(201);
  });

  it('two concurrent posts give one 201, one 404 and one row', async () => {
    const results = await Promise.all([
      setup(withCode(code), google('google', 'Google')),
      setup(withCode(code), google('google-two', 'Google two')),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 404]);
    expect(await rows()).toHaveLength(1);
  });

  it('a lost code gives 403 and a new code at next boot', async () => {
    await t.secrets.delete(SETUP_CODE_SECRET);
    expect((await plugins(withCode(code))).statusCode).toBe(403);
    expect((await setup(withCode(code), google())).statusCode).toBe(403);
    // not regenerated per request
    expect(await t.secrets.get(SETUP_CODE_SECRET)).toBeNull();

    await runSetupCodeBoot({ db: t.db, secrets: t.secrets });
    const fresh = (await t.secrets.get(SETUP_CODE_SECRET))?.['value'];
    expect(fresh).toMatch(/^[0-9a-f]{64}$/);
    expect(fresh).not.toBe(code);
    expect((await plugins(withCode(fresh))).statusCode).toBe(200);
    // a restart with the code stored keeps it
    await runSetupCodeBoot({ db: t.db, secrets: t.secrets });
    expect((await t.secrets.get(SETUP_CODE_SECRET))?.['value']).toBe(fresh);
  });

  it('no response, log, audit payload or problem body contains the code or a secret', async () => {
    const responses = [
      await plugins(withCode('wrong')),
      await setup(withCode('wrong'), google()),
      await setup(withCode(code), { ...google(), config: {} }),
      await setup(withCode(code), google()),
      await setup(withCode(code), google('google-two', 'Google two')),
      await plugins(withCode(code)),
    ];
    const seen = [
      ...responses.map((r) => r.body),
      ...logLines,
      JSON.stringify(await auditRows()),
      JSON.stringify(await rows()),
    ].join('\n');
    expect(seen).not.toContain(code);
    expect(seen).not.toContain(SECRET);
  });

  it('a non-admin session gets the same result as anonymous', async () => {
    const org = await createOrg(t, 'Setup Guard', 'setup-guard');
    const owner = await inviteAndLogin(t, org.id, 'setup-owner', 'owner', { type: 'org' });
    const member = await inviteAndLogin(t, org.id, 'setup-member', 'member', { type: 'org' });
    for (const cookie of [undefined, owner, member, admin]) {
      const headers: Record<string, string> = cookie === undefined ? {} : { cookie };
      const denied = await plugins(headers);
      expect(denied.statusCode, `${cookie ?? 'anonymous'} without code`).toBe(403);
      const allowed = await plugins({ ...headers, ...withCode(code) });
      expect(allowed.statusCode, `${cookie ?? 'anonymous'} with code`).toBe(200);
      const made = await setup(headers, google());
      expect(made.statusCode, `${cookie ?? 'anonymous'} post without code`).toBe(403);
    }
    expect(await rows()).toEqual([]);
  });

  it('both routes have a public routeAccess entry', () => {
    expect(routeAccess['loginSetup.plugins']).toEqual({ scope: 'public' });
    expect(routeAccess['loginSetup.create']).toEqual({ scope: 'public' });
    expect(routeEntryFor('GET', '/api/login-setup/login-plugins')).toMatchObject({
      kind: 'route',
      key: 'loginSetup.plugins',
    });
    expect(routeEntryFor('POST', '/api/login-setup/login-methods')).toMatchObject({
      kind: 'route',
      key: 'loginSetup.create',
    });
  });
});
