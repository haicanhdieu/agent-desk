import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LinkStartResponse, LinkedAccountsDto } from '@agentdesk/contracts';
import { signLinkState } from '../src/linked-accounts/link-state';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin, userIdOf } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { installFake } from './helpers/fixtures';
import { PLUGIN_HOST } from '../src/providers/plugin-host.module';
import type { PluginHost } from '@agentdesk/core';

/** Makes the fake code plugin list `dev/demo-1` to `dev/demo-40` on this app's plugin host (it lists three itself). */
function widenFakeRepos(host: PluginHost): void {
  const load = host.load.bind(host);
  host.load = async (orgId, id) => {
    const bound = await load(orgId, id);
    if (bound?.row.provider !== 'fake') return bound;
    return {
      ...bound,
      code: () => ({
        ...bound.code(),
        listRepos: async () =>
          Array.from({ length: 40 }, (_, i) => ({
            repoPath: `dev/demo-${i + 1}`,
            private: false,
            defaultBranch: 'main',
            updatedAt: null,
          })),
      }),
    };
  };
}

let t: TestApp;
let alice: string;
let bob: string;
let aliceOrg: string;
let bobOrg: string;

// Fake account numbers are unique per test: one external account belongs to one person across the whole database.
let nextAccount = 100;
const account = (): number => (nextAccount += 1);

beforeAll(async () => {
  t = await createTestApp({
    env: { PROVIDER_PLUGINS: 'github-code,github-board,fake-code,fake-board,fake-board-board' },
  });
  widenFakeRepos(t.app.get<PluginHost>(PLUGIN_HOST));
  aliceOrg = (await createOrg(t, 'Alice', 'alice')).id;
  bobOrg = (await createOrg(t, 'Bob', 'bob')).id;
  alice = await inviteAndLogin(t, aliceOrg, 'alice', 'owner', { type: 'org' });
  bob = await inviteAndLogin(t, bobOrg, 'bob', 'owner', { type: 'org' });
});
afterAll(async () => {
  await t.close();
});

const start = (cookie: string, provider = 'fake') =>
  t.app.inject({ method: 'POST', url: `/api/me/linked-accounts/${provider}/start`, headers: { cookie } });

/** The state and callback path that a start answered, as the provider's redirect would carry them back. */
async function started(
  cookie: string,
  provider = 'fake',
): Promise<{ state: string; path: string; url: URL; nonce: string }> {
  const res = await start(cookie, provider);
  const url = new URL((expectContract('me.startLink', res) as LinkStartResponse).url);
  const redirect = new URL(url.searchParams.get('redirect_uri') ?? '');
  const nonce = /ad_link_nonce=([^;]+)/.exec(String(res.headers['set-cookie']))?.[1] ?? '';
  return { state: url.searchParams.get('state') ?? '', path: redirect.pathname, url, nonce };
}

/** The browser's request back from the provider: its session cookie plus the nonce cookie start set, when it has one. */
const callback = (cookie: string, path: string, state: string, n: number, nonce?: string) =>
  t.app.inject({
    method: 'GET',
    url: `${path}?state=${encodeURIComponent(state)}&account=${n}`,
    headers: { cookie: nonce === undefined ? cookie : `${cookie}; ad_link_nonce=${nonce}` },
  });

/** Starts and completes a link; answers the callback's response. */
async function link(cookie: string, n: number, provider = 'fake') {
  const s = await started(cookie, provider);
  return callback(cookie, s.path, s.state, n, s.nonce);
}

const outcome = (res: { statusCode: number; headers: Record<string, unknown> }): URLSearchParams => {
  expect(res.statusCode).toBe(302);
  return new URL(String(res.headers['location'])).searchParams;
};

const list = async (cookie: string): Promise<LinkedAccountsDto> =>
  expectContract(
    'me.linkedAccounts',
    await t.app.inject({ method: 'GET', url: '/api/me/linked-accounts', headers: { cookie } }),
  ) as LinkedAccountsDto;

const accountsAt = async (cookie: string, provider: string) =>
  (await list(cookie)).find((g) => g.provider === provider)?.accounts ?? [];

