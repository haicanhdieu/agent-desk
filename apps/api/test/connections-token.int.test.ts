import { generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { connectionSecretName } from '@agentdesk/core';
import { auditLog, connections, withOrg } from '@agentdesk/db';
import type { ConnectionDto, ConnectionRequestDto, ProjectConnectionItemDto, ProjectDto } from '@agentdesk/contracts';
import type { PluginHost } from '@agentdesk/core';
import { PLUGIN_HOST } from '../src/providers/plugin-host.module';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin, userIdOf } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { createGithubOauthStub } from './helpers/github-oauth-stub';

/**
 * The GitHub App callback runs its own user authorization (BR-38): the code in the callback is exchanged, the token it
 * gives proves which installations the person can see, and nothing of it is kept. The person's Agent Desk sign-in
 * token is never read, so a user who never signed in with GitHub can connect it. The project's own App (its id, slug and
 * key, typed on the project's Connections page) is the one the installation is read with. GitHub is a stub on the
 * global fetch: no network.
 */

const stub = createGithubOauthStub();
const { privateKey: PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const APP_ID = '4242';
const SLUG = 'agent-desk-test';
/** What the App's own API says about the App and its installations. */
const app = {
  id: Number(APP_ID),
  slug: SLUG,
  installations: new Map<string, string>([['11', 'me']]),
  /** The App's own list of installations: empty is a first install, which goes to the install page. */
  listed: [] as number[],
  /** Whether a member asked an owner to install the App. */
  requested: false,
  /** Runs while GitHub is asked about one installation, so a test can act in the middle of a completion. */
  onInstallation: undefined as (() => Promise<void>) | undefined,
};
const api: { seen: string[]; user: { id: number; login: string } } = { seen: [], user: { id: 7, login: 'tokenuser' } };

/** A GitHub account id is immutable and never shared: each login gets its own (the same login always the same). */
const accountIdOf = (login: string): number => [...login].reduce((sum, ch) => sum * 31 + ch.charCodeAt(0), 7);

let t: TestApp;
let counter = 0;

beforeAll(async () => {
  stub.install();
  // The GitHub App API of the project's own App, in front of the OAuth stub: `/app`, one installation and the token's user.
  const oauth = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const request = input instanceof Request ? input : undefined;
      const url = new URL(request?.url ?? (input instanceof URL ? input.href : String(input)));
      if (url.host !== 'api.github.com') return oauth(input as Request, init);
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (url.pathname === '/app') {
        api.seen.push('/app');
        return json({ id: app.id, slug: app.slug, owner: { login: 'acme' } });
      }
      if (url.pathname === '/app/installations') {
        return json(
          app.listed.map((id) => ({ id, account: { login: app.installations.get(String(id)) ?? `account-${id}` } })),
        );
      }
      if (url.pathname === '/app/installation-requests') return json(app.requested ? [{ id: 1 }] : []);
      const installation = /^\/app\/installations\/(\d+)$/.exec(url.pathname);
      if (installation) {
        api.seen.push(url.pathname);
        await app.onInstallation?.();
        const login = app.installations.get(installation[1] ?? '');
        return login
          ? json({
              id: Number(installation[1]),
              app_id: app.id,
              account: { login, type: 'User', id: accountIdOf(login) },
            })
          : json({ message: 'Not Found' }, 404);
      }
      if (url.pathname === '/user') return json({ id: api.user.id, login: api.user.login });
      return oauth(input as Request, init);
    }),
  );
  // Plugins get the guarded fetch, which does not read the global one: hand them the stub.
  t = await createTestApp({
    env: { PROVIDER_PLUGINS: 'github-code,github-board' },
    pluginFetch: (input, init) => globalThis.fetch(input, init),
  });
});
afterAll(async () => {
  await t.close();
  stub.uninstall();
});
beforeEach(() => {
  stub.reset();
  api.seen = [];
  app.slug = SLUG;
  app.installations = new Map([['11', 'me']]);
  app.listed = [];
  app.requested = false;
  app.onInstallation = undefined;
});

const inject = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, cookie: string, payload?: object) =>
  t.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });

interface Owner {
  cookie: string;
  orgId: string;
  slug: string;
  handle: string;
  userId: string;
  projectId: string;
}

