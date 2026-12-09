import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ConnectionContext, ConnectPart, PluginDeps, WebhookPart } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { githubManifest, githubProvider } from '../src/index';

const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const NOW = new Date('2026-11-12T10:00:00Z');
const API = 'https://api.github.com';
const OAUTH = 'https://github.com/login/oauth/access_token';
const REDIRECT = 'https://desk.test/api/connections/github/callback';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

function spied(exchanges: RecordedExchange[]): { fetch: typeof fetch; seen: Seen[] } {
  const t = recordedTransport(exchanges);
  const seen: Seen[] = [];
  const spy: typeof fetch = (input, init) => {
    seen.push({
      method: (init?.method ?? 'GET').toUpperCase(),
      url: input instanceof Request ? input.url : String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === 'string' ? init.body : null,
    });
    return t.fetch(input, init);
  };
  return { fetch: spy, seen };
}

function connectOf(fetchFn: typeof fetch, config: Record<string, unknown> = {}): ConnectPart {
  const deps: PluginDeps = {
    config: {
      GITHUB_APP_ID: '123',
      GITHUB_APP_SLUG: 'agent-desk',
      GITHUB_WEBHOOK_SECRET: 'whsec',
      GITHUB_CLIENT_ID: 'cid',
      GITHUB_CLIENT_SECRET: 'csecret',
      ...config,
    },
    fetch: fetchFn,
    now: () => NOW,
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  return githubProvider.create(deps).connect;
}

const oauthOk: RecordedExchange = { method: 'POST', url: OAUTH, status: 200, body: fixture('oauth.token.json') };
const user: RecordedExchange = { method: 'GET', url: `${API}/user`, status: 200, body: fixture('user.json') };
const installations: RecordedExchange = {
  method: 'GET',
  url: `${API}/user/installations?per_page=100`,
  status: 200,
  body: { total_count: 1, installations: [{ id: 4242, account: { login: 'acme', type: 'Organization' } }] },
};
const sentJson = (s: Seen | undefined): unknown => JSON.parse(s?.body ?? 'null');

describe('manifest', () => {
  it('offers the App and a pasted token, and a directory instead of identity', () => {
    expect(githubManifest.id).toBe('github');
    expect(githubManifest.changeRequestLabel).toBe('Pull request');
    expect(githubManifest.intake).toEqual(['webhook', 'polling']);
    expect(githubManifest.offers).toEqual({ code: true, board: true, directory: true });
    expect(githubManifest.connect.map((m) => [m.id, m.kind, m.actsAsPerson])).toEqual([
      ['app', 'redirect', false],
      ['token', 'form', false],
    ]);
    const token = githubManifest.connect.find((m) => m.id === 'token');
    expect(token).toMatchObject({ fields: [{ key: 'token', type: 'secret' }] });
    expect(githubManifest.connect.find((m) => m.id === 'app')?.label).toBe('Install the GitHub App');
    expect(githubManifest.connect.find((m) => m.id === 'token')?.label).toBe('Use a personal access token');
  });

  it('declares the deployment config keys and the token shapes it redacts', () => {
    expect(Object.keys(githubProvider.config.shape).sort()).toEqual([
      'GITHUB_APP_ID',
      'GITHUB_APP_SLUG',
      'GITHUB_CLIENT_ID',
      'GITHUB_CLIENT_SECRET',
      'GITHUB_PRIVATE_KEY',
      'GITHUB_WEBHOOK_SECRET',
    ]);
    const shapes = githubManifest.secretShapes.map((s) => new RegExp(s));
    for (const sample of [
      `ghp_${'a'.repeat(36)}`,
      `gho_${'a'.repeat(36)}`,
      `ghu_${'a'.repeat(36)}`,
      `ghs_${'a'.repeat(36)}`,
      `github_pat_${'a'.repeat(30)}`,
    ]) {
      expect(shapes.some((r) => r.test(sample))).toBe(true);
    }
  });
});

describe('startConnect', () => {
  it('sends the App install to the installation page with the state', async () => {
    const out = await connectOf(spied([]).fetch).startConnect({ methodId: 'app', state: 'S1', redirectUri: REDIRECT });
    const url = new URL(out.url);
    expect(`${url.origin}${url.pathname}`).toBe('https://github.com/apps/agent-desk/installations/new');
    expect(url.searchParams.get('state')).toBe('S1');
  });

  it('has no person sign-in: the method is unknown', async () => {
    await expect(
      connectOf(spied([]).fetch).startConnect({ methodId: 'person', state: 'S2', redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('refuses a method that is not a redirect method', async () => {
    await expect(
      connectOf(spied([]).fetch).startConnect({ methodId: 'token', state: 'S', redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('is unavailable when the deployment has no App configured', async () => {
    const bare = connectOf(spied([]).fetch, { GITHUB_APP_SLUG: undefined });
    await expect(bare.startConnect({ methodId: 'app', state: 'S', redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'unavailable',
    });
  });
});

describe('completeConnect', () => {
  it('completeConnect(app) exchanges the callback code and returns the installation as externalId with an empty credential', async () => {
    const t = spied([oauthOk, installations]);
    const done = await connectOf(t.fetch).completeConnect({
      methodId: 'app',
      params: { code: 'the-code', installation_id: '4242', setup_action: 'install' },
      redirectUri: REDIRECT,
    });
    expect(done).toEqual({
      externalId: '4242',
      accountName: 'acme',
      capabilities: { code: true, board: true },
      config: {},
      credential: {},
      actingAs: null,
      manageUrl: 'https://github.com/organizations/acme/settings/installations/4242',
    });
    expect(sentJson(t.seen.find((s) => s.url === OAUTH))).toMatchObject({
      client_id: 'cid',
      client_secret: 'csecret',
      code: 'the-code',
      redirect_uri: REDIRECT,
    });
    // The user token proves access and is dropped: it is never stored or returned.
    expect(JSON.stringify(done)).not.toContain('ghu_');
  });

  it('completeConnect(app) refuses an installation the signed-in GitHub user cannot see', async () => {
    const t = spied([oauthOk, installations]);
    await expect(
      connectOf(t.fetch).completeConnect({
        methodId: 'app',
        params: { code: 'the-code', installation_id: '9999' },
        redirectUri: REDIRECT,
      }),
    ).rejects.toMatchObject({ code: 'reauth' });
  });

  it.each<Record<string, string>>([
    {},
    { code: 'c' },
    { installation_id: '4242' },
    { code: 'c', installation_id: 'x' },
  ])('completeConnect(app) refuses a callback without a usable code and installation (%j)', async (params) => {
    const t = spied([oauthOk, installations]);
    await expect(
      connectOf(t.fetch).completeConnect({ methodId: 'app', params, redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'reauth' });
    expect(t.seen).toEqual([]);
  });

  it('completeConnect(app) refuses a code GitHub does not accept', async () => {
    const t = spied([
      { method: 'POST', url: OAUTH, status: 200, body: { error: 'bad_verification_code', error_description: 'x' } },
    ]);
    await expect(
      connectOf(t.fetch).completeConnect({
        methodId: 'app',
        params: { code: 'old', installation_id: '4242' },
        redirectUri: REDIRECT,
      }),
    ).rejects.toMatchObject({ code: 'reauth', message: 'reauth' });
  });

  it('completeConnect(token) checks the token and stores it as credential.token', async () => {
    const token = 'ghp_0123456789abcdefghijklmnopqrstuvwxyz';
    const t = spied([user]);
    const done = await connectOf(t.fetch).completeConnect({
      methodId: 'token',
      fields: { token },
      redirectUri: REDIRECT,
    });
    expect(done).toMatchObject({
      externalId: '583231',
      accountName: 'octocat',
      capabilities: { code: true, board: true },
      credential: { token },
      actingAs: null,
    });
    expect(t.seen[0]?.headers.authorization).toBe(`Bearer ${token}`);
  });

  it('completeConnect(token) refuses a token GitHub rejects, and an empty one', async () => {
    const rejected = spied([{ method: 'GET', url: `${API}/user`, status: 401 }]);
    await expect(
      connectOf(rejected.fetch).completeConnect({
        methodId: 'token',
        fields: { token: 'ghp_bad' },
        redirectUri: REDIRECT,
      }),
    ).rejects.toMatchObject({ code: 'reauth' });
    const empty = spied([user]);
    await expect(
      connectOf(empty.fetch).completeConnect({ methodId: 'token', fields: { token: ' ' }, redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'reauth' });
    expect(empty.seen).toEqual([]);
  });

  it('completeConnect(person) is refused: the method no longer exists', async () => {
    const t = spied([oauthOk, user]);
    await expect(
      connectOf(t.fetch).completeConnect({ methodId: 'person', params: { code: 'c' }, redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(t.seen).toEqual([]);
  });

  it('completeConnect refuses an unknown method', async () => {
    await expect(
      connectOf(spied([]).fetch).completeConnect({ methodId: 'nope', redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('credential lifecycle', () => {
  it('has no OAuth token refresh: stored tokens are pasted tokens or App installations', () => {
    const part = connectOf(spied([]).fetch);
    expect(part.refreshCredential).toBeUndefined();
    expect(part.credentialExpiresAt).toBeUndefined();
  });
});

describe('checkConnection', () => {
  const token: ConnectionContext = {
    connectionId: 'c2',
    externalId: '583231',
    config: {},
    credential: { token: 'ghp_0123456789abcdefghijklmnopqrstuvwxyz' },
  };
  const app: ConnectionContext = { connectionId: 'c1', externalId: '4242', config: {}, credential: {} };

  it.each([
    [200, 'ok'],
    [401, 'reauth'],
    [500, 'unavailable'],
  ] as const)('a token connection answering %i is %s', async (status, expected) => {
    const t = spied([{ method: 'GET', url: `${API}/user`, status, body: fixture('user.json') }]);
    await expect(connectOf(t.fetch).checkConnection(token)).resolves.toBe(expected);
  });

  it('a network failure is unavailable', async () => {
    await expect(connectOf(() => Promise.reject(new TypeError('down'))).checkConnection(token)).resolves.toBe(
      'unavailable',
    );
  });

  const mintUrl = `${API}/app/installations/4242/access_tokens`;

  it('an App connection whose installation is gone needs reconnect', async () => {
    const t = spied([{ method: 'POST', url: mintUrl, status: 404 }]);
    await expect(connectOf(t.fetch, { GITHUB_PRIVATE_KEY: PEM }).checkConnection(app)).resolves.toBe('reauth');
  });

  it('an App connection that can mint a token and list its repositories is ok', async () => {
    const t = spied([
      { method: 'POST', url: mintUrl, status: 201, body: fixture('installation.token.json') },
      { method: 'GET', url: `${API}/installation/repositories?per_page=1`, status: 200, body: { repositories: [] } },
    ]);
    await expect(connectOf(t.fetch, { GITHUB_PRIVATE_KEY: PEM }).checkConnection(app)).resolves.toBe('ok');
  });

  it('an App connection is unavailable when the deployment has no App key', async () => {
    await expect(connectOf(spied([]).fetch, { GITHUB_PRIVATE_KEY: undefined }).checkConnection(app)).resolves.toBe(
      'unavailable',
    );
  });
});

describe('confirmMethod', () => {
  const token: ConnectionContext = {
    connectionId: 'c2',
    externalId: '583231',
    config: {},
    credential: { token: 'ghp_0123456789abcdefghijklmnopqrstuvwxyz' },
  };
  const app: ConnectionContext = { connectionId: 'c1', externalId: '4242', config: {}, credential: {} };
  const mintUrl = `${API}/app/installations/4242/access_tokens`;
  const installationOk = (): RecordedExchange[] => [
    { method: 'POST', url: mintUrl, status: 201, body: fixture('installation.token.json') },
    { method: 'GET', url: `${API}/installation/repositories?per_page=1`, status: 200, body: { repositories: [] } },
  ];
  const confirm = (t: { fetch: typeof fetch }, ctx: ConnectionContext, method: string): Promise<boolean> | undefined =>
    connectOf(t.fetch, { GITHUB_PRIVATE_KEY: PEM }).confirmMethod?.(ctx, method);

  it('confirms app for a connection with no token whose installation answers', async () => {
    await expect(confirm(spied(installationOk()), app, 'app')).resolves.toBe(true);
  });

  it('refuses app when a token is stored, without any request', async () => {
    const t = spied([]);
    await expect(confirm(t, token, 'app')).resolves.toBe(false);
    expect(t.seen).toEqual([]);
  });

  it('refuses app when the installation is gone', async () => {
    await expect(confirm(spied([{ method: 'POST', url: mintUrl, status: 404 }]), app, 'app')).resolves.toBe(false);
  });

  it('confirms token for a stored token whose user lookup works', async () => {
    const t = spied([{ method: 'GET', url: `${API}/user`, status: 200, body: fixture('user.json') }]);
    await expect(confirm(t, token, 'token')).resolves.toBe(true);
  });

  it('refuses token when no token is stored, without any request', async () => {
    const t = spied([]);
    await expect(confirm(t, app, 'token')).resolves.toBe(false);
    expect(t.seen).toEqual([]);
  });

  it('refuses token when the user lookup fails', async () => {
    const t = spied([{ method: 'GET', url: `${API}/user`, status: 401, body: {} }]);
    await expect(confirm(t, token, 'token')).resolves.toBe(false);
  });

  it('refuses an unknown method and a network failure', async () => {
    await expect(confirm(spied([]), token, 'oauth')).resolves.toBe(false);
    await expect(connectOf(() => Promise.reject(new TypeError('down'))).confirmMethod?.(token, 'token')).resolves.toBe(
      false,
    );
  });
});

describe('registerWebhookTarget', () => {
  const token: ConnectionContext = {
    connectionId: 'c2',
    externalId: '583231',
    config: {},
    credential: { token: 'ghp_0123456789abcdefghijklmnopqrstuvwxyz' },
  };
  const url = 'https://desk.test/webhooks/github/o/c2';
  const hooksUrl = `${API}/repos/acme/api/hooks`;
  const hooks = (status: number, body: unknown, headers?: Record<string, string>): RecordedExchange => ({
    method: 'GET',
    url: `${hooksUrl}?per_page=100`,
    status,
    body,
    ...(headers ? { headers } : {}),
  });

  it('github: existing hook for the url -> registered, no POST', async () => {
    const t = spied([hooks(200, [{ config: { url } }])]);
    const out = await connectOf(t.fetch).registerWebhookTarget?.(token, { url, secret: 's', path: 'acme/api' });
    expect(out).toEqual({ status: 'registered', scope: 'target' });
    expect(t.seen.filter((s) => s.method === 'POST')).toEqual([]);
  });

  it('github: no hook -> one POST with the url and secret, registered/target', async () => {
    const t = spied([
      hooks(200, [{ config: { url: 'https://other.test/h' } }]),
      { method: 'POST', url: hooksUrl, status: 201, body: { id: 1 } },
    ]);
    const out = await connectOf(t.fetch).registerWebhookTarget?.(token, { url, secret: 's3cret', path: 'acme/api' });
    expect(out).toEqual({ status: 'registered', scope: 'target' });
    const posts = t.seen.filter((s) => s.method === 'POST');
    expect(posts.map((p) => p.url)).toEqual([hooksUrl]);
    expect(sentJson(posts[0])).toEqual({
      name: 'web',
      active: true,
      events: ['issue_comment'],
      config: { url, content_type: 'json', secret: 's3cret', insecure_ssl: '0' },
    });
  });

  it('github: not admin (403) on the hooks list -> skipped no_permission', async () => {
    const t = spied([hooks(403, { message: 'Must have admin rights to Repository.' })]);
    const out = await connectOf(t.fetch).registerWebhookTarget?.(token, { url, secret: 's', path: 'acme/api' });
    expect(out).toEqual({ status: 'skipped', reason: 'no_permission', scope: 'target' });
  });

  it('github: not admin (404) on the hooks list -> skipped no_permission', async () => {
    const t = spied([hooks(404, { message: 'Not Found' })]);
    const out = await connectOf(t.fetch).registerWebhookTarget?.(token, { url, secret: 's', path: 'acme/api' });
    expect(out).toEqual({ status: 'skipped', reason: 'no_permission', scope: 'target' });
  });

  it('github: 403 on create -> skipped no_permission', async () => {
    const t = spied([hooks(200, []), { method: 'POST', url: hooksUrl, status: 403, body: { message: 'no' } }]);
    const out = await connectOf(t.fetch).registerWebhookTarget?.(token, { url, secret: 's', path: 'acme/api' });
    expect(out).toEqual({ status: 'skipped', reason: 'no_permission', scope: 'target' });
  });

  it('github: 429 -> throws PluginError rate_limited', async () => {
    const t = spied([hooks(429, { message: 'slow down' }, { 'retry-after': '30' })]);
    await expect(
      connectOf(t.fetch).registerWebhookTarget?.(token, { url, secret: 's', path: 'acme/api' }),
    ).rejects.toMatchObject({ code: 'rate_limited' });
  });

  it('github: 401 -> throws PluginError reauth', async () => {
    const t = spied([hooks(401, { message: 'Bad credentials' })]);
    await expect(
      connectOf(t.fetch).registerWebhookTarget?.(token, { url, secret: 's', path: 'acme/api' }),
    ).rejects.toMatchObject({ code: 'reauth' });
  });

  it('github: one call never lists other repos (no cap)', async () => {
    const t = spied([hooks(200, [{ config: { url } }])]);
    await connectOf(t.fetch).registerWebhookTarget?.(token, { url, secret: 's', path: 'acme/api' });
    expect(t.seen.map((s) => s.url)).toEqual([`${hooksUrl}?per_page=100`]);
  });

  it('github: a malformed repository path is not_found and sends nothing', async () => {
    const t = spied([]);
    await expect(
      connectOf(t.fetch).registerWebhookTarget?.(token, { url, secret: 's', path: 'acme/api/extra' }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(t.seen).toEqual([]);
  });

  it('github: the bulk registerWebhook is gone', () => {
    expect(connectOf(spied([]).fetch).registerWebhook).toBeUndefined();
  });
});

describe('deploymentReady', () => {
  const webhookOf = (config: Record<string, unknown>): WebhookPart => {
    const deps: PluginDeps = {
      config,
      fetch: spied([]).fetch,
      now: () => NOW,
      publicOrigin: 'https://desk.test',
      log: { warn: () => undefined },
    };
    const part = githubProvider.create(deps).webhook;
    if (!part) throw new Error('no webhook part');
    return part;
  };

  it('github: deploymentReady follows GITHUB_WEBHOOK_SECRET', () => {
    expect(webhookOf({ GITHUB_WEBHOOK_SECRET: 'whsec' }).deploymentReady?.()).toBe(true);
    expect(webhookOf({}).deploymentReady?.()).toBe(false);
  });
});
