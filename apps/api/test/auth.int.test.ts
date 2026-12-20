import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NO_INVITATION_CODE } from '@agentdesk/contracts';
import { BUILTIN_LOGIN_PACKAGES, LoginRegistry } from '@agentdesk/core';
import { seedPlatformAdmin, withOrg } from '@agentdesk/db';
import { startPg } from '@agentdesk/db/testing';
import { isPlatformAdmin } from '../src/access/platform-admin';
import { AUTH } from '../src/auth/auth';
import { AuthFacade } from '../src/auth/auth-facade';
import { CLIENT_IP_HEADER } from '../src/auth/client-ip';
import { requestContext } from '../src/common/request-context';
import { createTestApp, type TestApp } from './helpers/app';
import {
  acceptInvite,
  createOrg,
  grant,
  invite,
  inviteAndLogin,
  myInvitations,
  revoke,
  userIdOf,
} from './helpers/auth';
import { createOidcStub, seedLoginMethod, type OidcClaims, type SeededLoginMethod } from './helpers/oidc-stub';
import { expectContract } from './helpers/contract';
import { freshStateDir, installFake, makeProject } from './helpers/fixtures';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp({ env: { FAKE_STATE_DIR: freshStateDir() }, wideFakeRepos: true });
});
afterAll(async () => {
  await t.close();
});

async function devLogin(handle: string, redirect?: string) {
  const qs = new URLSearchParams({ handle, ...(redirect === undefined ? {} : { redirect }) });
  return t.app.inject({ method: 'GET', url: `/auth/dev-login?${qs.toString()}` });
}

/** Creates an org named after `handle` and signs `handle` in as its owner through a real invitation. */
async function ownerOfNewOrg(handle: string): Promise<{ cookie: string; orgId: string }> {
  const orgId = (await createOrg(t, handle, handle)).id;
  const cookie = await inviteAndLogin(t, orgId, handle, 'owner', { type: 'org' });
  return { cookie, orgId };
}

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  return list.map((c) => String(c).split(';')[0]).join('; ');
}

/** Seeds a login method the first time its slug is asked for in this app's database; later calls leave it alone. */
async function ensureMethod(app: TestApp, input: SeededLoginMethod): Promise<void> {
  const found = await app.db.pool.query('select 1 from platform_login_methods where slug = $1', [input.slug]);
  if (found.rows.length === 0) await seedLoginMethod(app.db, app.secrets, input);
}

/** A facade over the app's current login method rows, with the plugins' own fetch going through the stubbed global. */
function facadeFor(app: TestApp, registry = new LoginRegistry(BUILTIN_LOGIN_PACKAGES)): Promise<AuthFacade> {
  return AuthFacade.create({
    config: app.config,
    db: app.db,
    secrets: app.secrets,
    registry,
    fetch: (input, init) => globalThis.fetch(input, init),
    clock: () => Date.now(),
  });
}

/** Runs the GitHub callback against stubbed GitHub endpoints (no network) and returns where the browser is sent. */
async function githubCallback(
  app: TestApp,
  profile: { id: number; login: string; email: string; verified: boolean },
): Promise<URL> {
  await ensureMethod(app, {
    pluginId: 'github',
    slug: 'github',
    name: 'GitHub',
    config: { clientId: 'cid' },
    clientSecret: 'csecret',
  });
  const social = await facadeFor(app);
  const realFetch = globalThis.fetch;
  const stub = vi.fn((input: unknown, init?: unknown) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    const json = (body: unknown) =>
      Promise.resolve(new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }));
    if (url.includes('/login/oauth/access_token')) {
      return json({ access_token: 'tok', token_type: 'bearer', scope: 'read:user,user:email' });
    }
    if (url.endsWith('/user/emails')) {
      return json([{ email: profile.email, primary: true, verified: profile.verified, visibility: 'public' }]);
    }
    if (url.endsWith('/user')) {
      return json({
        id: profile.id,
        login: profile.login,
        name: profile.login,
        email: profile.email,
        avatar_url: '',
      });
    }
    return realFetch(input as Request, init as RequestInit);
  });
  vi.stubGlobal('fetch', stub);
  try {
    const base = 'http://localhost:5173/auth';
    const start = await social.handler(
      new Request(`${base}/sign-in/social`, {
        method: 'POST',
        headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'github', callbackURL: '/', errorCallbackURL: '/sign-in' }),
      }),
    );
    expect(start.status).toBe(200);
    const state = new URL(((await start.json()) as { url: string }).url).searchParams.get('state');
    expect(state).not.toBeNull();
    const cookie = start.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const done = await social.handler(
      new Request(`${base}/callback/github?code=x&state=${state}`, { headers: { cookie } }),
    );
    expect(done.status).toBe(302);
    expect(stub).toHaveBeenCalled();
    return new URL(done.headers.get('location') ?? '', 'http://localhost:5173');
  } finally {
    vi.unstubAllGlobals();
  }
}

const usersWithEmail = async (app: TestApp, email: string) =>
  (await app.db.pool.query('select id from "user" where email = $1', [email])).rows;