/** A new org with one owner who has never signed in with GitHub, and a project. */
async function owner(roleKey: 'owner' | 'member' = 'owner'): Promise<Owner> {
  counter += 1;
  const handle = `gh-${roleKey}-${counter}`;
  const slug = `gh-${counter}`;
  const orgId = (await createOrg(t, `Gh ${counter}`, slug)).id;
  const cookie = await inviteAndLogin(t, orgId, handle, roleKey, { type: 'org' });
  const made = await inject('POST', '/api/projects', cookie, { name: 'P' });
  return { cookie, orgId, slug, handle, userId: await userIdOf(t, handle), projectId: (made.json() as ProjectDto).id };
}

const SETUP = { appId: APP_ID, slug: SLUG, privateKey: PEM, clientId: 'cid', clientSecret: 'csecret' };

const start = (o: Owner, setup: Record<string, string> = SETUP) =>
  inject('POST', `/api/projects/${o.projectId}/connection-requests`, o.cookie, {
    provider: 'github',
    method: 'app',
    setup,
  });

/** Starts the App connect and comes back from GitHub with `code` and the installation id. */
async function connectApp(o: Owner, installation: string, code = 'good-code', setup: Record<string, string> = SETUP) {
  const started = await start(o, setup);
  expect(started.statusCode, started.body).toBe(201);
  const url = new URL((started.json() as { url: string }).url);
  expect(url.origin + url.pathname).toBe(`https://github.com/apps/${SLUG}/installations/new`);
  const state = url.searchParams.get('state') ?? '';
  return inject(
    'GET',
    `/api/connections/github/callback?installation_id=${installation}&code=${code}&state=${encodeURIComponent(state)}`,
    o.cookie,
  );
}

const listOf = async (o: Owner) =>
  expectContract(
    'projectConnections.list',
    await inject('GET', `/api/projects/${o.projectId}/connections`, o.cookie),
  ) as ProjectConnectionItemDto[];

