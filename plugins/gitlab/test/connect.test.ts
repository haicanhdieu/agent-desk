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

describe('registerWebhook', () => {
  it('registerWebhook posts the hook with the secret', async () => {
    const { part, sent } = connectOf([
      projects([{ id: 3, path_with_namespace: 'acme/widgets' }]),
      { method: 'GET', url: `${API}/projects/3/hooks`, status: 200, body: [] },
      { method: 'POST', url: `${API}/projects/3/hooks`, status: 201, body: { id: 9 } },
    ]);
    await part.registerWebhook?.(ctx, { url: 'https://desk.test/webhooks/gitlab/o/c1', secret: 's3cret' });
    const post = sent.find((s) => s.method === 'POST');
    expect(post?.body).toEqual({
      url: 'https://desk.test/webhooks/gitlab/o/c1',
      token: 's3cret',
      note_events: true,
      enable_ssl_verification: true,
    });
    expect(sent[0]?.url).toContain('min_access_level=40');
  });

  it('does not add a second hook for a URL the project already has (a reconnect)', async () => {
    const url = 'https://desk.test/webhooks/gitlab/o/c1';
    const { part, sent } = connectOf([
      projects([
        { id: 3, path_with_namespace: 'acme/widgets' },
        { id: 4, path_with_namespace: 'acme/gadgets' },
      ]),
      { method: 'GET', url: `${API}/projects/3/hooks`, status: 200, body: [{ id: 1, url }] },
      { method: 'GET', url: `${API}/projects/4/hooks`, status: 200, body: [{ id: 2, url: 'https://other.test/h' }] },
      { method: 'POST', url: `${API}/projects/4/hooks`, status: 201, body: { id: 9 } },
    ]);
    await part.registerWebhook?.(ctx, { url, secret: 's3cret' });
    expect(sent.filter((s) => s.method === 'POST').map((s) => s.url)).toEqual([`${API}/projects/4/hooks`]);
  });

  it('has nothing to register on when the credential reaches no project it maintains', async () => {
    const { part } = connectOf([projects([])]);
    await expect(part.registerWebhook?.(ctx, { url: 'https://desk.test/h', secret: 's' })).rejects.toMatchObject({
      code: 'not_found',
    });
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
