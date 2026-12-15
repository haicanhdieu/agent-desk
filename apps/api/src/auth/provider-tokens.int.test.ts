import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BUILTIN_LOGIN_PACKAGES, LoginRegistry } from '@agentdesk/core';
import { createTestApp, type TestApp } from '../../test/helpers/app';
import { createOrg, invite } from '../../test/helpers/auth';
import { freshStateDir } from '../../test/helpers/fixtures';
import { seedLoginMethod } from '../../test/helpers/oidc-stub';
import { AuthFacade } from './auth-facade';

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp({ env: { FAKE_STATE_DIR: freshStateDir() } });
  await seedLoginMethod(t.db, t.secrets, {
    pluginId: 'github',
    slug: 'github',
    name: 'GitHub',
    config: { clientId: 'cid' },
    clientSecret: 'csecret',
  });
});
afterAll(async () => {
  await t.db.pool.query('delete from platform_login_methods');
  await t.close();
});

const BASE = 'http://localhost:5173/auth';

/** A fetch that answers GitHub's endpoints with a token response that carries access, refresh and id tokens. */
function stubGithub(profile: { id: number; login: string; email: string }) {
  const json = (body: unknown) =>
    Promise.resolve(new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }));
  const stub = vi.fn((input: unknown, init?: unknown) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url.includes('/login/oauth/access_token')) {
      return json({
        access_token: 'gho_access_secret',
        refresh_token: 'ghr_refresh_secret',
        id_token: 'id_token_secret',
        token_type: 'bearer',
        scope: 'read:user,user:email',
        expires_in: 3600,
      });
    }
    if (url.endsWith('/user/emails')) {
      return json([{ email: profile.email, primary: true, verified: true, visibility: 'public' }]);
    }
    if (url.endsWith('/user')) {
      return json({ id: profile.id, login: profile.login, name: profile.login, email: profile.email, avatar_url: '' });
    }
    return fetch(input as Request, init as RequestInit);
  });
  vi.stubGlobal('fetch', stub);
}

/** One GitHub sign-in through the real auth handler, against the stubbed provider. */
async function signInWithGithub(profile: { id: number; login: string; email: string }): Promise<void> {
  const social = await AuthFacade.create({
    config: t.config,
    db: t.db,
    secrets: t.secrets,
    registry: new LoginRegistry(BUILTIN_LOGIN_PACKAGES),
    fetch: (input, init) => globalThis.fetch(input, init),
    clock: () => Date.now(),
  });
  stubGithub(profile);
  try {
    const start = await social.handler(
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
    const done = await social.handler(
      new Request(`${BASE}/callback/github?code=x&state=${state}`, { headers: { cookie } }),
    );
    expect(done.status).toBe(302);
  } finally {
    vi.unstubAllGlobals();
  }
}

const tokensOf = async (email: string) =>
  (
    await t.db.pool.query(
      `select a.provider_id, a.access_token, a.refresh_token, a.id_token
         from account a join "user" u on u.id = a.user_id where u.email = $1`,
      [email],
    )
  ).rows;

describe('provider tokens', () => {
  it('a sign-in leaves no provider access, refresh or id token in the account table', async () => {
    const orgId = (await createOrg(t, 'Tok Org', 'tok-org')).id;
    await invite(t, orgId, 'tokuser@example.com', 'viewer', { type: 'org' });
    await signInWithGithub({ id: 515151, login: 'tokuser', email: 'tokuser@example.com' });
    const rows = await tokensOf('tokuser@example.com');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ provider_id: 'github', access_token: null, refresh_token: null, id_token: null });
  });

  it('a second sign-in of an existing account also leaves no token in the row', async () => {
    const orgId = (await createOrg(t, 'Tok Org 2', 'tok-org-2')).id;
    await invite(t, orgId, 'tokuser2@example.com', 'viewer', { type: 'org' });
    const profile = { id: 616161, login: 'tokuser2', email: 'tokuser2@example.com' };
    await signInWithGithub(profile);
    // A row written before the hooks existed holds tokens; the next sign-in updates it.
    await t.db.pool.query(
      `update account set access_token = 'old_a', refresh_token = 'old_r', id_token = 'old_i'
         where user_id = (select id from "user" where email = $1)`,
      [profile.email],
    );
    await signInWithGithub(profile);
    const rows = await tokensOf(profile.email);
    expect(rows).toEqual([{ provider_id: 'github', access_token: null, refresh_token: null, id_token: null }]);
  });
});