describe('the GitHub App callback runs its own user authorization (BR-38)', () => {
  it('connects for a user who never signed in with GitHub, exchanging the callback code and keeping no token', async () => {
    const o = await owner();
    const cb = await connectApp(o, '11');
    expect(cb.statusCode, cb.body).toBe(302);
    expect(String(cb.headers['location'])).toMatch(
      new RegExp(
        `^${t.config.PUBLIC_ORIGIN}/o/${o.slug}/p/${o.projectId}/desk/connections\\?connected=github&connection=`,
      ),
    );

    const [conn] = await listOf(o);
    expect(conn).toMatchObject({
      provider: 'github',
      accountName: 'me',
      health: 'working',
      actingAs: null,
      method: { id: 'app' },
      // BR-3: the App's id and slug, the key only as "set".
      displayValues: [
        { label: 'App ID', value: APP_ID },
        { label: 'App slug', value: SLUG },
        { label: 'Private key', value: 'set' },
      ],
    });

    // The exchange used the code from the callback; the installations call used the token that gave, and only that.
    const exchange = stub.seen.filter((s) => new URL(s.url).pathname === '/login/oauth/access_token');
    expect(exchange).toHaveLength(1);
    expect(JSON.parse(exchange[0]?.body ?? '{}')).toMatchObject({ code: 'good-code', client_id: 'cid' });
    const installs = stub.seen.filter((s) => new URL(s.url).pathname === '/user/installations');
    expect(installs.map((s) => s.authorization)).toEqual([`Bearer ${stub.accessToken}`]);

    // Nothing of the user's token is stored: the connection's secret holds the App's own key, never the user's token,
    // and the user has no linked account row. The key is in no response.
    const secret = await t.secrets.get(connectionSecretName(o.orgId, conn?.id ?? ''));
    expect(secret).toMatchObject({ clientId: 'cid', clientSecret: 'csecret' });
    expect(JSON.stringify(secret)).not.toContain(stub.accessToken);
    expect(JSON.stringify(await listOf(o))).not.toContain('BEGIN');
    expect(
      (await t.db.pool.query("select 1 from account where user_id = $1 and provider_id = 'github'", [o.userId]))
        .rowCount,
    ).toBe(0);
  });

  it('an App already installed connects through the user authorization, with no install page', async () => {
    app.listed = [11];
    stub.reset({ installations: [{ id: 11, login: 'me' }] });
    const o = await owner();
    const started = await start(o);
    expect(started.statusCode, started.body).toBe(201);
    const url = new URL((started.json() as { url: string }).url);
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    const state = url.searchParams.get('state') ?? '';
    const cb = await inject(
      'GET',
      `/api/connections/github/callback?code=good-code&state=${encodeURIComponent(state)}`,
      o.cookie,
    );
    expect(String(cb.headers['location'])).toContain('/desk/connections?connected=github&connection=');
    expect(await listOf(o)).toMatchObject([{ accountName: 'me', health: 'working' }]);
  });

  it('an App connection offers Webhook: the deployment has nothing to set up', async () => {
    const o = await owner();
    const cb = await connectApp(o, '11');
    expect(cb.statusCode, cb.body).toBe(302);
    expect(await listOf(o)).toMatchObject([{ webhook: { available: true, configured: false, configuredAt: null } }]);
  });

  it('connecting registers no webhook at the provider (BR-4)', async () => {
    const o = await owner();
    const cb = await connectApp(o, '11');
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
    const cb = await connectApp(o, '11');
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

  it('an installation of another App is refused: Connections says so and nothing is saved', async () => {
    const o = await owner();
    const cb = await connectApp(o, '999');
    expect(cb.statusCode).toBe(302);
    expect(String(cb.headers['location'])).toMatch(/\/desk\/connections\?connectError=github$/);
    expect(await listOf(o)).toEqual([]);
  });

  it('an installation the authorized person cannot see is refused: Connections says so and nothing is saved', async () => {
    stub.reset({ installations: [{ id: 12, login: 'someone-else' }] });
    const o = await owner();
    const cb = await connectApp(o, '11');
    expect(cb.statusCode).toBe(302);
    expect(String(cb.headers['location'])).toMatch(/\/desk\/connections\?connectError=github$/);
    expect(await listOf(o)).toEqual([]);
  });

  it('a code GitHub refuses is refused the same way, and the person sees no token or provider text', async () => {
    stub.reset({ oauth: 'refused' });
    const o = await owner();
    const cb = await connectApp(o, '11', 'bad-code');
    expect(cb.statusCode).toBe(302);
    expect(String(cb.headers['location'])).toMatch(/connectError=github$/);
    expect(cb.body).not.toContain('bad_verification_code');
    expect(await listOf(o)).toEqual([]);
  });

  it('a callback with no installation id is refused and GitHub is not asked', async () => {
    const o = await owner();
    const started = await start(o);
    const state = new URL((started.json() as { url: string }).url).searchParams.get('state') ?? '';
    const seenBefore = api.seen.length;
    const cb = await inject('GET', `/api/connections/github/callback?state=${encodeURIComponent(state)}`, o.cookie);
    expect(String(cb.headers['location'])).toMatch(/connectError=github$/);
    expect(stub.seen).toHaveLength(0);
    expect(api.seen).toHaveLength(seenBefore);
  });
});

/**
 * The App is made and owned outside Agent Desk, so it may have no Setup URL: GitHub then leaves the person on its own
 * page after the install and no callback ever comes. The page that started the connect asks for it instead.
 */
describe('a first connection that GitHub never sends back', () => {
  const PLAIN = { appId: APP_ID, slug: SLUG, privateKey: PEM };

  async function begin(o: Owner, setup: Record<string, string> = PLAIN, extra: object = {}) {
    const res = await inject('POST', `/api/projects/${o.projectId}/connection-requests`, o.cookie, {
      provider: 'github',
      method: 'app',
      setup,
      ...extra,
    });
    expect(res.statusCode, res.body).toBe(201);
    const { url, requestId } = expectContract('projectConnections.requestsCreate', res) as {
      url: string;
      requestId?: string;
    };
    return {
      url: new URL(url),
      state: new URL(url).searchParams.get('state') ?? '',
      path: `/api/projects/${o.projectId}/connection-requests/${requestId ?? 'none'}`,
    };
  }
  const read = async (o: Owner, path: string) => {
    const res = await inject('GET', path, o.cookie);
    expect(res.statusCode, res.body).toBe(200);
    return expectContract('projectConnections.requestsGet', res) as ConnectionRequestDto;
  };
  const complete = (o: Owner, path: string, accountId: string) =>
    inject('POST', `${path}/completion`, o.cookie, { accountId });
  const done = (res: Awaited<ReturnType<typeof complete>>) => {
    expect(res.statusCode, res.body).toBe(201);
    return expectContract('projectConnections.requestCompletionsCreate', res) as ConnectionRequestDto;
  };
  const callback = (o: Owner, query: Record<string, string>) =>
    inject('GET', `/api/connections/github/callback?${new URLSearchParams(query).toString()}`, o.cookie);
  const audited = (o: Owner, action: string) =>
    withOrg(t.db, o.orgId, (tx) => tx.select().from(auditLog).where(eq(auditLog.action, action)));

  it('waits for the install, finds it with the entered details and connects, with no callback', async () => {
    const o = await owner();
    const { url, path } = await begin(o);
    expect(url.pathname).toBe(`/apps/${SLUG}/installations/new`);
    expect(await read(o, path)).toEqual({ status: 'waiting', approval: false });
    expect(await listOf(o)).toEqual([]);

    app.listed = [11];
    expect(await read(o, path)).toEqual({
      status: 'found',
      accounts: [{ id: '11', name: 'me' }],
      accountId: '11',
    });
    // Reading saves nothing: the completion does.
    expect(await listOf(o)).toEqual([]);
    const connected = done(await complete(o, path, '11'));
    const [conn] = await listOf(o);
    expect(connected).toEqual({ status: 'connected', connectionId: conn?.id });
    expect(conn).toMatchObject({ provider: 'github', accountName: 'me', health: 'working', method: { id: 'app' } });
    expect(await read(o, path)).toEqual(connected);
    // The waiting key is gone; the connection holds its own copy, and the key is in no response.
    const waiting = await t.secrets.get(`org-${o.orgId}-connect-setup-${o.projectId}-github`);
    expect(waiting).toBeNull();
    expect(JSON.stringify([connected, conn])).not.toContain('PRIVATE KEY');
    expect(await audited(o, 'connection.connected')).toHaveLength(1);
  });

  it('says when an owner has to approve the install, and connects after that', async () => {
    const o = await owner();
    const { state, path } = await begin(o);
    app.requested = true;
    expect(await read(o, path)).toEqual({ status: 'waiting', approval: true });
    // An App with a Setup URL sends the member back with the same news.
    const back = await callback(o, { setup_action: 'request', state });
    expect(String(back.headers['location'])).toMatch(/\/desk\/connections\?connectPending=github$/);
    app.listed = [11];
    done(await complete(o, path, '11'));
    expect(await listOf(o)).toHaveLength(1);
  });

  it('asks which account when the App is on several, and connects only one of its own', async () => {
    app.installations = new Map([
      ['11', 'me'],
      ['12', 'team'],
    ]);
    app.listed = [11, 12];
    const o = await owner();
    const { path } = await begin(o);
    expect(await read(o, path)).toEqual({
      status: 'found',
      accounts: [
        { id: '11', name: 'me' },
        { id: '12', name: 'team' },
      ],
      accountId: null,
    });
    // An installation of another App: GitHub does not know it for this App's key.
    const foreign = await complete(o, path, '999');
    expect(foreign.statusCode, foreign.body).toBe(409);
    expect(await listOf(o)).toEqual([]);
    expect(await audited(o, 'connection.connect_refused')).toHaveLength(1);
    done(await complete(o, path, '12'));
    expect((await listOf(o)).map((c) => c.accountName)).toEqual(['team']);
  });

  it('with a client id and secret nothing is saved before the person authorized: the callback completes it', async () => {
    app.listed = [11, 12];
    app.installations.set('12', 'team');
    stub.reset({
      installations: [
        { id: 11, login: 'me' },
        { id: 12, login: 'team' },
      ],
    });
    const o = await owner();
    const { path } = await begin(o, SETUP);
    const confirm = done(await complete(o, path, '12'));
    if (confirm.status !== 'confirm') throw new Error(`unexpected ${confirm.status}`);
    const url = new URL(confirm.url);
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(confirm.url).not.toContain('csecret');
    expect(await listOf(o)).toEqual([]);
    expect((await read(o, path)).status).toBe('confirm');
    // The return names no installation: the one chosen here is used, though the person sees two.
    const cb = await callback(o, { code: 'good-code', state: url.searchParams.get('state') ?? '' });
    expect(String(cb.headers['location'])).toContain('/desk/connections?connected=github&connection=');
    const [conn] = await listOf(o);
    expect(conn?.accountName).toBe('team');
    expect(await read(o, path)).toEqual({ status: 'connected', connectionId: conn?.id });
  });

  it('a chosen account the authorized person cannot see is refused', async () => {
    app.listed = [11];
    stub.reset({ installations: [{ id: 12, login: 'someone-else' }] });
    const o = await owner();
    const { path } = await begin(o, SETUP);
    const confirm = done(await complete(o, path, '11'));
    if (confirm.status !== 'confirm') throw new Error(`unexpected ${confirm.status}`);
    const cb = await callback(o, { code: 'good-code', state: new URL(confirm.url).searchParams.get('state') ?? '' });
    expect(String(cb.headers['location'])).toMatch(/connectError=github$/);
    expect(await listOf(o)).toEqual([]);
  });

  it('a Setup URL return without a code goes on to the authorization instead of failing', async () => {
    const o = await owner();
    const { state } = await begin(o, SETUP);
    const back = await callback(o, { installation_id: '11', setup_action: 'install', state });
    expect(back.statusCode).toBe(302);
    const next = new URL(String(back.headers['location']));
    expect(next.origin + next.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(await listOf(o)).toEqual([]);
    const cb = await callback(o, { code: 'good-code', state: next.searchParams.get('state') ?? '' });
    expect(String(cb.headers['location'])).toContain('connected=github');
    expect(await listOf(o)).toHaveLength(1);
    // A person who declines comes back with an error, and is not sent round again.
    const again = await begin(o, SETUP);
    const declined = await callback(o, { error: 'access_denied', installation_id: '11', state: again.state });
    expect(String(declined.headers['location'])).toMatch(/connectError=github$/);
  });

  it('the page and the return of one start make one connection and one audit entry, in either order', async () => {
    app.listed = [11];
    const first = await owner();
    const a = await begin(first);
    done(await complete(first, a.path, '11'));
    const late = await callback(first, { installation_id: '11', state: a.state });
    expect(String(late.headers['location'])).toContain('/desk/connections?connected=github&connection=');
    expect(await listOf(first)).toHaveLength(1);
    expect(await audited(first, 'connection.connected')).toHaveLength(1);

    const second = await owner();
    const b = await begin(second);
    const back = await callback(second, { installation_id: '11', state: b.state });
    expect(String(back.headers['location'])).toContain('connected=github');
    expect(done(await complete(second, b.path, '11')).status).toBe('connected');

    const third = await owner();
    const c = await begin(third);
    // Both wait for each other at GitHub, so that they save at the same moment.
    let arrived = 0;
    let release: () => void = () => undefined;
    const together = new Promise<void>((resolve) => {
      release = resolve;
    });
    app.onInstallation = () => {
      if (++arrived === 2) release();
      return together;
    };
    const both = await Promise.all([
      complete(third, c.path, '11'),
      callback(third, { installation_id: '11', state: c.state }),
    ]);
    expect(both[0].statusCode, both[0].body).toBe(201);
    expect(String(both[1].headers['location'])).toContain('connected=github');
    expect(await listOf(third)).toHaveLength(1);
    expect(await audited(third, 'connection.connected')).toHaveLength(1);
  });

  it('a retry after a failure that follows the saved row still writes the one audit entry', async () => {
    app.listed = [11];
    const o = await owner();
    const { path, state } = await begin(o);
    const save = vi
      .spyOn(t.app.get<PluginHost>(PLUGIN_HOST), 'saveCredential')
      .mockRejectedValueOnce(new Error('secret store is down'));
    try {
      expect((await complete(o, path, '11')).statusCode).toBe(500);
      expect(await audited(o, 'connection.connected')).toHaveLength(0);
      expect(done(await complete(o, path, '11')).status).toBe('connected');
    } finally {
      save.mockRestore();
    }
    expect(await listOf(o)).toHaveLength(1);
    expect(await audited(o, 'connection.connected')).toHaveLength(1);
    await callback(o, { installation_id: '11', state });
    expect(await audited(o, 'connection.connected')).toHaveLength(1);
  });

  it('a start made while an earlier one completes keeps its own values', async () => {
    app.listed = [11];
    const o = await owner();
    const first = await begin(o);
    let next: Awaited<ReturnType<typeof begin>> | undefined;
    app.onInstallation = async () => {
      app.onInstallation = undefined;
      next = await begin(o);
    };
    done(await complete(o, first.path, '11'));
    expect(await read(o, next?.path ?? '')).toMatchObject({ status: 'found' });
  });

  /** Runs `meanwhile` right after the waiting values are read the first time, as another request would. */
  function afterFirstRead(o: Owner, meanwhile: () => Promise<void>) {
    const name = `org-${o.orgId}-connect-setup-${o.projectId}-github`;
    const get = t.secrets.get.bind(t.secrets);
    let pending = true;
    return vi.spyOn(t.secrets, 'get').mockImplementation(async (asked) => {
      const value = await get(asked);
      if (pending && asked === name) {
        pending = false;
        await meanwhile();
      }
      return value;
    });
  }

  it.each(['completion', 'callback'] as const)(
    'a confirmation asked by the %s does not replace the values of a later start',
    async (from) => {
      app.listed = [11];
      const o = await owner();
      const first = await begin(o, SETUP);
      let next: Awaited<ReturnType<typeof begin>> | undefined;
      const spy = afterFirstRead(o, async () => {
        next = await begin(o);
      });
      if (from === 'completion') {
        expect((await complete(o, first.path, '11')).statusCode).toBe(404);
      } else {
        const back = await callback(o, { installation_id: '11', state: first.state });
        expect(String(back.headers['location'])).toMatch(/connectError=github$/);
      }
      spy.mockRestore();
      expect(await read(o, next?.path ?? '')).toMatchObject({ status: 'found' });
    },
  );

  it('a start is only for the person who made it, in its own project, until another start takes its place', async () => {
    app.listed = [11];
    const o = await owner();
    const { path, state } = await begin(o);
    const colleague = await inviteAndLogin(t, o.orgId, `${o.handle}-co`, 'owner', { type: 'org' });
    const elsewhere = (await inject('POST', '/api/projects', o.cookie, { name: 'P2' })).json() as ProjectDto;
    const other = await owner();
    for (const [cookie, url] of [
      [colleague, path],
      [o.cookie, path.replace(o.projectId, elsewhere.id)],
      [other.cookie, path],
    ] as const) {
      expect((await inject('GET', url, cookie)).statusCode).toBe(404);
      expect((await inject('POST', `${url}/completion`, cookie, { accountId: '11' })).statusCode).toBe(404);
    }
    const next = await begin(o);
    expect((await inject('GET', path, o.cookie)).statusCode).toBe(404);
    // The first start's return must not use the second one's details.
    const stale = await callback(o, { installation_id: '11', state });
    expect(String(stale.headers['location'])).toMatch(/connectError=github$/);
    expect(await listOf(o)).toEqual([]);
    done(await complete(o, next.path, '11'));
    expect((await inject('GET', next.path, colleague)).statusCode).toBe(404);
  });

  it('a start older than a day is over and its key is removed', async () => {
    app.listed = [11];
    const o = await owner();
    const { path } = await begin(o);
    const name = `org-${o.orgId}-connect-setup-${o.projectId}-github`;
    const kept = (await t.secrets.get(name)) ?? {};
    const request = JSON.parse(kept['_request'] ?? '{}') as object;
    const startedAt = new Date(Date.now() - 24 * 60 * 60 * 1000 - 1000).toISOString();
    await t.secrets.put(name, { ...kept, _request: JSON.stringify({ ...request, startedAt }) });
    expect((await inject('GET', path, o.cookie)).statusCode).toBe(404);
    expect(await t.secrets.get(name)).toBeNull();
  });

  it('a reconnect stays on its own account when the App is on several, and refuses another one', async () => {
    app.listed = [11];
    const o = await owner();
    done(await complete(o, (await begin(o)).path, '11'));
    const [conn] = await listOf(o);
    app.installations.set('12', 'team');
    app.listed = [12, 11];
    const { path } = await begin(o, PLAIN, { connectionId: conn?.id });
    expect(await read(o, path)).toMatchObject({ status: 'found', accountId: '11' });
    expect((await complete(o, path, '12')).statusCode).toBe(409);
    done(await complete(o, path, '11'));
    expect((await listOf(o)).map((c) => [c.id, c.accountName])).toEqual([[conn?.id, 'me']]);
  });
});

describe('Reconnect with another App: a new installation of the same account (BR-7)', () => {
  /** Reconnects the connection and comes back from GitHub with the installation of the App entered now. */
  async function reconnect(o: Owner, connectionId: string, installation: number, login: string) {
    app.installations.set(String(installation), login);
    stub.reset({ installations: [{ id: installation, login }] });
    const started = await inject('POST', `/api/projects/${o.projectId}/connection-requests`, o.cookie, {
      provider: 'github',
      method: 'app',
      setup: SETUP,
      connectionId,
    });
    expect(started.statusCode, started.body).toBe(201);
    const state = new URL((started.json() as { url: string }).url).searchParams.get('state') ?? '';
    return inject(
      'GET',
      `/api/connections/github/callback?installation_id=${installation}&code=good-code&state=${encodeURIComponent(state)}`,
      o.cookie,
    );
  }

  const stored = (o: Owner) =>
    withOrg(t.db, o.orgId, (tx) =>
      tx
        .select({ id: connections.id, externalId: connections.externalId })
        .from(connections)
        .where(eq(connections.ownerProjectId, o.projectId))
        .orderBy(connections.externalId),
    );

  async function connected(): Promise<{ o: Owner; id: string }> {
    const o = await owner();
    expect((await connectApp(o, '11')).statusCode).toBe(302);
    const [row] = await stored(o);
    return { o, id: row?.id ?? '' };
  }

  it('keeps the connection and moves it to the new installation', async () => {
    const { o, id } = await connected();
    const cb = await reconnect(o, id, 22, 'me');
    expect(String(cb.headers['location'])).toContain(`connected=github&connection=${id}`);
    expect(await stored(o)).toEqual([{ id, externalId: '22' }]);
  });

  it('refuses an installation of another account and changes nothing', async () => {
    const { o, id } = await connected();
    const cb = await reconnect(o, id, 23, 'someone-else');
    expect(String(cb.headers['location'])).toMatch(/connectError=github$/);
    expect(await stored(o)).toEqual([{ id, externalId: '11' }]);
  });

  it('refuses an installation another connection of the project already has', async () => {
    const { o, id } = await connected();
    app.installations.set('22', 'me');
    stub.reset({ installations: [{ id: 22, login: 'me' }] });
    expect((await connectApp(o, '22')).statusCode).toBe(302);
    const before = await stored(o);
    const cb = await reconnect(o, id, 22, 'me');
    expect(cb.statusCode, cb.body).toBe(302);
    expect(String(cb.headers['location'])).toMatch(/connectError=github$/);
    expect(await stored(o)).toEqual(before);
  });
});

describe('the start checks the project App before the redirect (BR-2)', () => {
  it('a slug that is not the Apps own answers 400 /setup/slug, nothing stored and no secret in the body', async () => {
    app.slug = 'another-app';
    const o = await owner();
    const res = await start(o);
    expect(res.statusCode).toBe(400);
    const errors = (res.json() as { errors: { pointer: string; detail: string }[] }).errors;
    expect(errors).toEqual([{ pointer: '/setup/slug', detail: 'This slug does not match the App ID.' }]);
    expect(res.body).not.toContain('PRIVATE KEY');
    expect(res.body).not.toContain('csecret');
    expect((await listOf(o)).length).toBe(0);
    expect(t.secrets.names().filter((n) => n.includes(o.projectId))).toEqual([]);
  });

  it('a file that is not a PEM key answers 400 /setup/privateKey and stores nothing', async () => {
    const o = await owner();
    const res = await start(o, { ...SETUP, privateKey: 'not a key' });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { errors: { pointer: string }[] }).errors.map((e) => e.pointer)).toEqual([
      '/setup/privateKey',
    ]);
    expect(api.seen).toEqual([]);
    expect(t.secrets.names().filter((n) => n.includes(o.projectId))).toEqual([]);
  });

  it('a missing App id and a missing key answer 400 on both fields', async () => {
    const o = await owner();
    const res = await start(o, { slug: SLUG });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { errors: { pointer: string }[] }).errors.map((e) => e.pointer).sort()).toEqual([
      '/setup/appId',
      '/setup/privateKey',
    ]);
  });
});

