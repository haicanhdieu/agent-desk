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

function connectOf(fetchFn: typeof fetch): ConnectPart {
  const deps: PluginDeps = {
    config: {},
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

const SETUP = { appId: '123', slug: 'agent-desk', privateKey: PEM };
const appInfo: RecordedExchange = {
  method: 'GET',
  url: `${API}/app`,
  status: 200,
  body: { id: 123, slug: 'agent-desk' },
};
const installationOf = (appId: number): RecordedExchange => ({
  method: 'GET',
  url: `${API}/app/installations/4242`,
  status: 200,
  body: { id: 4242, app_id: appId, account: { login: 'acme', type: 'Organization' } },
});
const installedOn = (...ids: number[]): RecordedExchange => ({
  method: 'GET',
  url: `${API}/app/installations?per_page=2`,
  status: 200,
  body: ids.map((id) => ({ id })),
});
const jwtPayload = (s: Seen | undefined): { iss: string; iat: number; exp: number } => {
  const jwt = (s?.headers.authorization ?? '').replace('Bearer ', '');
  return JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8'));
};
const appCtx: ConnectionContext = {
  connectionId: 'c1',
  externalId: '4242',
  config: { appId: '123', slug: 'agent-desk' },
  credential: { privateKey: PEM },
};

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
    expect(githubManifest.connect.find((m) => m.id === 'app')?.label).toBe('GitHub App');
    expect(githubManifest.connect.find((m) => m.id === 'app')?.description).toBe(
      'Create a GitHub App for this project, then enter its App ID, URL slug, and downloaded private key. Agent Desk uses the App installation to access only repositories where you install the App. If the App is not installed yet, GitHub opens in a new tab: select the account and repositories the App should access, then install it. Agent Desk connects by itself when that is done.',
    );
    expect(githubManifest.connect.find((m) => m.id === 'token')?.label).toBe('Personal access token');
  });

  it('declares the PEM private key as a bounded secret file with its messages', () => {
    const app = githubManifest.connect.find((m) => m.id === 'app');
    const setup = app?.kind === 'redirect' ? app.setup : undefined;
    expect(setup?.find((f) => f.key === 'appId')).toMatchObject({
      label: 'App ID',
      pattern: '^[0-9]+$',
      messages: { required: 'Enter the numeric App ID.', invalid: 'Enter the numeric App ID.' },
    });
    expect(setup?.find((f) => f.key === 'slug')).toMatchObject({
      label: 'App slug',
      messages: { required: 'Enter the App slug.', mismatch: 'This slug does not match the App ID.' },
    });
    const key = setup?.find((f) => f.key === 'privateKey');
    expect(key).toMatchObject({
      label: 'Private key',
      type: 'secret-file',
      accept: '.pem',
      maxBytes: 16384,
      messages: {
        required: 'Choose the private key file (.pem) for this App.',
        invalid: 'This file is not a PEM private key. Choose the .pem file GitHub gave you.',
      },
    });
    expect(new RegExp(key?.pattern ?? '(?!)').test(PEM)).toBe(true);
    expect(new RegExp(key?.pattern ?? '(?!)').test('not a key')).toBe(false);
  });

  it('declares no deployment config keys and the token shapes it redacts', () => {
    expect(Object.keys(githubProvider.config.shape)).toEqual([]);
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

  it('the App method asks for no webhook secret, and connect saves none even when one is sent', async () => {
    const app = githubManifest.connect.find((m) => m.id === 'app');
    const keys = app?.kind === 'redirect' ? (app.setup ?? []).map((f) => f.key) : [];
    expect(keys).toEqual(['appId', 'slug', 'privateKey', 'clientId', 'clientSecret']);
    const done = await connectOf(spied([installationOf(123)]).fetch).completeConnect({
      methodId: 'app',
      params: { installation_id: '4242', setup_action: 'install' },
      setup: { ...SETUP, webhookSecret: 'a-webhook-secret-123' },
      redirectUri: REDIRECT,
    });
    expect(done.webhookSecret).toBeUndefined();
    expect(JSON.stringify(done)).not.toContain('a-webhook-secret-123');
  });

  it('declares what a person copies into the GitHub webhook settings, with a signing secret', () => {
    expect(githubManifest.webhookSetup).toEqual({
      values: [
        { label: 'Content type', value: 'application/json' },
        { label: 'Events to subscribe to', value: 'Issue comments' },
      ],
      usesSecret: true,
    });
  });
});