const rowCount = async (externalId: string): Promise<number> =>
  Number(
    (
      await t.db.pool.query<{ n: string }>('select count(*) as n from linked_accounts where external_id = $1', [
        externalId,
      ])
    ).rows[0]?.n,
  );

describe('linked accounts', () => {
  it('lists only own rows', async () => {
    const mine = account();
    const theirs = account();
    expect(outcome(await link(alice, mine)).get('link')).toBe('linked');
    expect(outcome(await link(bob, theirs)).get('link')).toBe('linked');

    expect((await accountsAt(alice, 'fake')).map((a) => a.login)).toContain(`e2e-${mine}`);
    expect((await accountsAt(alice, 'fake')).map((a) => a.login)).not.toContain(`e2e-${theirs}`);
    expect((await accountsAt(bob, 'fake')).map((a) => a.login)).toContain(`e2e-${theirs}`);
    expect((await accountsAt(bob, 'fake')).map((a) => a.login)).not.toContain(`e2e-${mine}`);
  });

  it('groups per installed identity provider and sorts accounts by login', async () => {
    const groups = await list(alice);
    expect(groups.map((g) => g.provider)).toEqual([...groups.map((g) => g.provider)].sort());
    expect(groups.map((g) => g.provider)).toEqual(expect.arrayContaining(['fake', 'fake-board']));
    const logins = (await accountsAt(alice, 'fake')).map((a) => a.login);
    expect(logins).toEqual([...logins].sort());
  });

  it('no token in any row or DTO', async () => {
    const n = account();
    await link(alice, n);
    const groups = await list(alice);
    for (const g of groups) {
      for (const a of g.accounts) expect(Object.keys(a).sort()).toEqual(['id', 'linkedAt', 'login']);
    }
    expect(JSON.stringify(groups)).not.toMatch(/token|secret/i);
    const cols = await t.db.pool.query<{ column_name: string }>(
      "select column_name from information_schema.columns where table_name = 'linked_accounts'",
    );
    expect(cols.rows.map((r) => r.column_name).filter((c) => /token|secret/i.test(c))).toEqual([]);
  });

  it('start answers 404 for an unknown provider and asks to choose an account when one is linked', async () => {
    expect((await start(alice, 'nope')).statusCode).toBe(404);
    // Dev sign-in already links a `fake` account, so the first start is checked on fake-board.
    const solo = await inviteAndLogin(t, aliceOrg, 'starter', 'member', { type: 'org' });
    expect((await started(solo, 'fake-board')).url.searchParams.get('select_account')).toBeNull();
    await link(solo, account(), 'fake-board');
    expect((await started(solo, 'fake-board')).url.searchParams.get('select_account')).toBe('1');
  });

  it('start needs a session', async () => {
    const res = await t.app.inject({ method: 'POST', url: '/api/me/linked-accounts/fake/start' });
    expect(res.statusCode).toBe(401);
  });

  it.each([
    ['GET', '/api/me/linked-accounts'],
    ['DELETE', '/api/me/linked-accounts/00000000-0000-4000-8000-000000000000'],
    ['GET', '/api/me/linked-accounts/fake/callback?state=x&account=1'],
  ] as const)('%s %s needs a session', async (method, url) => {
    const res = await t.app.inject({ method, url });
    expect(res.statusCode).toBe(401);
  });

  it('two accounts at one provider both link (BR-19)', async () => {
    const first = account();
    const second = account();
    expect(outcome(await link(alice, first)).get('link')).toBe('linked');
    expect(outcome(await link(alice, second)).get('link')).toBe('linked');
    const logins = (await accountsAt(alice, 'fake')).map((a) => a.login);
    expect(logins).toEqual(expect.arrayContaining([`e2e-${first}`, `e2e-${second}`]));
  });

  it('re-linking the same account adds no row and reports already_yours (BR-21)', async () => {
    const n = account();
    await link(alice, n);
    const again = outcome(await link(alice, n));
    expect(again.get('link')).toBe('already_yours');
    expect(again.get('login')).toBe(`e2e-${n}`);
    expect(await rowCount(`fake-acct-${n}`)).toBe(1);
  });

  it('an account of another user reports linked_to_other with no name (BR-20)', async () => {
    const n = account();
    await link(bob, n);
    const res = await link(alice, n);
    const q = outcome(res);
    expect(q.get('link')).toBe('linked_to_other');
    expect(q.has('login')).toBe(false);
    expect(String(res.headers['location'])).not.toContain(`e2e-${n}`);
    expect(await rowCount(`fake-acct-${n}`)).toBe(1);
    expect((await accountsAt(alice, 'fake')).map((a) => a.login)).not.toContain(`e2e-${n}`);
  });

  it('a replayed state is refused and adds no row: the nonce cookie is cleared at the callback', async () => {
    const n = account();
    const m = account();
    const s = await started(alice);
    const first = await callback(alice, s.path, s.state, n, s.nonce);
    expect(outcome(first).get('link')).toBe('linked');
    expect(String(first.headers['set-cookie'])).toMatch(/ad_link_nonce=;.*Max-Age=0/);
    // The browser dropped the cookie; a leaked state with another provider code has none to present.
    const replay = await callback(alice, s.path, s.state, m);
    expect(replay.statusCode).toBe(400);
    expect(await rowCount(`fake-acct-${m}`)).toBe(0);
    expect(await rowCount(`fake-acct-${n}`)).toBe(1);
  });

  it('a state is bound to the browser that started it: another browser has no nonce cookie', async () => {
    const n = account();
    const s = await started(alice);
    expect((await callback(alice, s.path, s.state, n)).statusCode).toBe(400);
    expect((await callback(alice, s.path, s.state, n, 'someone-elses-nonce')).statusCode).toBe(400);
    expect(await rowCount(`fake-acct-${n}`)).toBe(0);
  });

  it('a callback for a provider that is not installed answers 404 and adds no row', async () => {
    const n = account();
    const userId = await userIdOf(t, 'alice');
    const state = signLinkState(t.config.BETTER_AUTH_SECRET, { userId, provider: 'nope', nonce: 'n1' });
    const res = await callback(alice, '/api/me/linked-accounts/nope/callback', state, n, 'n1');
    expect(res.statusCode).toBe(404);
    expect(await rowCount(`fake-acct-${n}`)).toBe(0);
  });

  it('an expired state is refused', async () => {
    const n = account();
    const userId = await userIdOf(t, 'alice');
    const old = new Date(Date.now() - 11 * 60 * 1000);
    const state = signLinkState(t.config.BETTER_AUTH_SECRET, { userId, provider: 'fake', nonce: 'n' }, old);
    const res = await callback(alice, '/api/me/linked-accounts/fake/callback', state, n);
    expect(res.statusCode).toBe(400);
    expect(await rowCount(`fake-acct-${n}`)).toBe(0);
  });

  it('a forged state is refused', async () => {
    const n = account();
    const s = await started(alice);
    const res = await callback(alice, s.path, `${s.state}x`, n, s.nonce);
    expect(res.statusCode).toBe(400);
    expect(await rowCount(`fake-acct-${n}`)).toBe(0);
  });

  it('a state whose payload was changed under the same signature is refused', async () => {
    const n = account();
    const s = await started(alice);
    const [payload = '', sig = ''] = s.state.split('.');
    const body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
    const exp = Number(body['exp']) + 60_000;
    const tampered = Buffer.from(JSON.stringify({ ...body, exp })).toString('base64url');
    const res = await callback(alice, s.path, `${tampered}.${sig}`, n, s.nonce);
    expect(res.statusCode).toBe(400);
    expect(await rowCount(`fake-acct-${n}`)).toBe(0);
  });

  it('a state for provider A redeemed on provider B is refused', async () => {
    const n = account();
    const s = await started(alice, 'fake');
    const res = await callback(alice, '/api/me/linked-accounts/fake-board/callback', s.state, n);
    expect(res.statusCode).toBe(400);
    expect(await rowCount(`fake-board-acct-${n}`)).toBe(0);
    expect(await rowCount(`fake-acct-${n}`)).toBe(0);
  });

  it('a state redeemed by another signed-in user is refused', async () => {
    const n = account();
    const s = await started(alice);
    const res = await callback(bob, s.path, s.state, n);
    expect(res.statusCode).toBe(403);
    expect(await rowCount(`fake-acct-${n}`)).toBe(0);
  });

  it('a provider that refuses the code returns to Profile as failed', async () => {
    const s = await started(alice);
    const res = await t.app.inject({
      method: 'GET',
      url: `${s.path}?state=${encodeURIComponent(s.state)}&account=..%2Fx`,
      headers: { cookie: `${alice}; ad_link_nonce=${s.nonce}` },
    });
    expect(outcome(res).get('link')).toBe('failed');
    // Characterization: a refused code still spends the nonce, so the browser drops the cookie.
    expect(String(res.headers['set-cookie'])).toMatch(/ad_link_nonce=;.*Max-Age=0/);
  });

  it('start sets the nonce cookie a browser will send back to the callback (characterization)', async () => {
    const res = await start(alice);
    const url = new URL((expectContract('me.startLink', res) as LinkStartResponse).url);
    const callbackPath = new URL(url.searchParams.get('redirect_uri') ?? '').pathname;
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/^ad_link_nonce=[^;]+;/);
    expect(cookie).toContain('Path=/api/me/linked-accounts');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Max-Age=600');
    expect(callbackPath.startsWith('/api/me/linked-accounts')).toBe(true);
  });

  it('DELETE removes an own row only', async () => {
    const n = account();
    await link(alice, n);
    const row = (await accountsAt(alice, 'fake')).find((a) => a.login === `e2e-${n}`);
    if (!row) throw new Error('linked row missing');
    const res = await t.app.inject({
      method: 'DELETE',
      url: `/api/me/linked-accounts/${row.id}`,
      headers: { cookie: alice },
    });
    expect(res.statusCode).toBe(204);
    expect(await rowCount(`fake-acct-${n}`)).toBe(0);
  });

  it("DELETE another person's row answers 404 and keeps it, whatever the body says", async () => {
    const n = account();
    await link(bob, n);
    const row = (await accountsAt(bob, 'fake')).find((a) => a.login === `e2e-${n}`);
    if (!row) throw new Error('linked row missing');
    const bobId = await userIdOf(t, 'bob');
    const res = await t.app.inject({
      method: 'DELETE',
      url: `/api/me/linked-accounts/${row.id}`,
      headers: { cookie: alice },
      payload: { userId: bobId },
    });
    expect(res.statusCode).toBe(404);
    expect(await rowCount(`fake-acct-${n}`)).toBe(1);
    const unknown = await t.app.inject({
      method: 'DELETE',
      url: '/api/me/linked-accounts/00000000-0000-4000-8000-000000000000',
      headers: { cookie: alice },
    });
    expect(unknown.statusCode).toBe(404);
  });

  // Dev sign-in links a `fake` account for every person, so projects need a `fake-board` account here: each project
  // is fake code with a fake-board board.
  describe('neededBy', () => {
    let repoSeq = 0;
    async function boardProject(cookie: string): Promise<{ projectId: string }> {
      const code = await installFake(t, cookie);
      const board = await t.app.inject({
        method: 'POST',
        url: '/api/connections/fake-board',
        headers: { cookie },
        payload: {
          method: 'key',
          fields: {
            site: 'https://fake-board.example.test',
            email: 'needs@example.test',
            apiKey: 'fake-secret-board1',
          },
        },
      });
      expect(board.statusCode, board.body).toBeLessThan(300);
      repoSeq += 1;
      const res = await t.app.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { cookie },
        payload: {
          codeConnectionId: code,
          repoPath: `dev/demo-${repoSeq}`,
          boardConnectionId: (board.json() as { id: string }).id,
          boardPath: 'dev/demo',
          triggerMode: 'webhook',
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      return { projectId: (res.json() as { id: string }).id };
    }

    it('lists a project only where the person has run:create, and never another org', async () => {
      const mine = await boardProject(alice);
      const theirs = await boardProject(bob);
      const viewer = await inviteAndLogin(t, aliceOrg, 'needs-viewer', 'viewer', { type: 'org' });
      const member = await inviteAndLogin(t, aliceOrg, 'needs-member', 'member', { type: 'org' });

      const neededBy = async (cookie: string) =>
        (await list(cookie)).find((g) => g.provider === 'fake-board')?.neededBy.map((p) => p.projectId) ?? [];

      expect(await neededBy(viewer)).toEqual([]);
      expect(await neededBy(member)).toContain(mine.projectId);
      expect(await neededBy(member)).not.toContain(theirs.projectId);
      expect(await neededBy(alice)).toContain(mine.projectId);
      expect(await neededBy(alice)).not.toContain(theirs.projectId);
      expect(await neededBy(bob)).toContain(theirs.projectId);
      expect(await neededBy(bob)).not.toContain(mine.projectId);

      await link(member, account(), 'fake-board');
      expect(await neededBy(member)).toEqual([]);
      expect(await neededBy(alice)).toContain(mine.projectId);
    });

    it('a project-scope grant lists only that project', async () => {
      const p1 = await boardProject(alice);
      const p2 = await boardProject(alice);
      const scoped = await inviteAndLogin(t, aliceOrg, 'needs-scoped', 'member', {
        type: 'project',
        projectIds: [p1.projectId],
      });
      const ids = (await list(scoped)).find((g) => g.provider === 'fake-board')?.neededBy.map((p) => p.projectId) ?? [];
      expect(ids).toContain(p1.projectId);
      expect(ids).not.toContain(p2.projectId);
    });
  });
});