describe('the token method through the project route', () => {
  it('connects with a pasted token, keeps it in the SecretStore and shows no secret', async () => {
    const o = await owner();
    const res = await inject('POST', `/api/projects/${o.projectId}/connections`, o.cookie, {
      provider: 'github',
      method: 'token',
      fields: { token: 'ghp_pastedtoken000000000000000000000000000' },
    });
    expect(res.statusCode, res.body).toBe(201);
    const conn = expectContract('projectConnections.connect', res) as ConnectionDto;
    expect(conn).toMatchObject({ provider: 'github', accountName: 'tokenuser', method: { id: 'token' } });
    expect(res.body).not.toContain('ghp_pastedtoken');
    expect(await t.secrets.get(connectionSecretName(o.orgId, conn.id))).toEqual({
      token: 'ghp_pastedtoken000000000000000000000000000',
    });
    expect((await listOf(o)).map((i) => i.id)).toEqual([conn.id]);
  });

  it('a new token for an account with the same name but another id is refused: the name alone never matches', async () => {
    const o = await owner();
    const made = await inject('POST', `/api/projects/${o.projectId}/connections`, o.cookie, {
      provider: 'github',
      method: 'token',
      fields: { token: 'ghp_firsttoken0000000000000000000000000000' },
    });
    expect(made.statusCode, made.body).toBe(201);
    const conn = expectContract('projectConnections.connect', made) as ConnectionDto;
    const before = api.user;
    api.user = { id: before.id + 1, login: before.login };
    try {
      const res = await inject('PUT', `/api/projects/${o.projectId}/connections/${conn.id}/credential`, o.cookie, {
        method: 'token',
        fields: { token: 'ghp_secondtoken000000000000000000000000000' },
      });
      expect(res.statusCode, res.body).toBe(409);
    } finally {
      api.user = before;
    }
    const [row] = await withOrg(t.db, o.orgId, (tx) =>
      tx.select({ externalId: connections.externalId }).from(connections).where(eq(connections.id, conn.id)),
    );
    expect(row?.externalId).toBe(String(before.id));
    expect(await t.secrets.get(connectionSecretName(o.orgId, conn.id))).toEqual({
      token: 'ghp_firsttoken0000000000000000000000000000',
    });
  });
});