describe('startConnect', () => {
  const start = (t: { fetch: typeof fetch }, setup: Record<string, string> | undefined): Promise<{ url: string }> =>
    connectOf(t.fetch).startConnect({ methodId: 'app', state: 'S1', redirectUri: REDIRECT, setup });

  it('startConnect builds the install URL from the project slug', async () => {
    const t = spied([appInfo, installedOn()]);
    const out = await start(t, SETUP);
    const url = new URL(out.url);
    expect(`${url.origin}${url.pathname}`).toBe('https://github.com/apps/agent-desk/installations/new');
    expect(url.searchParams.get('state')).toBe('S1');
    expect(jwtPayload(t.seen[0])).toMatchObject({ iss: '123' });
  });

  // GitHub opens the settings page of an App that is already installed and never calls back.
  it('an App already installed goes straight to our callback with that installation', async () => {
    const t = spied([appInfo, installedOn(4242)]);
    const url = new URL((await start(t, SETUP)).url);
    expect(`${url.origin}${url.pathname}`).toBe(REDIRECT);
    expect(Object.fromEntries(url.searchParams)).toEqual({ state: 'S1', installation_id: '4242' });
    expect(jwtPayload(t.seen[1])).toMatchObject({ iss: '123' });
  });

  it('an installed App with a client id goes to the user authorization, which calls back', async () => {
    const setup = { ...SETUP, clientId: 'cid', clientSecret: 'csecret' };
    const url = new URL((await start(spied([appInfo, installedOn(4242)]), setup)).url);
    expect(`${url.origin}${url.pathname}`).toBe('https://github.com/login/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: 'cid', redirect_uri: REDIRECT, state: 'S1' });
    expect(url.toString()).not.toContain('csecret');
  });

  it('an App with several installations keeps the install page, where the account is chosen', async () => {
    const url = new URL((await start(spied([appInfo, installedOn(4242, 4343)]), SETUP)).url);
    expect(url.pathname).toBe('/apps/agent-desk/installations/new');
  });

  it('a failure of the installations list fails the start and builds no URL', async () => {
    const failed: RecordedExchange = {
      method: 'GET',
      url: `${API}/app/installations?per_page=2`,
      status: 502,
      body: {},
    };
    await expect(start(spied([appInfo, failed]), SETUP)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('non-numeric appId fails on field appId, without a request', async () => {
    const t = spied([appInfo]);
    await expect(start(t, { ...SETUP, appId: '12x' })).rejects.toMatchObject({
      code: 'conflict',
      reason: 'setup_field_invalid',
      field: 'appId',
    });
    expect(t.seen).toEqual([]);
  });

  it.each(['appId', 'slug', 'privateKey'])('a missing %s fails on that field', async (field) => {
    const setup: Record<string, string> = { ...SETUP };
    delete setup[field];
    await expect(start(spied([appInfo]), setup)).rejects.toMatchObject({ reason: 'setup_field_invalid', field });
  });

  it('a slug different from GET /app fails on field slug and the error text holds no key', async () => {
    const err: unknown = await start(spied([appInfo]), { ...SETUP, slug: 'someone-elses-app' }).catch((e) => e);
    expect(err).toMatchObject({ code: 'conflict', reason: 'setup_field_invalid', field: 'slug' });
    expect(JSON.stringify(err)).not.toContain('PRIVATE KEY');
    expect(String((err as Error).message)).not.toContain('PRIVATE KEY');
  });

  it('a non-PEM key fails on field privateKey, without a request', async () => {
    const t = spied([appInfo]);
    await expect(start(t, { ...SETUP, privateKey: 'not a key' })).rejects.toMatchObject({
      reason: 'setup_field_invalid',
      field: 'privateKey',
    });
    expect(t.seen).toEqual([]);
  });

  it('a key that GitHub refuses for this App fails on field privateKey', async () => {
    await expect(start(spied([{ method: 'GET', url: `${API}/app`, status: 401 }]), SETUP)).rejects.toMatchObject({
      reason: 'setup_field_invalid',
      field: 'privateKey',
    });
  });

  it('is unavailable without setup values', async () => {
    await expect(start(spied([]), undefined)).rejects.toMatchObject({ code: 'unavailable' });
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
});

// An App without a Setup URL never sends the person back: the host finds the installation with the entered values.
describe('lookupConnect', () => {
  const list = (body: unknown, status = 200): RecordedExchange => ({
    method: 'GET',
    url: `${API}/app/installations?per_page=100`,
    status,
    body,
  });
  const requests = (body: unknown, status = 200): RecordedExchange => ({
    method: 'GET',
    url: `${API}/app/installation-requests?per_page=1`,
    status,
    body,
  });
  const lookup = async (...exchanges: RecordedExchange[]) => {
    const t = spied(exchanges);
    return { t, found: await connectOf(t.fetch).lookupConnect?.({ methodId: 'app', setup: SETUP }) };
  };

  it('every start of the App asks the host to look the installation up', async () => {
    for (const ids of [[], [4242], [4242, 4343]]) {
      const started = await connectOf(spied([appInfo, installedOn(...ids)]).fetch).startConnect({
        methodId: 'app',
        state: 'S1',
        redirectUri: REDIRECT,
        setup: SETUP,
      });
      expect(started.lookup).toBe(true);
    }
  });

  it('gives no account while the App is not installed', async () => {
    const { t, found } = await lookup(list([]), requests([]));
    expect(found).toEqual({ accounts: [], approval: false });
    expect(jwtPayload(t.seen[0])).toMatchObject({ iss: '123' });
  });

  it('says when an owner has to approve the install', async () => {
    expect((await lookup(list([]), requests([{ id: 1 }]))).found).toEqual({ accounts: [], approval: true });
  });

  it('a failed read of the requests is no failure of the lookup', async () => {
    expect((await lookup(list([]), requests({}, 404))).found).toEqual({ accounts: [] });
  });

  it('gives every installation of the App by its account name', async () => {
    const { t, found } = await lookup(
      list([
        { id: 4242, account: { login: 'acme' } },
        { id: 4343, account: null },
      ]),
    );
    expect(found).toEqual({
      accounts: [
        { id: '4242', name: 'acme' },
        { id: '4343', name: '4343' },
      ],
    });
    expect(t.seen).toHaveLength(1);
  });

  it('an outage is unavailable, and another method is unknown', async () => {
    await expect(lookup(list({}, 502))).rejects.toMatchObject({ code: 'unavailable' });
    await expect(connectOf(spied([]).fetch).lookupConnect?.({ methodId: 'token', setup: SETUP })).rejects.toMatchObject(
      { code: 'not_found' },
    );
  });
});

describe('confirmConnect', () => {
  const confirm = (setup: Record<string, string>, over: { account?: string; params?: Record<string, string> }) =>
    connectOf(spied([]).fetch).confirmConnect?.({
      methodId: 'app',
      state: 'S9',
      redirectUri: REDIRECT,
      setup,
      ...over,
    });
  const withClient = { ...SETUP, clientId: 'cid', clientSecret: 'csecret' };

  it('asks nothing without a client id and secret', async () => {
    expect(await confirm(SETUP, { account: '4242' })).toBeNull();
    expect(await confirm({ ...SETUP, clientId: 'cid' }, { account: '4242' })).toBeNull();
  });

  it.each([{ account: '4242' }, { params: { installation_id: '4242' } }])(
    'goes to the user authorization with a client id and secret (%j)',
    async (over) => {
      const out = await confirm(withClient, over);
      const url = new URL(out?.url ?? '');
      expect(`${url.origin}${url.pathname}`).toBe('https://github.com/login/oauth/authorize');
      expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: 'cid', redirect_uri: REDIRECT, state: 'S9' });
      expect(out?.account).toBe('4242');
      expect(out?.url).not.toContain('csecret');
    },
  );

  it.each([{}, { account: '../x' }])('refuses a return without a usable installation (%j)', async (over) => {
    await expect(confirm(withClient, over)).rejects.toMatchObject({ code: 'reauth' });
  });

  it('another method is unknown', async () => {
    await expect(
      connectOf(spied([]).fetch).confirmConnect?.({
        methodId: 'token',
        state: 's',
        redirectUri: REDIRECT,
        setup: SETUP,
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('completeConnect', () => {
  const complete = (
    t: { fetch: typeof fetch },
    params: Record<string, string> | undefined,
    setup: Record<string, string> | undefined = SETUP,
  ): ReturnType<ConnectPart['completeConnect']> =>
    connectOf(t.fetch).completeConnect({ methodId: 'app', params, setup, redirectUri: REDIRECT });

  it('completeConnect returns display values and never the key in config or displayValues', async () => {
    const t = spied([installationOf(123)]);
    const done = await complete(t, { installation_id: '4242', setup_action: 'install' }, SETUP);
    expect(done).toEqual({
      externalId: '4242',
      accountName: 'acme',
      capabilities: { code: true, board: true },
      config: { appId: '123', slug: 'agent-desk' },
      credential: { privateKey: PEM },
      actingAs: null,
      manageUrl: 'https://github.com/organizations/acme/settings/installations/4242',
      displayValues: [
        { label: 'App ID', value: '123' },
        { label: 'App slug', value: 'agent-desk' },
        { label: 'Private key', value: 'set' },
      ],
    });
    expect(JSON.stringify(done.config)).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(done.displayValues)).not.toContain('PRIVATE KEY');
    expect(jwtPayload(t.seen[0])).toMatchObject({ iss: '123' });
    // No client id in the setup: no OAuth exchange.
    expect(t.seen.map((s) => s.url)).toEqual([`${API}/app/installations/4242`]);
  });

  it('completeConnect keeps the optional client id and secret in the credential and exchanges the code', async () => {
    const t = spied([installationOf(123), oauthOk, installations]);
    const done = await complete(
      t,
      { code: 'the-code', installation_id: '4242' },
      {
        ...SETUP,
        clientId: 'cid',
        clientSecret: 'csecret',
      },
    );
    expect(done.credential).toEqual({ privateKey: PEM, clientId: 'cid', clientSecret: 'csecret' });
    expect(done.webhookSecret).toBeUndefined();
    expect(sentJson(t.seen.find((s) => s.url === OAUTH))).toMatchObject({
      client_id: 'cid',
      client_secret: 'csecret',
      code: 'the-code',
      redirect_uri: REDIRECT,
    });
    // The user token proves access and is dropped: it is never stored or returned.
    expect(JSON.stringify(done)).not.toContain('ghu_');
  });

  it('completeConnect(app) keeps the account id, which a rename does not change, in the config', async () => {
    const withId = {
      ...installationOf(123),
      body: { id: 4242, app_id: 123, account: { id: 777, login: 'acme-renamed', type: 'Organization' } },
    };
    const done = await complete(spied([withId]), { installation_id: '4242' });
    expect(done.config).toEqual({ appId: '123', slug: 'agent-desk', accountId: '777' });
  });

  it('completeConnect(app) gives no account id when the provider sent none', async () => {
    const done = await complete(spied([installationOf(123)]), { installation_id: '4242' });
    expect(done.config).not.toHaveProperty('accountId');
  });

  it('a return from the user authorization takes the one installation the user can see', async () => {
    const t = spied([oauthOk, installations, installationOf(123)]);
    const done = await complete(t, { code: 'the-code' }, { ...SETUP, clientId: 'cid', clientSecret: 'csecret' });
    expect(done.externalId).toBe('4242');
    expect(done.accountName).toBe('acme');
    // The code is single use.
    expect(t.seen.filter((s) => s.url === OAUTH)).toHaveLength(1);
  });

  const acme = { login: 'acme', type: 'Organization' };
  it.each([
    [[]],
    [
      [
        { id: 4242, account: acme },
        { id: 4343, account: acme },
      ],
    ],
  ])('a return without an installation id is refused when the user sees %j', async (seen) => {
    const t = spied([oauthOk, { ...installations, body: { installations: seen } }]);
    await expect(
      complete(t, { code: 'the-code' }, { ...SETUP, clientId: 'cid', clientSecret: 'csecret' }),
    ).rejects.toMatchObject({ code: 'reauth' });
  });

  it('an installation of another App is refused', async () => {
    await expect(complete(spied([installationOf(999)]), { installation_id: '4242' })).rejects.toMatchObject({
      code: 'reauth',
    });
    await expect(
      complete(spied([{ method: 'GET', url: `${API}/app/installations/4242`, status: 404 }]), {
        installation_id: '4242',
      }),
    ).rejects.toMatchObject({ code: 'reauth' });
  });

  it('completeConnect(app) refuses an installation the signed-in GitHub user cannot see', async () => {
    const t = spied([{ ...installationOf(123), url: `${API}/app/installations/9999` }, oauthOk, installations]);
    await expect(
      complete(
        t,
        { code: 'the-code', installation_id: '9999' },
        { ...SETUP, clientId: 'cid', clientSecret: 'csecret' },
      ),
    ).rejects.toMatchObject({ code: 'reauth' });
  });

  it.each<[Record<string, string> | undefined, Record<string, string> | undefined]>([
    [{}, SETUP],
    [{ installation_id: 'x' }, SETUP],
    [{ installation_id: '4242' }, undefined],
    [{ installation_id: '4242' }, { ...SETUP, appId: 'nope' }],
  ])('completeConnect(app) refuses a callback without usable params and setup (%j)', async (params, setup) => {
    const t = spied([installationOf(123)]);
    await expect(
      connectOf(t.fetch).completeConnect({ methodId: 'app', params, setup, redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'reauth' });
    expect(t.seen).toEqual([]);
  });

  it('completeConnect(app) refuses a code GitHub does not accept', async () => {
    const t = spied([
      installationOf(123),
      { method: 'POST', url: OAUTH, status: 200, body: { error: 'bad_verification_code', error_description: 'x' } },
    ]);
    await expect(
      complete(t, { code: 'old', installation_id: '4242' }, { ...SETUP, clientId: 'cid', clientSecret: 'csecret' }),
    ).rejects.toMatchObject({ code: 'reauth', message: 'reauth' });
  });

  it('completeConnect(app) uses no installation without a code when the App has a client id: it asks for the authorization', async () => {
    const t = spied([installationOf(123)]);
    const setup = { ...SETUP, clientId: 'cid', clientSecret: 'csecret' };
    for (const i of [{ params: { installation_id: '4242' } }, { account: '4242' }]) {
      await expect(
        connectOf(t.fetch).completeConnect({ methodId: 'app', setup, redirectUri: REDIRECT, ...i }),
      ).rejects.toMatchObject({ code: 'conflict', reason: 'confirmation_required' });
    }
    expect(t.seen).toEqual([]);
    // Declining the authorization is a refusal, not a reason to ask again.
    await expect(
      connectOf(t.fetch).completeConnect({
        methodId: 'app',
        setup,
        redirectUri: REDIRECT,
        account: '4242',
        params: { error: 'access_denied' },
      }),
    ).rejects.toMatchObject({ code: 'reauth' });
  });

  it('completeConnect(app) takes the chosen installation, read with the App own key', async () => {
    const t = spied([installationOf(123)]);
    const done = await connectOf(t.fetch).completeConnect({
      methodId: 'app',
      account: '4242',
      setup: SETUP,
      redirectUri: REDIRECT,
    });
    expect(done).toMatchObject({ externalId: '4242', accountName: 'acme' });
    expect(jwtPayload(t.seen[0])).toMatchObject({ iss: '123' });
    await expect(
      connectOf(spied([installationOf(999)]).fetch).completeConnect({
        methodId: 'app',
        account: '4242',
        setup: SETUP,
        redirectUri: REDIRECT,
      }),
    ).rejects.toMatchObject({ code: 'reauth' });
  });

  it('completeConnect(app) refuses a chosen installation the authorized person cannot see', async () => {
    const seen = { ...installations, body: { installations: [{ id: 7, account: { login: 'other' } }] } };
    await expect(
      connectOf(spied([oauthOk, seen]).fetch).completeConnect({
        methodId: 'app',
        account: '4242',
        params: { code: 'the-code' },
        setup: { ...SETUP, clientId: 'cid', clientSecret: 'csecret' },
        redirectUri: REDIRECT,
      }),
    ).rejects.toMatchObject({ code: 'reauth' });
  });

  it('a return that only says an owner was asked is an approval that waits', async () => {
    const t = spied([]);
    await expect(complete(t, { setup_action: 'request' })).rejects.toMatchObject({
      code: 'conflict',
      reason: 'approval_pending',
    });
    expect(t.seen).toEqual([]);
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
  const app = appCtx;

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
    await expect(connectOf(t.fetch).checkConnection(app)).resolves.toBe('reauth');
  });

  it('an App connection whose key does not sign for the App needs reconnect', async () => {
    const t = spied([{ method: 'POST', url: mintUrl, status: 401 }]);
    await expect(connectOf(t.fetch).checkConnection(app)).resolves.toBe('reauth');
  });

  it('an App connection that can mint a token and list its repositories is ok', async () => {
    const t = spied([
      { method: 'POST', url: mintUrl, status: 201, body: fixture('installation.token.json') },
      { method: 'GET', url: `${API}/installation/repositories?per_page=1`, status: 200, body: { repositories: [] } },
    ]);
    await expect(connectOf(t.fetch).checkConnection(app)).resolves.toBe('ok');
    expect(jwtPayload(t.seen[0])).toMatchObject({ iss: '123' });
  });

  it('an App connection with no stored key needs reconnect, without a request', async () => {
    const t = spied([]);
    await expect(connectOf(t.fetch).checkConnection({ ...app, credential: {} })).resolves.toBe('reauth');
    expect(t.seen).toEqual([]);
  });
});

describe('confirmMethod', () => {
  const token: ConnectionContext = {
    connectionId: 'c2',
    externalId: '583231',
    config: {},
    credential: { token: 'ghp_0123456789abcdefghijklmnopqrstuvwxyz' },
  };
  const app = appCtx;
  const mintUrl = `${API}/app/installations/4242/access_tokens`;
  const installationOk = (): RecordedExchange[] => [
    { method: 'POST', url: mintUrl, status: 201, body: fixture('installation.token.json') },
    { method: 'GET', url: `${API}/installation/repositories?per_page=1`, status: 200, body: { repositories: [] } },
  ];
  const confirm = (t: { fetch: typeof fetch }, ctx: ConnectionContext, method: string): Promise<boolean> | undefined =>
    connectOf(t.fetch).confirmMethod?.(ctx, method);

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

  it('refuses an unknown method, and a network failure is unavailable, not a refusal', async () => {
    await expect(confirm(spied([]), token, 'oauth')).resolves.toBe(false);
    await expect(
      connectOf(() => Promise.reject(new TypeError('down'))).confirmMethod?.(token, 'token'),
    ).rejects.toMatchObject({ code: 'unavailable' });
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

  it('github: deploymentReady is true, each project brings its own webhook secret', () => {
    expect(webhookOf({}).deploymentReady?.()).toBe(true);
  });
});
