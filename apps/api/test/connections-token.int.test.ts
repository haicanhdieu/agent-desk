import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectionSecretName } from '@agentdesk/core';
import type { ConnectionDto } from '@agentdesk/contracts';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin, userIdOf } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { createGithubOauthStub } from './helpers/github-oauth-stub';

/**
 * The GitHub App callback runs its own user authorization (BR-38): the code in the callback is exchanged, the token it
 * gives proves which installations the person can see, and nothing of it is kept. The person's Agent Desk sign-in
 * token is never read, so a user who never signed in with GitHub can connect it. GitHub is a stub on the global
 * fetch: no network.
 */

const ENV = { GITHUB_APP_SLUG: 'agent-desk-test', GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'csecret' };
const stub = createGithubOauthStub();
const saved: Record<string, string | undefined> = {};

let t: TestApp;
let counter = 0;

beforeAll(async () => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  stub.install();
  t = await createTestApp({ env: { PROVIDER_PLUGINS: 'github-code,github-board' } });
});
afterAll(async () => {
  await t.close();
  stub.uninstall();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
beforeEach(() => {
  stub.reset();
});

/** A new org with one owner who has never signed in with GitHub. */
async function owner(roleKey: 'owner' | 'member' = 'owner') {
  counter += 1;
  const handle = `gh-${roleKey}-${counter}`;
  const orgId = (await createOrg(t, `Gh ${counter}`, `gh-${counter}`)).id;
  const cookie = await inviteAndLogin(t, orgId, handle, roleKey, { type: 'org' });
  return { cookie, orgId, handle, userId: await userIdOf(t, handle) };
}

const inject = (method: 'GET' | 'POST', url: string, cookie: string, payload?: unknown) =>
  t.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });

/** Installs the App and comes back from GitHub with `code` and the installation id. */
async function connectApp(cookie: string, installation: string, code = 'good-code') {
  const install = await inject('POST', '/api/connections/github/install', cookie, { method: 'app' });
  expect(install.statusCode, install.body).toBe(201);
  const url = new URL((install.json() as { url: string }).url);
  expect(url.origin + url.pathname).toBe('https://github.com/apps/agent-desk-test/installations/new');
  const state = url.searchParams.get('state') ?? '';
  return inject(
    'GET',
    `/api/connections/github/callback?installation_id=${installation}&code=${code}&state=${encodeURIComponent(state)}`,
    cookie,
  );
}

const listOf = async (cookie: string) =>
  expectContract('connections.list', await inject('GET', '/api/connections', cookie)) as ConnectionDto[];