describe('a provider that returns its result in the address fragment', () => {
  const host = (): PluginHost => t.app.get<PluginHost>(PLUGIN_HOST);
  const fakeManifest = (): { returnsInFragment?: boolean } => {
    const provider = host().registry.get('fake');
    if (!provider) throw new Error('no fake provider');
    return provider.manifest;
  };
  beforeAll(() => {
    fakeManifest().returnsInFragment = true;
  });
  afterAll(() => {
    delete fakeManifest().returnsInFragment;
  });

  const complete = (cookie: string | undefined, nonce: string | undefined, body: unknown) =>
    t.app.inject({
      method: 'POST',
      url: '/api/me/linked-accounts/fake/callback',
      headers:
        cookie === undefined ? {} : { cookie: nonce === undefined ? cookie : `${cookie}; ad_link_nonce=${nonce}` },
      payload: body as object,
    });

  it('returns to the web landing page, not the API callback', async () => {
    const s = await started(alice);
    expect(s.path).toBe('/provider-return/link/fake');
  });

  it('links from a body, answers where to go and clears the nonce cookie', async () => {
    const n = account();
    const s = await started(alice);
    const res = await complete(alice, s.nonce, { state: s.state, params: { account: String(n) } });
    expect(res.statusCode, res.body).toBe(200);
    const { location } = expectContract('me.completeLink', res) as { location: string };
    const target = new URL(location);
    expect(target.pathname).toBe('/profile');
    expect(target.searchParams.get('link')).toBe('linked');
    expect(String(res.headers['set-cookie'])).toMatch(/ad_link_nonce=; Max-Age=0/);
    expect((await accountsAt(alice, 'fake')).map((a) => a.login)).toContain(`e2e-${n}`);
    // a state works once: the browser dropped the cleared cookie, so the replay carries no nonce
    const again = await complete(alice, undefined, { state: s.state, params: { account: String(account()) } });
    expect(again.statusCode).toBe(400);
  });

  it('a value named state in params cannot replace the signed state', async () => {
    const s = await started(alice);
    const res = await complete(alice, s.nonce, {
      state: s.state,
      params: { state: 'forged', account: String(account()) },
    });
    expect(res.statusCode, res.body).toBe(200);
  });

  it('refuses a state without the starting browser nonce (400) and adds no row', async () => {
    const n = account();
    const s = await started(alice);
    const res = await complete(alice, undefined, { state: s.state, params: { account: String(n) } });
    expect(res.statusCode).toBe(400);
    expect(await rowCount(`e2e-${n}`)).toBe(0);
  });

  it("refuses another person's state (403), a forged one (400) and no session (401)", async () => {
    const n = account();
    const s = await started(alice);
    expect((await complete(bob, s.nonce, { state: s.state, params: { account: String(n) } })).statusCode).toBe(403);
    expect((await complete(alice, s.nonce, { state: 'forged.state', params: {} })).statusCode).toBe(400);
    expect((await complete(undefined, undefined, { state: s.state, params: {} })).statusCode).toBe(401);
    expect(await rowCount(String(n))).toBe(0);
  });
});
