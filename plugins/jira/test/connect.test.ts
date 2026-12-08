import { readFileSync } from 'node:fs';
import type { ConnectionContext, ConnectPart, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { jiraProvider, jiraManifest } from '../src/index';

const SITE = 'https://acme.atlassian.net';
const CLOUD = 'https://api.atlassian.com/ex/jira/11111111-2222-3333-4444-555555555555';
const REDIRECT = 'https://desk.test/api/connections/jira/callback';
const API_TOKEN = `ATATT3${'a'.repeat(30)}`;
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

interface Call {
  method: string;
  url: string;
  body: unknown;
  authorization: string | undefined;
}

function connectOf(
  exchanges: RecordedExchange[],
  config: Record<string, unknown> = { JIRA_CLIENT_ID: 'cid', JIRA_CLIENT_SECRET: 'csecret' },
): { connect: ConnectPart; calls: Call[] } {
  const t = recordedTransport(exchanges);
  const calls: Call[] = [];
  const spy: typeof fetch = (input, init) => {
    calls.push({
      method: (init?.method ?? 'GET').toUpperCase(),
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      authorization: new Headers(init?.headers).get('authorization') ?? undefined,
    });
    return t.fetch(input, init);
  };
  const deps: PluginDeps = {
    config,
    fetch: spy,
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  return { connect: jiraProvider.create(deps).connect, calls };
}

const basic = `Basic ${Buffer.from(`mia@example.com:${API_TOKEN}`).toString('base64')}`;
const myself: RecordedExchange = {
  method: 'GET',
  url: `${SITE}/rest/api/3/myself`,
  status: 200,
  body: fixture('myself.json'),
};
const fields = { site: 'acme.atlassian.net', email: 'mia@example.com', apiToken: API_TOKEN };

describe('manifest', () => {
  it('offers a token form and Atlassian sign-in, board and identity only', () => {
    expect(jiraManifest.connect.map((m) => [m.id, m.kind, m.actsAsPerson])).toEqual([
      ['token', 'form', false],
      ['person', 'redirect', true],
    ]);
    expect(jiraManifest.offers).toEqual({ code: false, board: true, identity: true });
    expect(jiraManifest.intake).toEqual(['webhook', 'polling']);
    expect(jiraManifest.changeRequestLabel).toBe('Pull request');
    expect(new RegExp(jiraManifest.secretShapes[0] ?? '').test(API_TOKEN)).toBe(true);
  });

  it('jira: tip and setup guide link', () => {
    expect(jiraManifest.webhookTip).toBe(
      'Webhooks need a Jira account that is allowed to create webhooks (Jira admin).',
    );
    expect(jiraManifest.docsUrl).toBe(
      'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-jira.md',
    );
  });
});

describe('completeConnect', () => {
  it('completeConnect(token) reads /myself', async () => {
    const { connect, calls } = connectOf([myself]);
    await expect(connect.completeConnect({ methodId: 'token', fields, redirectUri: REDIRECT })).resolves.toEqual({
      externalId: 'acme.atlassian.net:5b10a2844c20165700ede21g',
      accountName: 'acme.atlassian.net',
      capabilities: { code: false, board: true },
      config: { apiBase: SITE, siteUrl: SITE },
      credential: { email: 'mia@example.com', apiToken: API_TOKEN },
      actingAs: null,
      manageUrl: 'https://id.atlassian.com/manage-profile/security/api-tokens',
    });
    expect(calls[0]?.authorization).toBe(basic);
  });

  it('accepts a site typed as a full https url and refuses hosts that are not Atlassian Cloud', async () => {
    const ok = connectOf([myself]);
    await expect(
      ok.connect.completeConnect({
        methodId: 'token',
        fields: { ...fields, site: 'https://acme.atlassian.net/' },
        redirectUri: REDIRECT,
      }),
    ).resolves.toMatchObject({ config: { apiBase: SITE } });
    for (const site of [
      'http://acme.atlassian.net',
      'evil.test',
      'https://evil.test/acme.atlassian.net',
      'https://u:p@acme.atlassian.net',
      'https://atlassian.net.evil.test',
    ]) {
      const { connect, calls } = connectOf([myself]);
      await expect(
        connect.completeConnect({ methodId: 'token', fields: { ...fields, site }, redirectUri: REDIRECT }),
      ).rejects.toMatchObject({ code: 'not_found' });
      expect(calls).toEqual([]);
    }
  });

  it('refuses missing fields and a token Atlassian does not accept', async () => {
    const { connect } = connectOf([{ method: 'GET', url: `${SITE}/rest/api/3/myself`, status: 401 }]);
    await expect(
      connect.completeConnect({ methodId: 'token', fields: { site: fields.site }, redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'reauth' });
    await expect(connect.completeConnect({ methodId: 'token', fields, redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'reauth',
      message: 'reauth',
    });
  });

  it('completeConnect(person) exchanges the code, picks the site and acts as the person', async () => {
    const { connect, calls } = connectOf([
      { method: 'POST', url: 'https://auth.atlassian.com/oauth/token', status: 200, body: fixture('oauth.token.json') },
      {
        method: 'GET',
        url: 'https://api.atlassian.com/oauth/token/accessible-resources',
        status: 200,
        body: [{ id: '11111111-2222-3333-4444-555555555555', url: SITE, name: 'acme', scopes: ['read:jira-work'] }],
      },
      { method: 'GET', url: `${CLOUD}/rest/api/3/myself`, status: 200, body: fixture('myself.json') },
    ]);
    await expect(
      connect.completeConnect({ methodId: 'person', params: { code: 'c1' }, redirectUri: REDIRECT }),
    ).resolves.toEqual({
      externalId: 'acme.atlassian.net:5b10a2844c20165700ede21g',
      accountName: 'acme',
      capabilities: { code: false, board: true },
      config: { apiBase: CLOUD, siteUrl: SITE },
      credential: {
        token: 'eyJhbGciOiJIUzI1NiJ9.example-access.signature',
        refreshToken: 'example-refresh-token-1',
        expiresAt: '2026-11-12T11:00:00.000Z',
      },
      actingAs: { login: 'Mia Krystof' },
      manageUrl: 'https://id.atlassian.com/manage-profile/apps',
    });
    expect(calls[0]?.body).toEqual({
      grant_type: 'authorization_code',
      client_id: 'cid',
      client_secret: 'csecret',
      code: 'c1',
      redirect_uri: REDIRECT,
    });
    expect(calls[2]?.authorization).toBe('Bearer eyJhbGciOiJIUzI1NiJ9.example-access.signature');
  });

  it('refuses a person callback with no code, no reachable site, and an unknown method', async () => {
    await expect(
      connectOf([]).connect.completeConnect({ methodId: 'person', params: {}, redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'reauth' });
    const none = connectOf([
      { method: 'POST', url: 'https://auth.atlassian.com/oauth/token', status: 200, body: fixture('oauth.token.json') },
      { method: 'GET', url: 'https://api.atlassian.com/oauth/token/accessible-resources', status: 200, body: [] },
    ]);
    await expect(
      none.connect.completeConnect({ methodId: 'person', params: { code: 'c' }, redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      connectOf([]).connect.completeConnect({ methodId: 'nope', redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('startConnect', () => {
  it('sends the person to Atlassian authorization with the scopes the desk needs', async () => {
    const { url } = await connectOf([]).connect.startConnect({
      methodId: 'person',
      state: 'S1',
      redirectUri: REDIRECT,
    });
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe('https://auth.atlassian.com/authorize');
    expect(u.searchParams.get('audience')).toBe('api.atlassian.com');
    expect(u.searchParams.get('client_id')).toBe('cid');
    expect(u.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(u.searchParams.get('state')).toBe('S1');
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('prompt')).toBe('consent');
    expect(u.searchParams.get('scope')).toBe('read:jira-work write:jira-work read:me offline_access');
  });

  it('is unavailable without an OAuth client and refuses other methods', async () => {
    await expect(
      connectOf([], {}).connect.startConnect({ methodId: 'person', state: 'S', redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'unavailable' });
    await expect(
      connectOf([]).connect.startConnect({ methodId: 'token', state: 'S', redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('checkConnection', () => {
  const ctx: ConnectionContext = {
    connectionId: 'c1',
    externalId: '5b10a2844c20165700ede21g',
    config: { apiBase: SITE, siteUrl: SITE },
    credential: { email: 'mia@example.com', apiToken: API_TOKEN },
  };

  it('is ok for a working credential, reauth on 401 and 403, unavailable otherwise', async () => {
    await expect(connectOf([myself]).connect.checkConnection(ctx)).resolves.toBe('ok');
    for (const [status, want] of [
      [401, 'reauth'],
      [403, 'reauth'],
      [500, 'unavailable'],
    ] as const) {
      const { connect } = connectOf([{ method: 'GET', url: `${SITE}/rest/api/3/myself`, status }]);
      await expect(connect.checkConnection(ctx)).resolves.toBe(want);
    }
    await expect(connectOf([]).connect.checkConnection({ ...ctx, credential: {} })).resolves.toBe('reauth');
  });
});

describe('refreshCredential', () => {
  const ctx: ConnectionContext = {
    connectionId: 'c1',
    externalId: '5b10a2844c20165700ede21g',
    config: { apiBase: CLOUD, siteUrl: SITE },
    credential: { token: 'old', refreshToken: 'r-old', expiresAt: '2026-11-12T09:00:00.000Z' },
  };

  it('exchanges the refresh token and keeps the new one', async () => {
    const { connect, calls } = connectOf([
      { method: 'POST', url: 'https://auth.atlassian.com/oauth/token', status: 200, body: fixture('oauth.token.json') },
    ]);
    await expect(connect.refreshCredential?.(ctx)).resolves.toEqual({
      credential: {
        token: 'eyJhbGciOiJIUzI1NiJ9.example-access.signature',
        refreshToken: 'example-refresh-token-1',
        expiresAt: '2026-11-12T11:00:00.000Z',
      },
      expiresAt: '2026-11-12T11:00:00.000Z',
    });
    expect(calls[0]?.body).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'r-old' });
    expect(connect.credentialExpiresAt?.(ctx.credential)).toBe('2026-11-12T09:00:00.000Z');
    expect(connect.credentialExpiresAt?.({ apiToken: 'x' })).toBeNull();
  });

  it('needs a reconnect with no refresh token or when Atlassian refuses it', async () => {
    await expect(
      connectOf([]).connect.refreshCredential?.({ ...ctx, credential: { token: 'old' } }),
    ).rejects.toMatchObject({ code: 'reauth' });
    const { connect } = connectOf([
      { method: 'POST', url: 'https://auth.atlassian.com/oauth/token', status: 403, body: { error: 'invalid_grant' } },
    ]);
    await expect(connect.refreshCredential?.(ctx)).rejects.toMatchObject({ code: 'reauth', message: 'reauth' });
  });
});

describe('registerWebhookTarget', () => {
  const ctx: ConnectionContext = {
    connectionId: 'c1',
    externalId: '5b10a2844c20165700ede21g',
    config: { apiBase: SITE, siteUrl: SITE },
    credential: { email: 'mia@example.com', apiToken: API_TOKEN },
  };
  const url = 'https://desk.test/webhooks/jira/o1/c1';

  it('jira: registers once with scope account', async () => {
    const { connect, calls } = connectOf([
      { method: 'GET', url: `${SITE}/rest/webhooks/1.0/webhook`, status: 200, body: [] },
      { method: 'POST', url: `${SITE}/rest/webhooks/1.0/webhook`, status: 201, body: {} },
    ]);
    await expect(connect.registerWebhookTarget?.(ctx, { url, secret: 'hook-secret-1', path: 'ABC' })).resolves.toEqual({
      status: 'registered',
      scope: 'account',
    });
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
      { name: 'Agent Desk', url, events: ['comment_created'], excludeBody: false, secret: 'hook-secret-1' },
    ]);
  });

  it('jira: the same site hook answers any path and a second path adds no hook', async () => {
    const { connect, calls } = connectOf([
      { method: 'GET', url: `${SITE}/rest/webhooks/1.0/webhook`, status: 200, body: [{ url, name: 'Agent Desk' }] },
    ]);
    for (const path of ['ABC', 'XYZ', '']) {
      await expect(connect.registerWebhookTarget?.(ctx, { url, secret: 'hook-secret-1', path })).resolves.toEqual({
        status: 'registered',
        scope: 'account',
      });
    }
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('jira: existing site hook reused', async () => {
    const { connect, calls } = connectOf([
      { method: 'GET', url: `${SITE}/rest/webhooks/1.0/webhook`, status: 200, body: [{ url, name: 'Agent Desk' }] },
    ]);
    await connect.registerWebhookTarget?.(ctx, { url, secret: 'hook-secret-1', path: 'ABC' });
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('jira: 403 → throws PluginError', async () => {
    const { connect } = connectOf([{ method: 'GET', url: `${SITE}/rest/webhooks/1.0/webhook`, status: 403 }]);
    await expect(connect.registerWebhookTarget?.(ctx, { url, secret: 's', path: 'ABC' })).rejects.toMatchObject({
      code: 'reauth',
    });
  });

  it('jira: registerWebhook is gone, the host uses registerWebhookTarget', () => {
    expect(connectOf([]).connect.registerWebhook).toBeUndefined();
  });
});
