import { readFileSync } from 'node:fs';
import type { ConnectionContext, ConnectPart, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { gitlabProvider } from '../src/index';

const API = 'https://gitlab.com/api/v4';
const OAUTH = 'https://gitlab.com/oauth/token';
const REDIRECT = 'https://desk.test/api/connections/gitlab/callback';
const NOW = new Date('2026-11-12T10:00:00Z');

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

const ctx: ConnectionContext = {
  connectionId: 'c1',
  externalId: '1',
  config: {},
  credential: { token: 'glpat-aaaaaaaaaaaaaaaaaaaa' },
};

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function connectOf(
  exchanges: RecordedExchange[],
  config: Record<string, unknown> = {},
): { part: ConnectPart; sent: Sent[] } {
  const t = recordedTransport(exchanges);
  const sent: Sent[] = [];
  const deps: PluginDeps = {
    config: { GITLAB_CLIENT_ID: 'cid', GITLAB_CLIENT_SECRET: 'csecret', ...config },
    fetch: (input, init) => {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      sent.push({
        method: init?.method ?? 'GET',
        url: String(input),
        headers,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return t.fetch(input, init);
    },
    now: () => NOW,
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  return { part: gitlabProvider.create(deps).connect, sent };
}

const user: RecordedExchange = { method: 'GET', url: `${API}/user`, status: 200, body: fixture('user.json') };
const projects = (body: unknown): RecordedExchange => ({
  method: 'GET',
  url: /^https:\/\/gitlab\.com\/api\/v4\/projects\?/,
  status: 200,
  body,
});
const oauth: RecordedExchange = { method: 'POST', url: OAUTH, status: 200, body: fixture('oauth.token.json') };

describe('startConnect', () => {
  it('sends the person way to GitLab authorization with the api scope', async () => {
    const { part } = connectOf([]);
    const { url } = await part.startConnect({ methodId: 'person', state: 'S1', redirectUri: REDIRECT });
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe('https://gitlab.com/oauth/authorize');
    expect(u.searchParams.get('scope')).toBe('api');
    expect(u.searchParams.get('state')).toBe('S1');
    expect(u.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(u.searchParams.get('client_id')).toBe('cid');
  });

  it('knows no redirect for the token way, and is unavailable without an OAuth client', async () => {
    await expect(
      connectOf([]).part.startConnect({ methodId: 'token', state: 'S', redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      connectOf([], { GITLAB_CLIENT_ID: undefined }).part.startConnect({
        methodId: 'person',
        state: 'S',
        redirectUri: REDIRECT,
      }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('uses the configured GitLab host', async () => {
    const { part } = connectOf([], { GITLAB_BASE_URL: 'https://git.example.com/' });
    const { url } = await part.startConnect({ methodId: 'person', state: 'S', redirectUri: REDIRECT });
    expect(new URL(url).origin).toBe('https://git.example.com');
  });

  it('refuses a host that is not https when the plugin is built', () => {
    expect(() => connectOf([], { GITLAB_BASE_URL: 'http://git.example.com' })).toThrowError(
      expect.objectContaining({ code: 'unavailable' }) as Error,
    );
  });
});

describe('completeConnect(token)', () => {
  it("completeConnect(token) reads the token's user and project", async () => {
    const { part, sent } = connectOf([
      user,
      projects([{ id: 3, path_with_namespace: 'acme/widgets', namespace: { full_path: 'acme' } }]),
    ]);
    const done = await part.completeConnect({
      methodId: 'token',
      fields: { token: ' glpat-aaaaaaaaaaaaaaaaaaaa ' },
      redirectUri: REDIRECT,
    });
    expect(done).toEqual({
      externalId: '1',
      accountName: 'john_smith',
      capabilities: { code: true, board: true },
      config: {},
      credential: { token: 'glpat-aaaaaaaaaaaaaaaaaaaa' },
      actingAs: null,
      manageUrl: 'https://gitlab.com/-/user_settings/personal_access_tokens',
    });
    expect(sent.map((s) => s.url.replace(API, ''))).toEqual([
      '/user',
      expect.stringMatching(/^\/projects\?/) as string,
    ]);
    expect(sent[0]?.headers.authorization).toBe('Bearer glpat-aaaaaaaaaaaaaaaaaaaa');
  });

  it('names a bot token by the namespace of the project it reaches', async () => {
    const bot = { ...(fixture('user.json') as object), username: 'project_3_bot_x', bot: true };
    const { part } = connectOf([
      { method: 'GET', url: `${API}/user`, status: 200, body: bot },
      projects([{ id: 3, path_with_namespace: 'acme/widgets', namespace: { full_path: 'acme' } }]),
    ]);
    const done = await part.completeConnect({
      methodId: 'token',
      fields: { token: 'glpat-aaaaaaaaaaaaaaaaaaaa' },
      redirectUri: REDIRECT,
    });
    expect(done.accountName).toBe('acme');
  });

  it('asks to reconnect on a missing token, a refused token, and an unknown way', async () => {
    const { part } = connectOf([
      { method: 'GET', url: `${API}/user`, status: 401, body: { message: '401 Unauthorized' } },
    ]);
    await expect(part.completeConnect({ methodId: 'token', fields: {}, redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'reauth',
    });
    await expect(
      part.completeConnect({ methodId: 'token', fields: { token: 'glpat-bad' }, redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'reauth' });
    await expect(part.completeConnect({ methodId: 'zzz', redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('completeConnect(person)', () => {
  it('completeConnect(person) exchanges the code and stores the refresh token', async () => {
    const { part, sent } = connectOf([oauth, user]);
    const done = await part.completeConnect({ methodId: 'person', params: { code: 'abc' }, redirectUri: REDIRECT });
    expect(done).toMatchObject({
      externalId: '1',
      accountName: 'john_smith',
      actingAs: { login: 'john_smith' },
      manageUrl: 'https://gitlab.com/-/user_settings/applications',
      credential: {
        token: 'de6780bc506a0446309bd9362820ba8aed28aa506c71eedbe1c5c4f9dd350e54',
        refreshToken: '8257e65c97202ed1726cf9571600918f3bffb2544b400e0b6d53c5e9ee5b3a1f',
        expiresAt: '2026-11-12T12:00:00.000Z',
      },
    });
    expect(sent[0]?.body).toEqual({
      client_id: 'cid',
      client_secret: 'csecret',
      code: 'abc',
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
    });
  });

  it('asks to reconnect when there is no code or GitLab refuses it', async () => {
    await expect(
      connectOf([oauth]).part.completeConnect({ methodId: 'person', params: {}, redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'reauth' });
    const refused = connectOf([{ method: 'POST', url: OAUTH, status: 400, body: { error: 'invalid_grant' } }]).part;
    await expect(
      refused.completeConnect({ methodId: 'person', params: { code: 'old' }, redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'reauth' });
  });
});

describe('refreshCredential', () => {
  it('refreshCredential returns a new access token and expiry', async () => {
    const { part, sent } = connectOf([oauth]);
    const out = await part.refreshCredential?.({ ...ctx, credential: { token: 'old', refreshToken: 'r-old' } });
    expect(out).toEqual({
      credential: {
        token: 'de6780bc506a0446309bd9362820ba8aed28aa506c71eedbe1c5c4f9dd350e54',
        refreshToken: '8257e65c97202ed1726cf9571600918f3bffb2544b400e0b6d53c5e9ee5b3a1f',
        expiresAt: '2026-11-12T12:00:00.000Z',
      },
      expiresAt: '2026-11-12T12:00:00.000Z',
    });
    expect(sent[0]?.body).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'r-old' });
  });

  it('asks to reconnect when there is no refresh token', async () => {
    await expect(connectOf([oauth]).part.refreshCredential?.(ctx)).rejects.toMatchObject({ code: 'reauth' });
  });

  it('reads the expiry stored in the credential', () => {
    const { part } = connectOf([]);
    expect(part.credentialExpiresAt?.({ token: 't', expiresAt: '2026-11-12T12:00:00.000Z' })).toBe(
      '2026-11-12T12:00:00.000Z',
    );
    expect(part.credentialExpiresAt?.({ token: 't' })).toBeNull();
  });
});

describe('registerWebhookTarget', () => {
  const url = 'https://desk.test/webhooks/gitlab/o/c1';
  const projectUrl = `${API}/projects/acme%2Fwidgets`;
  const project = (level: number | null, group: number | null = null): RecordedExchange => ({
    method: 'GET',
    url: projectUrl,
    status: 200,
    body: {
      id: 3,
      permissions: {
        project_access: level === null ? null : { access_level: level },
        group_access: group === null ? null : { access_level: group },
      },
    },
  });
  const hooks = (body: unknown): RecordedExchange => ({
    method: 'GET',
    url: `${projectUrl}/hooks`,
    status: 200,
    body,
  });
  const create: RecordedExchange = { method: 'POST', url: `${projectUrl}/hooks`, status: 201, body: { id: 9 } };

  it('gitlab: no hook -> one POST with the url and token, registered/target', async () => {
    const { part, sent } = connectOf([project(40), hooks([{ id: 1, url: 'https://other.test/h' }]), create]);
    const out = await part.registerWebhookTarget?.(ctx, { url, secret: 's3cret', path: 'acme/widgets' });
    expect(out).toEqual({ status: 'registered', scope: 'target' });
    expect(sent.filter((s) => s.method === 'POST').map((s) => s.body)).toEqual([
      { url, token: 's3cret', note_events: true, enable_ssl_verification: true },
    ]);
  });

  it('gitlab: existing hook for the url is reused, no POST', async () => {
    const { part, sent } = connectOf([project(50), hooks([{ id: 1, url }])]);
    const out = await part.registerWebhookTarget?.(ctx, { url, secret: 's', path: 'acme/widgets' });
    expect(out).toEqual({ status: 'registered', scope: 'target' });
    expect(sent.filter((s) => s.method === 'POST')).toEqual([]);
  });

  it('gitlab: access_level 30 -> skipped no_permission, nothing listed or created', async () => {
    const { part, sent } = connectOf([project(30)]);
    const out = await part.registerWebhookTarget?.(ctx, { url, secret: 's', path: 'acme/widgets' });
    expect(out).toEqual({ status: 'skipped', reason: 'no_permission', scope: 'target' });
    expect(sent.map((s) => s.url)).toEqual([projectUrl]);
  });

  it('gitlab: the higher of project and group access counts', async () => {
    const { part } = connectOf([project(30, 40), hooks([]), create]);
    const out = await part.registerWebhookTarget?.(ctx, { url, secret: 's', path: 'acme/widgets' });
    expect(out).toEqual({ status: 'registered', scope: 'target' });
  });

  it('gitlab: no access at all -> skipped no_permission', async () => {
    const { part } = connectOf([project(null)]);
    const out = await part.registerWebhookTarget?.(ctx, { url, secret: 's', path: 'acme/widgets' });
    expect(out).toEqual({ status: 'skipped', reason: 'no_permission', scope: 'target' });
  });

  it('gitlab: 404 on the project -> skipped no_permission', async () => {
    const { part } = connectOf([{ method: 'GET', url: projectUrl, status: 404, body: { message: '404 Not found' } }]);
    const out = await part.registerWebhookTarget?.(ctx, { url, secret: 's', path: 'acme/widgets' });
    expect(out).toEqual({ status: 'skipped', reason: 'no_permission', scope: 'target' });
  });

  it('gitlab: 429 -> throws PluginError rate_limited', async () => {
    const { part } = connectOf([
      { method: 'GET', url: projectUrl, status: 429, body: {}, headers: { 'retry-after': '30' } },
    ]);
    await expect(part.registerWebhookTarget?.(ctx, { url, secret: 's', path: 'acme/widgets' })).rejects.toMatchObject({
      code: 'rate_limited',
    });
  });

  it('gitlab: one call never lists other projects (no cap)', async () => {
    const { part, sent } = connectOf([project(40), hooks([{ id: 1, url }])]);
    await part.registerWebhookTarget?.(ctx, { url, secret: 's', path: 'acme/widgets' });
    expect(sent.map((s) => s.url)).toEqual([projectUrl, `${projectUrl}/hooks`]);
  });

  it('gitlab: a malformed project path is not_found and sends nothing', async () => {
    const { part, sent } = connectOf([]);
    await expect(part.registerWebhookTarget?.(ctx, { url, secret: 's', path: '../x' })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(sent).toEqual([]);
  });

  it('gitlab: the bulk registerWebhook is gone', () => {
    expect(connectOf([]).part.registerWebhook).toBeUndefined();
  });
});

describe('checkConnection', () => {
  it('answers ok, reauth on 401 and unavailable on an outage', async () => {
    await expect(connectOf([user]).part.checkConnection(ctx)).resolves.toBe('ok');
    await expect(
      connectOf([{ method: 'GET', url: `${API}/user`, status: 401 }]).part.checkConnection(ctx),
    ).resolves.toBe('reauth');
    await expect(
      connectOf([{ method: 'GET', url: `${API}/user`, status: 503 }]).part.checkConnection(ctx),
    ).resolves.toBe('unavailable');
  });
});