describe('access (no GitHub call, no sign-in token)', () => {
  it('listing the connections of the project calls no GitHub', async () => {
    const o = await owner();
    await connectApp(o, '11');
    stub.reset();
    api.seen = [];
    expect(await listOf(o)).toHaveLength(1);
    expect(stub.seen).toHaveLength(0);
    expect(api.seen).toEqual([]);
  });

  it('a member is refused (403) on connect and connection requests with no GitHub call and nothing saved; another org sees none of it', async () => {
    const o = await owner();
    await connectApp(o, '11');
    stub.reset();
    api.seen = [];
    const member = await inviteAndLogin(t, o.orgId, `gh-member-${counter}`, 'member', { type: 'org' });
    expect((await start({ ...o, cookie: member })).statusCode).toBe(403);
    expect(
      (
        await inject('POST', `/api/projects/${o.projectId}/connections`, member, {
          provider: 'github',
          method: 'token',
          fields: { token: 'x' },
        })
      ).statusCode,
    ).toBe(403);
    expect(stub.seen).toHaveLength(0);
    expect(api.seen).toEqual([]);
    const other = await owner();
    expect(await listOf(other)).toEqual([]);
    expect((await inject('GET', `/api/projects/${o.projectId}/connections`, other.cookie)).statusCode).toBe(404);
  });
});
