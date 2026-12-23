import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BUILTIN_LOGIN_PACKAGES, LoginRegistry } from '@agentdesk/core';
import { createTestApp, type TestApp } from '../../test/helpers/app';
import { createOrg, invite } from '../../test/helpers/auth';
import { freshStateDir } from '../../test/helpers/fixtures';
import { seedLoginMethod } from '../../test/helpers/oidc-stub';
import { AuthFacade, LOGIN_CHECK_INTERVAL_MS, loginPluginFetch } from './auth-facade';

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp({ env: { FAKE_STATE_DIR: freshStateDir() } });
});
afterAll(async () => {
  await t.close();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const BASE = 'http://localhost:5173/auth';

function makeFacade(clock: () => number = () => Date.now()): Promise<AuthFacade> {
  return AuthFacade.create({
    config: t.config,
    db: t.db,
    secrets: t.secrets,
    registry: new LoginRegistry(BUILTIN_LOGIN_PACKAGES),
    fetch: (input, init) => globalThis.fetch(input, init),
    clock,
  });
}

async function clearMethods(): Promise<void> {
  await t.db.pool.query('delete from platform_login_methods');
}

describe('AuthFacade', () => {
  it('rebuilds the instance on invalidate and lists the new method', async () => {
    await clearMethods();
    const facade = await makeFacade();
    expect(facade.methods()).toEqual([]);
    expect(facade.setupRequired()).toBe(true);

    await seedLoginMethod(t.db, t.secrets, {
      pluginId: 'github',
      slug: 'github',
      name: 'GitHub',
      config: { clientId: 'cid' },
      clientSecret: 'csecret',
    });
    // Nothing changes until someone says so (or the shared check runs).
    expect(facade.methods()).toEqual([]);

    const before = facade.current();
    facade.invalidate();
    await facade.refreshIfChanged();

    expect(facade.methods().map((m) => m.slug)).toEqual(['github']);
    expect(facade.setupRequired()).toBe(false);
    expect(facade.current()).not.toBe(before);
    await clearMethods();
  });

  it('another replica notices a change within 5 s using the injected clock', async () => {
    await clearMethods();
    let now = 1_000_000;
    const replica = await makeFacade(() => now);
    expect(replica.methods()).toEqual([]);

    await seedLoginMethod(t.db, t.secrets, {
      pluginId: 'github',
      slug: 'github',
      name: 'GitHub',
      config: { clientId: 'cid' },
      clientSecret: 'csecret',
    });

    now += 4_999;
    await replica.refreshIfChanged();
    expect(replica.methods()).toEqual([]);

    now += 1;
    await replica.refreshIfChanged();
    expect(replica.methods().map((m) => m.slug)).toEqual(['github']);
    await clearMethods();
  });

  it('leaves out a method with invalid config or missing secret and keeps others', async () => {
    await clearMethods();
    await seedLoginMethod(t.db, t.secrets, {
      pluginId: 'github',
      slug: 'github',
      name: 'GitHub',
      config: { clientId: 'cid' },
      clientSecret: 'csecret',
    });
    await seedLoginMethod(t.db, t.secrets, {
      pluginId: 'google',
      slug: 'google',
      name: 'Google',
      config: {},
      clientSecret: 'gsecret',
    });
    await seedLoginMethod(t.db, t.secrets, {
      pluginId: 'gitlab',
      slug: 'gitlab',
      name: 'GitLab',
      config: { clientId: 'gl' },
    });
    const facade = await makeFacade();
    expect(facade.methods().map((m) => m.slug)).toEqual(['github']);
    // A row exists even though two are unusable, so the first-run screen stays away.
    expect(facade.setupRequired()).toBe(false);
    await clearMethods();
  });

  it('an in-flight oauth state survives a rebuild', async () => {
    await clearMethods();
    await seedLoginMethod(t.db, t.secrets, {
      pluginId: 'github',
      slug: 'github',
      name: 'GitHub',
      config: { clientId: 'cid' },
      clientSecret: 'csecret',
    });
    const orgId = (await createOrg(t, 'Facade Org', 'facade-org')).id;
    await invite(t, orgId, 'facade-user@example.com', 'viewer', { type: 'org' });

    const json = (body: unknown) =>
      Promise.resolve(new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
        if (url.includes('/login/oauth/access_token')) return json({ access_token: 'gho_a', token_type: 'bearer' });
        if (url.endsWith('/user/emails')) {
          return json([{ email: 'facade-user@example.com', primary: true, verified: true }]);
        }
        if (url.endsWith('/user')) return json({ id: 424242, login: 'facadeuser', name: 'Facade' });
        return Promise.reject(new Error(`unexpected fetch ${url}`));
      }),
    );

    const facade = await makeFacade();
    const start = await facade.handler(
      new Request(`${BASE}/sign-in/social`, {
        method: 'POST',
        headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'github', callbackURL: '/', errorCallbackURL: '/sign-in' }),
      }),
    );
    const state = new URL(((await start.json()) as { url: string }).url).searchParams.get('state');
    const cookie = start.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');

    const before = facade.current();
    facade.invalidate();
    await facade.refreshIfChanged();
    expect(facade.current()).not.toBe(before);

    const done = await facade.handler(
      new Request(`${BASE}/callback/github?code=x&state=${state}`, { headers: { cookie } }),
    );
    expect(done.status).toBe(302);
    expect(done.headers.get('location') ?? '').not.toContain('error');
    const users = await t.db.pool.query('select id from "user" where email = $1', ['facade-user@example.com']);
    expect(users.rows).toHaveLength(1);
    await clearMethods();
  });

  it('keeps serving the last good state when a rebuild fails, and rebuilds once it recovers', async () => {
    await clearMethods();
    let failing = false;
    let now = Date.now();
    const errors: unknown[] = [];
    const facade = await AuthFacade.create({
      config: t.config,
      db: t.db,
      secrets: {
        get: (name) => (failing ? Promise.reject(new Error('store down')) : t.secrets.get(name)),
        put: (name, value) => t.secrets.put(name, value),
        delete: (name) => t.secrets.delete(name),
        getVersioned: (name) => t.secrets.getVersioned(name),
        replaceIfVersion: (name, value, version) => t.secrets.replaceIfVersion(name, value, version),
      },
      registry: new LoginRegistry(BUILTIN_LOGIN_PACKAGES),
      fetch: (input, init) => globalThis.fetch(input, init),
      clock: () => now,
      onRefreshError: (error) => errors.push(error),
    });
    await seedLoginMethod(t.db, t.secrets, {
      pluginId: 'github',
      slug: 'github',
      name: 'GitHub',
      config: { clientId: 'cid' },
      clientSecret: 'csecret',
    });
    const before = facade.current();
    failing = true;
    facade.invalidate();
    await expect(facade.refreshIfChanged()).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(facade.current()).toBe(before);
    // a second request inside the retry window does not rebuild or log again
    await facade.refreshIfChanged();
    expect(errors).toHaveLength(1);
    failing = false;
    now += LOGIN_CHECK_INTERVAL_MS + 1;
    await facade.refreshIfChanged();
    expect(facade.methods().map((m) => m.slug)).toEqual(['github']);
    await clearMethods();
  });
});

describe('loginPluginFetch', () => {
  it('passes the unguarded fetch only when dev login is on', async () => {
    const stub = vi.fn(() => Promise.resolve(new Response('ok')));
    vi.stubGlobal('fetch', stub);

    const dev = loginPluginFetch({ ...t.config, AUTH_DEV_LOGIN: true, NODE_ENV: 'development' });
    await expect(dev('http://localhost:3000/dev/oidc/userinfo')).resolves.toBeInstanceOf(Response);
    expect(stub).toHaveBeenCalledTimes(1);

    const prod = loginPluginFetch({ ...t.config, AUTH_DEV_LOGIN: false });
    await expect(prod('http://localhost:3000/dev/oidc/userinfo')).rejects.toMatchObject({ kind: 'blocked_address' });
    expect(stub).toHaveBeenCalledTimes(1);
  });
});