describe('auth', () => {
  it("an invited handle's first dev-login creates the account but no membership and no active org until accept", async () => {
    const orgId = (await createOrg(t, 'Invited Org', 'invited-org')).id;
    const orgsBefore = (await t.db.pool.query('select count(*)::int as n from organization')).rows[0]?.n;
    const inv = await invite(t, orgId, 'alice@dev.local', 'viewer', { type: 'org' });
    const res = await devLogin('alice', '/projects');
    expect(res.statusCode).toBe(302);
    expect(res.headers['location']).toBe('/projects');
    const cookie = cookieOf(res);
    expect(cookie).not.toBe('');
    const orgsAfter = (await t.db.pool.query('select count(*)::int as n from organization')).rows[0]?.n;
    expect(orgsAfter).toBe(orgsBefore);
    const u = await t.db.pool.query('select id, handle from "user" where email = $1', ['alice@dev.local']);
    expect(u.rows).toHaveLength(1);
    expect(u.rows[0]?.handle).toBe('alice');
    // BR-2: the account exists but the person is not a member and the invitation is still pending
    expect((await t.db.pool.query('select 1 from member where user_id = $1', [u.rows[0]?.id])).rows).toHaveLength(0);
    const mine = await myInvitations(t, cookie);
    expect(mine.items.map((i) => i.id)).toEqual([inv.id]);
    const s = await t.db.pool.query('select active_organization_id from session where user_id = $1', [u.rows[0]?.id]);
    expect(s.rows.length).toBeGreaterThan(0);
    expect(s.rows.map((r) => r.active_organization_id)).toEqual(s.rows.map(() => null));
    expect(orgId).toMatch(UUID);
    // after an explicit accept the next session lands in the invited org
    expect((await acceptInvite(t, cookie, inv.id)).statusCode).toBe(200);
    expect((await devLogin('alice')).statusCode).toBe(302);
    const s2 = await t.db.pool.query(
      'select active_organization_id from session where user_id = $1 order by created_at desc limit 1',
      [u.rows[0]?.id],
    );
    expect(s2.rows[0]?.active_organization_id).toBe(orgId);
  });

  it('BR-1: an uninvited handle is refused to /sign-in?error=no_invitation, with no cookie and no user, every time', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await devLogin('uninvited');
      expect(res.statusCode).toBe(302);
      expect(res.headers['location']).toBe(`/sign-in?error=${NO_INVITATION_CODE}`);
      expect(res.headers['set-cookie']).toBeUndefined();
      const users = await t.db.pool.query('select 1 from "user" where email = \'uninvited@dev.local\'');
      expect(users.rows).toHaveLength(0);
      const accounts = await t.db.pool.query("select 1 from account where account_id = 'uninvited'");
      expect(accounts.rows).toHaveLength(0);
    }
    const orgs = await t.db.pool.query("select 1 from organization where slug like 'uninvited%'");
    expect(orgs.rows).toHaveLength(0);
  });

  it('BR-1: a platform admin with no invitation signs in', async () => {
    const res = await devLogin('admin');
    expect(res.statusCode).toBe(302);
    expect(res.headers['location']).toBe('/');
    expect(cookieOf(res)).not.toBe('');
  });

  it('BR-3: an existing user invited to a second org is not a member of it after a new sign-in', async () => {
    const a = (await createOrg(t, 'Br3 A', 'br3-a')).id;
    const b = (await createOrg(t, 'Br3 B', 'br3-b')).id;
    await inviteAndLogin(t, a, 'br3-user', 'viewer', { type: 'org' });
    const inv = await invite(t, b, 'br3-user@dev.local', 'member', { type: 'org' });
    const res = await devLogin('br3-user');
    expect(res.statusCode).toBe(302);
    const userId = await userIdOf(t, 'br3-user');
    const orgs = await t.db.pool.query('select organization_id from member where user_id = $1', [userId]);
    expect(orgs.rows.map((r) => r.organization_id)).toEqual([a]);
    const mine = await myInvitations(t, cookieOf(res));
    expect(mine.items.map((i) => i.id)).toEqual([inv.id]);
  });

  it('BR-43: a user in orgs A (joined first) and B gets A as the active org in a new session', async () => {
    const a = (await createOrg(t, 'Br43 A', 'br43-a')).id;
    const b = (await createOrg(t, 'Br43 B', 'br43-b')).id;
    const cookie = await inviteAndLogin(t, a, 'br43-user', 'viewer', { type: 'org' });
    const inv = await invite(t, b, 'br43-user@dev.local', 'member', { type: 'org' });
    expect((await acceptInvite(t, cookie, inv.id)).statusCode).toBe(200);
    const res = await devLogin('br43-user');
    const sess = await t.app.inject({ method: 'GET', url: '/auth/get-session', headers: { cookie: cookieOf(res) } });
    expect(sess.json().session.activeOrganizationId).toBe(a);
  });

  it('BR-1: an uninvited GitHub account is sent back to /sign-in?error=no_invitation and no user row is made', async () => {
    const location = await githubCallback(t, {
      id: 424242,
      login: 'stranger',
      email: 'stranger@example.com',
      verified: true,
    });
    expect(location.pathname).toBe('/sign-in');
    expect(location.searchParams.get('error')).toBe(NO_INVITATION_CODE);
    expect(await usersWithEmail(t, 'stranger@example.com')).toHaveLength(0);
  });

  it('BR-1/BR-2: an invited GitHub account with a verified email signs up with no membership and the invitation still pending', async () => {
    const orgId = (await createOrg(t, 'Gh Invited', 'gh-invited')).id;
    const inv = await invite(t, orgId, 'ghinvited@example.com', 'viewer', { type: 'org' });
    const location = await githubCallback(t, {
      id: 424243,
      login: 'ghinvited',
      email: 'ghinvited@example.com',
      verified: true,
    });
    expect(location.searchParams.get('error')).toBeNull();
    expect(location.pathname).toBe('/');
    const users = await usersWithEmail(t, 'ghinvited@example.com');
    expect(users).toHaveLength(1);
    expect((await t.db.pool.query('select 1 from member where user_id = $1', [users[0]?.id])).rows).toHaveLength(0);
    const pending = await withOrg(t.db, orgId, (tx) =>
      tx.execute(sql`select status from invitations where id = ${inv.id}`),
    );
    expect(pending.rows.map((r) => r.status)).toEqual(['pending']);
  });

  it('BR-39: an invited GitHub account whose email is unverified is refused with LOGIN_EMAIL_NOT_VERIFIED and no user row', async () => {
    const orgId = (await createOrg(t, 'Gh Unverified', 'gh-unverified')).id;
    await invite(t, orgId, 'ghunverified@example.com', 'viewer', { type: 'org' });
    const location = await githubCallback(t, {
      id: 424244,
      login: 'ghunverified',
      email: 'ghunverified@example.com',
      verified: false,
    });
    expect(location.pathname).toBe('/sign-in');
    expect(location.searchParams.get('error')).toBe('LOGIN_EMAIL_NOT_VERIFIED');
    expect(await usersWithEmail(t, 'ghunverified@example.com')).toHaveLength(0);
  });

  it('a second dev-login for the same handle creates no second user or org', async () => {
    const res = await devLogin('alice');
    expect(res.statusCode).toBe(302);
    expect(res.headers['location']).toBe('/');
    const users = await t.db.pool.query('select id from "user" where email = \'alice@dev.local\'');
    expect(users.rows).toHaveLength(1);
    const members = await t.db.pool.query('select 1 from member where user_id = $1', [users.rows[0]?.id]);
    expect(members.rows).toHaveLength(1);
  });

  it('GET /api/projects without a cookie is a 401 problem; with a cookie it is 200', async () => {
    const anon = await t.app.inject({ method: 'GET', url: '/api/projects' });
    expect(anon.statusCode).toBe(401);
    expect(anon.headers['content-type']).toContain('application/problem+json');
    const { cookie } = await ownerOfNewOrg('auth-alice');
    const ok = await t.app.inject({ method: 'GET', url: '/api/projects', headers: { cookie } });
    expect(ok.statusCode).toBe(200);
    expect(expectContract('projects.list', ok)).toEqual({ items: [], page: 1, pageSize: 20, total: 0 });
  });

  it('forwards /auth/* to better-auth (get-session with the dev cookie)', async () => {
    const { cookie } = await ownerOfNewOrg('auth-sess');
    const res = await t.app.inject({ method: 'GET', url: '/auth/get-session', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.email).toBe('auth-sess@dev.local');
    const anon = await t.app.inject({ method: 'GET', url: '/auth/get-session' });
    expect(anon.json()).toBeNull();
  });

  it('keeps docs and health public', async () => {
    expect((await t.app.inject({ method: 'GET', url: '/api/docs/json' })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
  });

  it.each(['https://evil.example', '//evil.example', '/\\evil.example', 'evil', '/a\r\nb'])(
    'rejects redirect %j with 400',
    async (redirect) => {
      const res = await devLogin('mallory', redirect);
      expect(res.statusCode).toBe(400);
      expect(res.headers['content-type']).toContain('application/problem+json');
      expect(res.headers['set-cookie']).toBeUndefined();
    },
  );

  it('rejects an invalid handle with 400', async () => {
    expect((await devLogin('Bad Handle!')).statusCode).toBe(400);
  });

  it('blocks better-auth organization mutation endpoints but dev-login still works', async () => {
    const { cookie } = await ownerOfNewOrg('auth-block');
    const res = await t.app.inject({
      method: 'POST',
      url: '/auth/organization/create',
      headers: { cookie },
      payload: { name: 'x', slug: 'x-org' },
    });
    expect(res.statusCode).toBe(404);
    expect((await devLogin('auth-block')).statusCode).toBe(302);
  });

  it('a member with no assignment gets no member emails from the organization plugin read endpoints', async () => {
    const { cookie: ownerCookie, orgId } = await ownerOfNewOrg('leak-owner');
    const cookie = await inviteAndLogin(t, orgId, 'leak-locked', 'viewer', { type: 'org' });
    const userId = await userIdOf(t, 'leak-locked');
    await revoke(t, orgId, (await grant(t, orgId, userId, 'viewer', { type: 'org' })).id);
    // The RBAC route refuses this user, so the plugin must not hand out what that route withholds.
    expect(
      (await t.app.inject({ method: 'GET', url: `/api/orgs/${orgId}/members`, headers: { cookie } })).statusCode,
    ).toBe(403);
    for (const url of [
      `/auth/organization/list-members?organizationId=${orgId}`,
      `/auth/organization/get-full-organization?organizationId=${orgId}`,
    ]) {
      const res = await t.app.inject({ method: 'GET', url, headers: { cookie } });
      expect(res.body, url).not.toContain('@dev.local');
      expect(res.statusCode, url).toBe(404);
    }
    // The owner is a member too, and the plugin answers it nothing either: the surface is closed for everyone.
    const asOwner = await t.app.inject({
      method: 'GET',
      url: `/auth/organization/list-members?organizationId=${orgId}`,
      headers: { cookie: ownerCookie },
    });
    expect(asOwner.statusCode).toBe(404);
  });

  /** The allow-list, written out here on purpose: the test must not read it from the code it checks. */
  const OPEN_AUTH_PATHS = [
    '/get-session',
    '/sign-in/social',
    '/callback/github',
    '/sign-out',
    '/organization/list',
    '/organization/set-active',
    '/ok',
    '/error',
    '/link-social',
    '/unlink-account',
    '/list-accounts',
  ];

  it('N-1: answers only the allow-listed better-auth routes and 404 (problem body) for every other one', async () => {
    const { cookie } = await ownerOfNewOrg('auth-surface');
    const auth = t.app.get(AUTH, { strict: false });
    const endpointPaths = Object.values(auth.api as Record<string, { path?: unknown }>)
      .map((endpoint) => endpoint.path)
      .filter((p): p is string => typeof p === 'string')
      .map((p) => p.replace(/:[A-Za-z]+/g, 'x'));
    // Guards the enumeration itself: better-auth installs dozens of endpoints, not zero.
    expect(endpointPaths.length).toBeGreaterThan(40);
    const open = new Set(OPEN_AUTH_PATHS);
    const answered: string[] = [];
    for (const path of new Set([...endpointPaths, ...OPEN_AUTH_PATHS])) {
      for (const method of ['GET', 'POST'] as const) {
        const res = await t.app.inject({
          method,
          url: `/auth${path}`,
          headers: { cookie },
          ...(method === 'POST' ? { payload: {} } : {}),
        });
        const isOpen = open.has(path) || path.startsWith('/callback/');
        if (res.statusCode !== 404) answered.push(`${method} ${path}`);
        if (!isOpen) {
          expect(res.statusCode, `${method} ${path}`).toBe(404);
          expect(res.headers['content-type'], `${method} ${path}`).toContain('application/problem+json');
        }
      }
    }
    // Every listed path is reachable (some other status than the router's 404) for at least one method.
    for (const path of OPEN_AUTH_PATHS) {
      expect(
        answered.some((a) => a.endsWith(` ${path}`)),
        path,
      ).toBe(true);
    }
    expect(answered.every((a) => OPEN_AUTH_PATHS.some((p) => a.endsWith(` ${p}`)) || a.includes(' /callback/'))).toBe(
      true,
    );
  });

  let variantOwner: Promise<string> | undefined;
  const variantCookie = (): Promise<string> => (variantOwner ??= ownerOfNewOrg('auth-variant').then((o) => o.cookie));

  it.each([
    '/auth/./sign-in/email',
    '/auth/x/../sign-up/email',
    '/auth/%2e/sign-in/email',
    '/auth/sign-in/email/',
    '/auth//sign-in/email',
    '/auth/Sign-In/Email',
    '/auth/organization/create/',
    '/auth/Organization/Delete',
    '/auth/organization/List-Members',
    '/auth/organization/list-members/',
    '/auth/organization/./get-full-organization',
    '/auth/organization/%2e/get-full-organization',
    '/auth//organization/list-members',
    '/auth/organization//list-members',
    '/auth/organization',
    '/auth/update-user',
    '/auth/list-sessions',
    '/auth/./list-sessions',
    '/auth/callback',
    '/auth/callback/a/b',
    '/auth/Dev-Login',
  ])('N-1: %s answers 404 after path normalization', async (url) => {
    const cookie = await variantCookie();
    for (const method of ['GET', 'POST'] as const) {
      const res = await t.app.inject({
        method,
        url,
        headers: { cookie },
        ...(method === 'POST' ? { payload: { email: 'a@dev.local', password: 'password1234', name: 'x' } } : {}),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
  });

  it('N-4: set-active to an org the user is not a member of is 403 and the active org stays', async () => {
    const { cookie, orgId } = await ownerOfNewOrg('auth-setactive');
    const foreignOrgId = (await createOrg(t, 'Foreign', 'auth-foreign')).id;
    const res = await t.app.inject({
      method: 'POST',
      url: '/auth/organization/set-active',
      headers: { cookie },
      payload: { organizationId: foreignOrgId },
    });
    expect(res.statusCode).toBe(403);
    const session = await t.app.inject({ method: 'GET', url: '/auth/get-session', headers: { cookie } });
    expect(session.json<{ session: { activeOrganizationId: string } }>().session.activeOrganizationId).toBe(orgId);
  });

  describe('set-active (N-4)', () => {
    const activeOf = async (cookie: string): Promise<string | null | undefined> => {
      const res = await t.app.inject({ method: 'GET', url: '/auth/get-session', headers: { cookie } });
      return res.json<{ session: { activeOrganizationId?: string | null } }>().session.activeOrganizationId;
    };
    const setActive = (cookie: string, payload: Record<string, unknown>) =>
      t.app.inject({ method: 'POST', url: '/auth/organization/set-active', headers: { cookie }, payload });

    it.each([
      ['sa-slug', 'a foreign slug', (slug: string): Record<string, unknown> => ({ organizationSlug: slug })],
      [
        'sa-empty',
        'an empty id and a foreign slug',
        (slug: string): Record<string, unknown> => ({ organizationId: '', organizationSlug: slug }),
      ],
    ])('refuses %s (%s) with 403 and leaves the session as it was', async (handle, _name, payload) => {
      const { cookie, orgId } = await ownerOfNewOrg(handle);
      await createOrg(t, 'Foreign', `${handle}-foreign`);
      expect(await activeOf(cookie)).toBe(orgId);
      const res = await setActive(cookie, payload(`${handle}-foreign`));
      expect(res.statusCode).toBe(403);
      expect(await activeOf(cookie)).toBe(orgId);
    });

    it.each([
      ['sa-fb-none', 'no id and no slug', {}],
      ['sa-fb-empty', 'an empty id', { organizationId: '' }],
    ])(
      'refuses %s (%s) for a removed member with the library 403 body and leaves the session as it was',
      async (handle, _name, payload) => {
        const { cookie, orgId } = await ownerOfNewOrg(handle);
        await t.db.pool.query('delete from member where organization_id = $1', [orgId]);
        expect(await activeOf(cookie)).toBe(orgId);
        const res = await setActive(cookie, payload);
        expect(res.statusCode).toBe(403);
        expect(res.json<{ message: string; code: string }>()).toEqual({
          message: 'User is not a member of the organization',
          code: 'USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION',
        });
        expect(await activeOf(cookie)).toBe(orgId);
      },
    );

    it('refuses a foreign id with the library error code and message', async () => {
      const { cookie } = await ownerOfNewOrg('sa-body');
      const foreignOrgId = (await createOrg(t, 'Foreign', 'sa-body-foreign')).id;
      const res = await setActive(cookie, { organizationId: foreignOrgId });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({
        message: 'User is not a member of the organization',
        code: 'USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION',
      });
    });

    it('refuses an unknown id with 403 (no org-existence oracle) and leaves the session as it was', async () => {
      const { cookie, orgId } = await ownerOfNewOrg('sa-unk-id');
      expect(await activeOf(cookie)).toBe(orgId);
      const res = await setActive(cookie, { organizationId: '00000000-0000-4000-8000-000000000000' });
      expect(res.statusCode).toBe(403);
      expect(await activeOf(cookie)).toBe(orgId);
    });

    it('answers the library 400 for an unknown slug and leaves the session as it was', async () => {
      const { cookie, orgId } = await ownerOfNewOrg('sa-unk-slug');
      expect(await activeOf(cookie)).toBe(orgId);
      const res = await setActive(cookie, { organizationSlug: 'sa-nope' });
      expect(res.statusCode).toBe(400);
      expect(await activeOf(cookie)).toBe(orgId);
    });

    it('clears the active org for a null id and ignores a foreign slug', async () => {
      const { cookie, orgId } = await ownerOfNewOrg('sa-null');
      await createOrg(t, 'Foreign', 'sa-foreign-null');
      expect(await activeOf(cookie)).toBe(orgId);
      const res = await setActive(cookie, { organizationId: null, organizationSlug: 'sa-foreign-null' });
      expect(res.statusCode).toBe(200);
      expect(await activeOf(cookie)).toBeFalsy();
    });

    it('switches the active org to one the user is a member of', async () => {
      const { cookie, orgId } = await ownerOfNewOrg('sa-member');
      const secondId = (await createOrg(t, 'Second', 'sa-second')).id;
      await inviteAndLogin(t, secondId, 'sa-member', 'viewer', { type: 'org' });
      expect(await activeOf(cookie)).toBe(orgId);
      const res = await setActive(cookie, { organizationSlug: 'sa-second' });
      expect(res.statusCode).toBe(200);
      expect(await activeOf(cookie)).toBe(secondId);
    });
  });

  it('returns 403 when the active organization is not one the user belongs to', async () => {
    const { cookie } = await ownerOfNewOrg('carol');
    const otherOrgId = (await createOrg(t, 'Other', 'other-org')).id;
    // The point of this test: point a session at an org its user has no membership in.
    await t.db.pool.query(
      `update session set active_organization_id = $1 where user_id = (select id from "user" where handle = 'carol')`,
      [otherOrgId],
    );
    const res = await t.app.inject({ method: 'GET', url: '/api/projects', headers: { cookie } });
    expect(res.statusCode).toBe(403);
  });

  it('audits mutations with the body redacted (no value/token/secret/password keys)', async () => {
    const { cookie, orgId } = await ownerOfNewOrg('dave');
    const { projectId } = await makeProject(t, cookie, await installFake(t, cookie));
    const agent = await t.app.inject({ method: 'GET', url: `/api/projects/${projectId}/agent`, headers: { cookie } });
    const agentId = (agent.json() as { id: string }).id;
    const res = await t.app.inject({
      method: 'PUT',
      url: `/api/agents/${agentId}/credential`,
      headers: { cookie },
      payload: {
        type: 'api_key',
        value: 'sk-super-secret',
        nested: [{ token: 't', keep: 1 }],
        password: 'p',
      },
    });
    expect(res.statusCode).toBe(200);
    // audit_log is RLS-forced: read it through the org context.
    const found = await withOrg(t.db, orgId, (tx) =>
      tx.execute(
        sql`select action, target_type, target_id, payload, actor_user_id from audit_log where action like 'PUT %'`,
      ),
    );
    expect(found.rows).toHaveLength(1);
    const row = found.rows[0] as Record<string, unknown>;
    expect(row['action']).toBe('PUT agents.putCredential');
    expect(row['target_type']).toBe('agents');
    expect(row['target_id']).toBe(agentId);
    expect(row['actor_user_id']).toEqual(expect.any(String));
    expect(row['payload']).toEqual({ type: 'api_key', nested: [{ keep: 1 }] });
    expect(JSON.stringify(row['payload'])).not.toContain('sk-super-secret');
  });

  it('does not audit GETs', async () => {
    const { cookie, orgId } = await ownerOfNewOrg('erin');
    await t.app.inject({ method: 'GET', url: '/api/projects', headers: { cookie } });
    const found = await withOrg(t.db, orgId, (tx) =>
      tx.execute(sql`select action from audit_log where action like 'GET %'`),
    );
    expect(found.rows).toHaveLength(0);
  });
});

describe('client address handed to better-auth', () => {
  async function seenClientIp(opts: {
    remoteAddress: string;
    headers?: Record<string, string>;
  }): Promise<string | null> {
    const facade = t.app.get<AuthFacade>(AUTH, { strict: false });
    const spy = vi.spyOn(facade, 'handler');
    try {
      await t.app.inject({ method: 'GET', url: '/auth/get-session', ...opts });
      const request = spy.mock.calls[0]?.[0];
      return request?.headers.get(CLIENT_IP_HEADER) ?? null;
    } finally {
      spy.mockRestore();
    }
  }

  it('is the socket address, and a client cannot set it or pick one through X-Forwarded-For', async () => {
    expect(
      await seenClientIp({
        remoteAddress: '203.0.113.7',
        headers: { [CLIENT_IP_HEADER]: '198.51.100.1', 'x-forwarded-for': '198.51.100.2' },
      }),
    ).toBe('203.0.113.7');
  });
});

describe('client address behind a trusted proxy', () => {
  it('reads X-Forwarded-For from a peer in TRUSTED_PROXY_CIDRS only', async () => {
    const proxied = await createTestApp({ env: { TRUSTED_PROXY_CIDRS: '10.1.0.0/16' } });
    try {
      const facade = proxied.app.get<AuthFacade>(AUTH, { strict: false });
      const seen = async (remoteAddress: string, forwarded: string): Promise<string | null> => {
        const spy = vi.spyOn(facade, 'handler');
        try {
          await proxied.app.inject({
            method: 'GET',
            url: '/auth/get-session',
            remoteAddress,
            headers: { 'x-forwarded-for': forwarded },
          });
          return spy.mock.calls[0]?.[0].headers.get(CLIENT_IP_HEADER) ?? null;
        } finally {
          spy.mockRestore();
        }
      };
      expect(await seen('10.1.2.3', '198.51.100.9, 10.1.0.7')).toBe('198.51.100.9');
      expect(await seen('10.2.2.3', '198.51.100.9')).toBe('10.2.2.3');
    } finally {
      await proxied.close();
    }
  });
});

describe('dev login from another machine', () => {
  it('404s dev-login and the fake OIDC issuer for a client that is not on this machine', async () => {
    for (const remoteAddress of ['192.168.1.20', '10.0.0.5', '::ffff:192.168.1.20', 'fe80::1']) {
      const login = await t.app.inject({ method: 'GET', url: '/auth/dev-login?handle=lanuser', remoteAddress });
      expect(login.statusCode).toBe(404);
      expect(login.headers['set-cookie']).toBeUndefined();
      const issuer = await t.app.inject({
        method: 'GET',
        url: '/dev/oidc/.well-known/openid-configuration',
        remoteAddress,
      });
      expect(issuer.statusCode).toBe(404);
    }
  });

  it('a forwarded header does not make a remote client local', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/auth/dev-login?handle=lanuser',
      remoteAddress: '192.168.1.20',
      headers: { 'x-forwarded-for': '127.0.0.1' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('lets a loopback client in, IPv6 and IPv4-mapped included', async () => {
    for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      const res = await t.app.inject({ method: 'GET', url: '/auth/dev-login?handle=localuser', remoteAddress });
      expect(res.statusCode).toBe(302);
    }
  });
});

describe('auth with dev login disabled', () => {
  it('404s dev-login and the email endpoints', async () => {
    const off = await createTestApp({ env: { AUTH_DEV_LOGIN: 'false' } });
    try {
      expect((await off.app.inject({ method: 'GET', url: '/auth/dev-login?handle=x' })).statusCode).toBe(404);
      expect(
        (await off.app.inject({ method: 'GET', url: '/auth/dev-login?handle=Bad%20!&redirect=//x' })).statusCode,
      ).toBe(404);
      expect(
        (
          await off.app.inject({
            method: 'POST',
            url: '/auth/sign-in/email',
            payload: { email: 'a@b.co', password: 'x' },
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await off.close();
    }
  });
});

describe('platform admin sign-up (BR-25)', () => {
  let a: TestApp;
  beforeAll(async () => {
    a = await createTestApp({ pg: await startPg(), seedDevAdmin: false });
  });
  afterAll(async () => {
    const { pg } = a;
    await a.close();
    await pg.stop();
  });

  const devLoginOn = (handle: string) => a.app.inject({ method: 'GET', url: `/auth/dev-login?handle=${handle}` });
  const failLookup = () => {
    const realQuery = a.db.pool.query.bind(a.db.pool) as (...args: unknown[]) => Promise<unknown>;
    return vi.spyOn(a.db.pool, 'query').mockImplementation(((...args: unknown[]) => {
      const first = args[0];
      const text = typeof first === 'string' ? first : (first as { text?: string } | undefined)?.text;
      return typeof text === 'string' && text.includes('platform_admins')
        ? Promise.reject(new Error('lookup down'))
        : realQuery(...args);
    }) as never);
  };

  it('dev-login admin is refused while no entry exists, a seeded ops is let in and is platform admin', async () => {
    const refused = await devLoginOn('admin');
    expect(refused.statusCode).toBe(302);
    expect(new URL(String(refused.headers['location']), 'http://x').searchParams.get('error')).toBe(NO_INVITATION_CODE);
    expect(await usersWithEmail(a, 'admin@dev.local')).toHaveLength(0);

    await seedPlatformAdmin(a.db, 'ops@dev.local');
    const cookie = cookieOf(await devLoginOn('ops'));
    expect(cookie).not.toBe('');
    const me = await a.app.inject({ method: 'GET', url: '/api/me/access', headers: { cookie } });
    expect(me.json<{ platformAdmin: boolean }>().platformAdmin).toBe(true);
  });

  it('BR-25: a seeded GitHub account with a verified email and no invitation signs up and is platform admin', async () => {
    await seedPlatformAdmin(a.db, 'ghadmin@example.com');
    const location = await githubCallback(a, {
      id: 424245,
      login: 'ghadmin',
      email: 'ghadmin@example.com',
      verified: true,
    });
    expect(location.searchParams.get('error')).toBeNull();
    expect(await usersWithEmail(a, 'ghadmin@example.com')).toHaveLength(1);
    const created = (
      await a.db.pool.query('select email, email_verified from "user" where email = $1', ['ghadmin@example.com'])
    ).rows[0] as { email: string; email_verified: boolean };
    expect(await isPlatformAdmin(a.db, { email: created.email, emailVerified: created.email_verified })).toBe(true);
  });

  it('a seeded GitHub account with an unverified email is refused with LOGIN_EMAIL_NOT_VERIFIED and no user row', async () => {
    await seedPlatformAdmin(a.db, 'ghunv-pa@example.com');
    const location = await githubCallback(a, {
      id: 424246,
      login: 'ghunvpa',
      email: 'ghunv-pa@example.com',
      verified: false,
    });
    expect(location.pathname).toBe('/sign-in');
    expect(location.searchParams.get('error')).toBe('LOGIN_EMAIL_NOT_VERIFIED');
    expect(await usersWithEmail(a, 'ghunv-pa@example.com')).toHaveLength(0);
  });

  it('a seeded email whose entry is deleted before first sign-in is refused', async () => {
    await seedPlatformAdmin(a.db, 'ghgone@example.com');
    await a.db.pool.query('delete from platform_admins where email = $1', ['ghgone@example.com']);
    const location = await githubCallback(a, {
      id: 424247,
      login: 'ghgone',
      email: 'ghgone@example.com',
      verified: true,
    });
    expect(location.pathname).toBe('/sign-in');
    expect(location.searchParams.get('error')).toBe(NO_INVITATION_CODE);
    expect(await usersWithEmail(a, 'ghgone@example.com')).toHaveLength(0);
  });

  it('a failing platform_admins lookup at sign-up refuses and creates no user', async () => {
    await seedPlatformAdmin(a.db, 'ghdown@example.com');
    const spy = failLookup();
    try {
      const location = await githubCallback(a, {
        id: 424248,
        login: 'ghdown',
        email: 'ghdown@example.com',
        verified: true,
      });
      expect(location.pathname).toBe('/sign-in');
      expect(location.searchParams.get('error')).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(await usersWithEmail(a, 'ghdown@example.com')).toHaveLength(0);
  });
});

describe('OIDC sign-in (ADR 0103)', () => {
  const issuer = 'https://idp.example.test';
  const provider = { id: 'oidc-okta', name: 'Okta', issuer, clientId: 'okta-client', clientSecret: 'okta-secret' };
  const seedOkta = (app: TestApp) =>
    ensureMethod(app, {
      pluginId: 'oidc',
      slug: provider.id,
      name: provider.name,
      config: { issuer, clientId: provider.clientId },
      clientSecret: provider.clientSecret,
    });

  /**
   * Signs in through the OIDC callback against an in-memory issuer (no network) and returns where the browser is sent.
   * With `linkAs` (a session cookie) it runs an explicit link through `link-social` for that signed-in person instead.
   */
  async function oidcCallback(
    app: TestApp,
    claims: OidcClaims,
    linkAs?: string,
    userinfoStatus?: number,
  ): Promise<URL> {
    const stub = createOidcStub(issuer, provider.clientId);
    await seedOkta(app);
    const social = await facadeFor(app);
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
        const answered =
          userinfoStatus !== undefined && url === `${issuer}/userinfo`
            ? new Response('{}', { status: userinfoStatus })
            : stub.handle(url, init);
        return answered === undefined ? realFetch(input as Request, init) : Promise.resolve(answered);
      }),
    );
    try {
      const base = 'http://localhost:5173/auth';
      const start = await social.handler(
        new Request(`${base}/${linkAs === undefined ? 'sign-in/social' : 'link-social'}`, {
          method: 'POST',
          headers: {
            origin: 'http://localhost:5173',
            'content-type': 'application/json',
            ...(linkAs === undefined ? {} : { cookie: linkAs }),
          },
          body: JSON.stringify({ provider: provider.id, callbackURL: '/', errorCallbackURL: '/sign-in' }),
        }),
      );
      expect(start.status).toBe(200);
      const authorizeUrl = new URL(((await start.json()) as { url: string }).url);
      const state = authorizeUrl.searchParams.get('state');
      expect(state).not.toBeNull();
      // better-auth 1.7 binds the id token to the sign-in with a nonce: the issuer echoes the one it was asked for.
      const nonce = authorizeUrl.searchParams.get('nonce');
      expect(nonce, 'the authorize url carries a nonce').not.toBeNull();
      stub.next(claims, nonce);
      const cookie = [
        ...(linkAs === undefined ? [] : [linkAs]),
        ...start.headers.getSetCookie().map((c) => c.split(';')[0]),
      ].join('; ');
      // The api's request id middleware wraps every request; the redirect of a refusal carries that id.
      const done = await requestContext.run({ requestId: 'req-oidc-test' }, () =>
        social.handler(new Request(`${base}/callback/${provider.id}?code=x&state=${state}`, { headers: { cookie } })),
      );
      expect(done.status).toBe(302);
      return new URL(done.headers.get('location') ?? '', 'http://localhost:5173');
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it('BR-25: an invited verified OIDC email signs in with one user', async () => {
    const orgId = (await createOrg(t, 'Oidc Invited', 'oidc-invited')).id;
    await invite(t, orgId, 'oidcinvited@example.com', 'viewer', { type: 'org' });
    const location = await oidcCallback(t, {
      sub: 'sub-invited',
      email: 'oidcinvited@example.com',
      email_verified: true,
    });
    expect(location.searchParams.get('error')).toBeNull();
    expect(location.pathname).toBe('/');
    expect(await usersWithEmail(t, 'oidcinvited@example.com')).toHaveLength(1);
    const accounts = await t.db.pool.query(
      "select 1 from account where provider_id = 'oidc-okta' and account_id = 'sub-invited'",
    );
    expect(accounts.rows).toHaveLength(1);
  });

  it('BR-17: a provider answering 500 for the profile sends the person back to the sign-in page with unable_to_get_user_info', async () => {
    const orgId = (await createOrg(t, 'Oidc Down', 'oidc-down')).id;
    await invite(t, orgId, 'oidcdown@example.com', 'viewer', { type: 'org' });
    const location = await oidcCallback(
      t,
      { sub: 'sub-down', email: 'oidcdown@example.com', email_verified: true },
      undefined,
      500,
    );
    expect(location.pathname).toBe('/sign-in');
    expect(location.searchParams.get('error')).toBe('unable_to_get_user_info');
    expect(await usersWithEmail(t, 'oidcdown@example.com')).toHaveLength(0);
  });

  it('BR-39: email_verified false is refused with LOGIN_EMAIL_NOT_VERIFIED and creates no user', async () => {
    const orgId = (await createOrg(t, 'Oidc Unverified', 'oidc-unverified')).id;
    await invite(t, orgId, 'oidcunverified@example.com', 'viewer', { type: 'org' });
    const location = await oidcCallback(t, {
      sub: 'sub-unverified',
      email: 'oidcunverified@example.com',
      email_verified: false,
    });
    expect(location.pathname).toBe('/sign-in');
    expect(location.searchParams.get('error')).toBe('LOGIN_EMAIL_NOT_VERIFIED');
    expect(location.searchParams.get('requestId'), 'the page can show the request id').toBe('req-oidc-test');
    expect(await usersWithEmail(t, 'oidcunverified@example.com')).toHaveLength(0);
  });

  it.each([
    ['too long', 'a'.repeat(60)],
    ['control characters', 'bad\u0007name'],
    ['empty', ''],
  ])('a %s handle from the provider is dropped and the email local part is used', async (label, claimed) => {
    const slug = label.replace(/\W+/g, '-');
    const email = `hostile.${slug}@example.com`;
    const orgId = (await createOrg(t, `Oidc Hostile ${label}`, `oidc-hostile-${slug}`)).id;
    await invite(t, orgId, email, 'viewer', { type: 'org' });
    const location = await oidcCallback(t, {
      sub: `sub-hostile-${slug}`,
      email,
      email_verified: true,
      preferred_username: claimed,
    });
    expect(location.searchParams.get('error')).toBeNull();
    const row = await t.db.pool.query('select handle from "user" where email = $1', [email]);
    expect(row.rows).toEqual([{ handle: `hostile.${slug}` }]);
  });

  it('a valid handle from the provider is kept as user.handle', async () => {
    const orgId = (await createOrg(t, 'Oidc Handle', 'oidc-handle')).id;
    await invite(t, orgId, 'kept.person@example.com', 'viewer', { type: 'org' });
    const location = await oidcCallback(t, {
      sub: 'sub-kept',
      email: 'kept.person@example.com',
      email_verified: true,
      preferred_username: 'kept_name-1',
    });
    expect(location.searchParams.get('error')).toBeNull();
    const row = await t.db.pool.query('select handle from "user" where email = $1', ['kept.person@example.com']);
    expect(row.rows).toEqual([{ handle: 'kept_name-1' }]);
  });

  it('BR-26: an email matching an existing user is refused with EMAIL_ALREADY_USED and no second user', async () => {
    expect((await devLogin('admin')).statusCode).toBe(302);
    const before = await usersWithEmail(t, 'admin@dev.local');
    expect(before).toHaveLength(1);
    const location = await oidcCallback(t, { sub: 'sub-admin', email: 'admin@dev.local', email_verified: true });
    expect(location.pathname).toBe('/sign-in');
    expect(location.searchParams.get('error')).toBe('EMAIL_ALREADY_USED');
    expect(await usersWithEmail(t, 'admin@dev.local')).toHaveLength(1);
    const accounts = await t.db.pool.query(
      "select 1 from account where provider_id = 'oidc-okta' and account_id = 'sub-admin'",
    );
    expect(accounts.rows).toHaveLength(0);
  });

  it('account linking is on with implicit linking off, so explicit links work and sign-in by email match stays refused', async () => {
    await seedOkta(t);
    const linking = (await facadeFor(t)).current().options.account?.accountLinking;
    expect(linking?.enabled).toBe(true);
    expect(linking?.disableImplicitLinking).toBe(true);
  });

  it('an explicit link by the signed-in owner of the email adds the OIDC account to that person (BR-26 is for sign-in only)', async () => {
    const { cookie } = await ownerOfNewOrg('oidc-linker');
    const location = await oidcCallback(
      t,
      { sub: 'sub-linker', email: 'oidc-linker@dev.local', email_verified: true },
      cookie,
    );
    expect(location.searchParams.get('error')).toBeNull();
    expect(location.pathname).toBe('/');
    const owner = await userIdOf(t, 'oidc-linker');
    const accounts = await t.db.pool.query(
      "select user_id from account where provider_id = 'oidc-okta' and account_id = 'sub-linker'",
    );
    expect(accounts.rows).toEqual([{ user_id: owner }]);
    expect(await usersWithEmail(t, 'oidc-linker@dev.local')).toHaveLength(1);
  });

  it('an explicit link whose verified email belongs to another person is refused with EMAIL_ALREADY_USED', async () => {
    const { cookie } = await ownerOfNewOrg('oidc-linker-two');
    await ownerOfNewOrg('oidc-other');
    const location = await oidcCallback(
      t,
      { sub: 'sub-steal', email: 'oidc-other@dev.local', email_verified: true },
      cookie,
    );
    expect(location.pathname).toBe('/sign-in');
    expect(location.searchParams.get('error')).toBe('EMAIL_ALREADY_USED');
    const accounts = await t.db.pool.query(
      "select 1 from account where provider_id = 'oidc-okta' and account_id = 'sub-steal'",
    );
    expect(accounts.rows).toHaveLength(0);
  });

  it('BR-27: an existing GitHub user signs in as before and keeps one better-auth GitHub account row', async () => {
    const orgId = (await createOrg(t, 'Gh Again', 'gh-again')).id;
    await invite(t, orgId, 'ghagain@example.com', 'viewer', { type: 'org' });
    const profile = { id: 424250, login: 'ghagain', email: 'ghagain@example.com', verified: true };
    expect((await githubCallback(t, profile)).searchParams.get('error')).toBeNull();
    const second = await githubCallback(t, profile);
    expect(second.searchParams.get('error')).toBeNull();
    expect(second.pathname).toBe('/');
    expect(await usersWithEmail(t, 'ghagain@example.com')).toHaveLength(1);
    const accounts = await t.db.pool.query(
      "select 1 from account where provider_id = 'github' and account_id = '424250'",
    );
    expect(accounts.rows).toHaveLength(1);
  });

  it('BR-23: unlinking the last account answers 400 FAILED_TO_UNLINK_LAST_ACCOUNT', async () => {
    const { cookie } = await ownerOfNewOrg('last-account');
    // better-auth removes an account by its own id: read the ids from list-accounts.
    const unlink = async (providerId: string) => {
      const listed = await t.app.inject({ method: 'GET', url: '/auth/list-accounts', headers: { cookie } });
      const account = listed.json<{ id: string; providerId: string }[]>().find((a) => a.providerId === providerId);
      return t.app.inject({
        method: 'POST',
        url: '/auth/unlink-account',
        headers: { cookie },
        payload: { accountId: account?.id },
      });
    };
    // Dev-login keeps a `fake` account next to the credential account; remove it so one account is left.
    expect((await unlink('fake')).statusCode).toBe(200);
    const last = await unlink('credential');
    expect(last.statusCode).toBe(400);
    expect(last.json<{ code: string }>().code).toBe('FAILED_TO_UNLINK_LAST_ACCOUNT');
  });

  it('BR-20: signs in through a seeded github method with slug github and reaches the same account', async () => {
    const orgId = (await createOrg(t, 'Gh Slug', 'gh-slug')).id;
    await invite(t, orgId, 'ghslug@example.com', 'viewer', { type: 'org' });
    const profile = { id: 424260, login: 'ghslug', email: 'ghslug@example.com', verified: true };
    expect((await githubCallback(t, profile)).searchParams.get('error')).toBeNull();
    const first = await t.db.pool.query(
      "select user_id from account where provider_id = 'github' and account_id = '424260'",
    );
    expect(first.rows).toHaveLength(1);
    // A rebuilt instance (the method was edited) lands on the very same account row and user.
    expect((await githubCallback(t, profile)).searchParams.get('error')).toBeNull();
    const second = await t.db.pool.query(
      "select user_id from account where provider_id = 'github' and account_id = '424260'",
    );
    expect(second.rows).toEqual(first.rows);
    expect(await usersWithEmail(t, 'ghslug@example.com')).toHaveLength(1);
  });

  it('BR-20: a saved gitlab method (plugin id gitlab) resolves with its saved secret and signs in', async () => {
    const orgId = (await createOrg(t, 'Gl Slug', 'gl-slug')).id;
    await invite(t, orgId, 'glslug@example.com', 'viewer', { type: 'org' });
    await t.db.pool.query('delete from platform_login_methods where slug = $1', ['gitlab']);
    await seedLoginMethod(t.db, t.secrets, {
      pluginId: 'gitlab',
      slug: 'gitlab',
      name: 'GitLab',
      config: { clientId: 'gl-cid' },
      clientSecret: 'gl-secret',
    });
    const social = await facadeFor(t);
    let tokenBody = '';
    const stub = vi.fn((input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      const json = (body: unknown) =>
        Promise.resolve(new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }));
      if (url.endsWith('/oauth/token')) {
        tokenBody = String(init?.body ?? '');
        return json({ access_token: 'tok', token_type: 'bearer' });
      }
      if (url.endsWith('/api/v4/user')) {
        return json({
          id: 424270,
          username: 'glslug',
          name: 'Gl Slug',
          email: 'glslug@example.com',
          confirmed_at: '2026-01-01T00:00:00Z',
        });
      }
      return Promise.reject(new Error(`unexpected fetch ${url}`));
    });
    vi.stubGlobal('fetch', stub);
    try {
      const base = 'http://localhost:5173/auth';
      const start = await social.handler(
        new Request(`${base}/sign-in/social`, {
          method: 'POST',
          headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
          body: JSON.stringify({ provider: 'gitlab', callbackURL: '/', errorCallbackURL: '/sign-in' }),
        }),
      );
      expect(start.status).toBe(200);
      const authorizeUrl = new URL(((await start.json()) as { url: string }).url);
      expect(authorizeUrl.searchParams.get('client_id')).toBe('gl-cid');
      const cookie = start.headers
        .getSetCookie()
        .map((c) => c.split(';')[0])
        .join('; ');
      const done = await social.handler(
        new Request(`${base}/callback/gitlab?code=x&state=${authorizeUrl.searchParams.get('state')}`, {
          headers: { cookie },
        }),
      );
      expect(done.status).toBe(302);
      expect(new URL(done.headers.get('location') ?? '', 'http://localhost:5173').searchParams.get('error')).toBeNull();
      // The secret the exchange sent is the one saved for this row.
      expect(tokenBody).toContain('client_secret=gl-secret');
      const account = await t.db.pool.query(
        "select 1 from account where provider_id = 'gitlab' and account_id = '424270'",
      );
      expect(account.rows).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
      await t.db.pool.query('delete from platform_login_methods where slug = $1', ['gitlab']);
    }
  });

  describe('the email gates hold for every plugin', () => {
    const plugins = BUILTIN_LOGIN_PACKAGES.map((p) => p.manifest.id);
    type Profile = { subject: string; email: string | null; emailVerified: boolean };
    let next: Profile = { subject: 'x', email: null, emailVerified: false };
    // The real manifests and config schemas, with the profile read replaced so every plugin hands the host the same shape.
    const registry = new LoginRegistry(
      BUILTIN_LOGIN_PACKAGES.map((pkg) => ({
        ...pkg,
        create: () => ({
          describe: () => ({
            endpoints: { authorizationUrl: `${issuer}/authorize`, tokenUrl: `${issuer}/token` },
            scopes: [],
            pkce: false,
          }),
          profile: () => Promise.resolve({ ...next, name: null, handle: null }),
        }),
      })),
    );

    async function signIn(pluginId: string, profile: Profile): Promise<URL> {
      const pkg = BUILTIN_LOGIN_PACKAGES.find((p) => p.manifest.id === pluginId);
      if (pkg === undefined) throw new Error(`no plugin ${pluginId}`);
      const config = Object.fromEntries(
        pkg.manifest.fields
          .filter((f) => f.type !== 'secret')
          .map((f) => [f.key, f.type === 'url' ? issuer : f.key === 'clientId' ? 'cid' : 'acme']),
      );
      await t.db.pool.query('delete from platform_login_methods where slug = $1', [pluginId]);
      await seedLoginMethod(t.db, t.secrets, { pluginId, slug: pluginId, name: pluginId, config, clientSecret: 's' });
      next = profile;
      const social = await facadeFor(t, registry);
      vi.stubGlobal(
        'fetch',
        vi.fn(() =>
          Promise.resolve(
            new Response(JSON.stringify({ access_token: 'at', token_type: 'bearer' }), {
              headers: { 'content-type': 'application/json' },
            }),
          ),
        ),
      );
      try {
        const base = 'http://localhost:5173/auth';
        const start = await social.handler(
          new Request(`${base}/sign-in/social`, {
            method: 'POST',
            headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
            body: JSON.stringify({ provider: pluginId, callbackURL: '/', errorCallbackURL: '/sign-in' }),
          }),
        );
        expect(start.status).toBe(200);
        const state = new URL(((await start.json()) as { url: string }).url).searchParams.get('state');
        const cookie = start.headers
          .getSetCookie()
          .map((c) => c.split(';')[0])
          .join('; ');
        const done = await social.handler(
          new Request(`${base}/callback/${pluginId}?code=x&state=${state}`, { headers: { cookie } }),
        );
        expect(done.status).toBe(302);
        return new URL(done.headers.get('location') ?? '', 'http://localhost:5173');
      } finally {
        vi.unstubAllGlobals();
        await t.db.pool.query('delete from platform_login_methods where slug = $1', [pluginId]);
      }
    }

    it.each(plugins)('refuses an unverified email, a missing email and an email already used (%s)', async (id) => {
      const unverified = await signIn(id, { subject: `${id}-1`, email: `${id}-unv@example.com`, emailVerified: false });
      expect(unverified.searchParams.get('error')).toBe('LOGIN_EMAIL_NOT_VERIFIED');
      expect(await usersWithEmail(t, `${id}-unv@example.com`)).toHaveLength(0);

      const missing = await signIn(id, { subject: `${id}-2`, email: null, emailVerified: true });
      expect(missing.searchParams.get('error')).not.toBeNull();

      expect((await devLogin('admin')).statusCode).toBe(302);
      const taken = await signIn(id, { subject: `${id}-3`, email: 'admin@dev.local', emailVerified: true });
      expect(taken.searchParams.get('error')).toBe('EMAIL_ALREADY_USED');
      const accounts = await t.db.pool.query('select 1 from account where provider_id = $1 and account_id = $2', [
        id,
        `${id}-3`,
      ]);
      expect(accounts.rows).toHaveLength(0);
    });
  });

  it('GET /api/auth-methods lists enabled usable methods only, without a session', async () => {
    const pg = await startPg();
    const withMethods = await createTestApp({ pg });
    try {
      const empty = await withMethods.app.inject({ method: 'GET', url: '/api/auth-methods' });
      expect(empty.statusCode).toBe(200);
      expect(empty.json()).toEqual({ setupRequired: true, methods: [] });

      const config = { issuer, clientId: 'okta-client' };
      await seedLoginMethod(withMethods.db, withMethods.secrets, {
        pluginId: 'oidc',
        slug: 'oidc-okta',
        name: 'Okta',
        config,
        clientSecret: 'okta-secret',
      });
      await seedLoginMethod(withMethods.db, withMethods.secrets, {
        pluginId: 'oidc',
        slug: 'oidc-nosecret',
        name: 'No Secret',
        config,
      });
      await seedLoginMethod(withMethods.db, withMethods.secrets, {
        pluginId: 'oidc',
        slug: 'oidc-off',
        name: 'Off',
        config,
        clientSecret: 'off-secret',
        enabled: false,
      });
      withMethods.app.get<AuthFacade>(AUTH).invalidate();
      const res = await withMethods.app.inject({ method: 'GET', url: '/api/auth-methods' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        setupRequired: false,
        methods: [{ id: 'oidc-okta', name: 'Okta', pluginId: 'oidc', logo: expect.any(String) }],
      });
      expect(res.body).not.toContain('okta-secret');
    } finally {
      await withMethods.close();
      await pg.stop();
    }
  });
});