describe('the GitHub App callback runs its own user authorization (BR-38)', () => {
  it('connects for a user who never signed in with GitHub, exchanging the callback code and keeping no token', async () => {
    const o = await owner();
    const cb = await connectApp(o.cookie, '11');
    expect(cb.statusCode, cb.body).toBe(302);
    expect(String(cb.headers['location'])).toMatch(
      new RegExp(`^${t.config.PUBLIC_ORIGIN}/o/gh-${counter}/settings/connections\\?connected=github&connection=`),
    );

    const [conn] = await listOf(o.cookie);
    expect(conn).toMatchObject({
      provider: 'github',
      accountName: 'me',
      health: 'working',
      actingAs: null,
      method: { id: 'app' },
    });

    // The exchange used the code from the callback; the installations call used the token that gave, and only that.
    const exchange = stub.seen.filter((s) => new URL(s.url).pathname === '/login/oauth/access_token');
    expect(exchange).toHaveLength(1);
    expect(JSON.parse(exchange[0]?.body ?? '{}')).toMatchObject({ code: 'good-code', client_id: 'cid' });
    const installs = stub.seen.filter((s) => new URL(s.url).pathname === '/user/installations');
    expect(installs.map((s) => s.authorization)).toEqual([`Bearer ${stub.accessToken}`]);

    // Nothing of the user's token is stored: the connection's secret is empty and the user has no linked account row.
    expect(await t.secrets.get(connectionSecretName(o.orgId, conn?.id ?? ''))).toEqual({});
    expect(
      (await t.db.pool.query("select 1 from account where user_id = $1 and provider_id = 'github'", [o.userId]))
        .rowCount,
    ).toBe(0);
  });

  it('connecting registers no webhook at the provider (BR-4)', async () => {
    const o = await owner();
    const cb = await connectApp(o.cookie, '12');
    expect(cb.statusCode, cb.body).toBe(302);
    expect(stub.seen.filter((s) => /\/hooks/.test(new URL(s.url).pathname))).toEqual([]);
  });

  it("never reads the user's sign-in token, even when they have one", async () => {
    const o = await owner();
    await t.db.pool.query(
      `insert into account (id, account_id, provider_id, user_id, access_token, refresh_token, access_token_expires_at, updated_at)
       values ($1, $2, 'github', $3, 'ghu_signin_token', 'ghr_signin_refresh', now() + interval '1 hour', now())`,
      [`acct-${o.handle}`, `gh-${o.handle}`, o.userId],
    );
    const cb = await connectApp(o.cookie, '11');
    expect(cb.statusCode, cb.body).toBe(302);
    const sent = stub.seen.map((s) => `${s.authorization ?? ''} ${s.body ?? ''}`).join('\n');
    expect(sent).not.toContain('ghu_signin_token');
    expect(sent).not.toContain('ghr_signin_refresh');
    const stored = await t.db.pool.query<{ a: string }>(
      "select access_token a from account where user_id = $1 and provider_id = 'github'",
      [o.userId],
    );
    expect(stored.rows[0]?.a).toBe('ghu_signin_token');
  });

  it('an installation the authorized person cannot see is refused: Connections says so and nothing is saved', async () => {
    const o = await owner();
    const cb = await connectApp(o.cookie, '999');
    expect(cb.statusCode).toBe(302);
    expect(String(cb.headers['location'])).toMatch(/\/settings\/connections\?connectError=github$/);
    expect(await listOf(o.cookie)).toEqual([]);
  });

  it('a code GitHub refuses is refused the same way, and the person sees no token or provider text', async () => {
    stub.reset({ oauth: 'refused' });
    const o = await owner();
    const cb = await connectApp(o.cookie, '11', 'bad-code');
    expect(cb.statusCode).toBe(302);
    expect(String(cb.headers['location'])).toMatch(/connectError=github$/);
    expect(cb.body).not.toContain('bad_verification_code');
    expect(await listOf(o.cookie)).toEqual([]);
  });

  it('a callback with no code or no installation id is refused', async () => {
    const o = await owner();
    const install = await inject('POST', '/api/connections/github/install', o.cookie, { method: 'app' });
    const state = new URL((install.json() as { url: string }).url).searchParams.get('state') ?? '';
    const cb = await inject('GET', `/api/connections/github/callback?state=${encodeURIComponent(state)}`, o.cookie);
    expect(String(cb.headers['location'])).toMatch(/connectError=github$/);
    expect(stub.seen).toHaveLength(0);
  });
});

describe('sync and access (no GitHub call, no sign-in token)', () => {
  it('sync answers the org connections without calling GitHub', async () => {
    const o = await owner();
    await connectApp(o.cookie, '11');
    stub.reset();
    const res = await inject('POST', '/api/connections/github/sync', o.cookie);
    expect(res.statusCode).toBe(201);
    expect(expectContract('connections.sync', res)).toHaveLength(1);
    expect(stub.seen).toHaveLength(0);
  });

  it('a member is refused (403) on install and sync with no GitHub call and nothing linked; another org sees none of it', async () => {
    const o = await owner();
    await connectApp(o.cookie, '11');
    stub.reset();
    const member = await inviteAndLogin(t, o.orgId, `gh-member-${counter}`, 'member', { type: 'org' });
    expect((await inject('POST', '/api/connections/github/install', member, { method: 'app' })).statusCode).toBe(403);
    expect((await inject('POST', '/api/connections/github/sync', member)).statusCode).toBe(403);
    expect(stub.seen).toHaveLength(0);
    const other = await owner();
    expect(await listOf(other.cookie)).toEqual([]);
  });
});
