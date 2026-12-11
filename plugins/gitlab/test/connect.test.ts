import { readFileSync } from 'node:fs';
import type { ConnectionContext, ConnectPart, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { gitlabProvider } from '../src/index';

const API = 'https://gitlab.com/api/v4';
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
    config,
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

describe('webhookSetup', () => {
  it('gitlab: lists the comment events and a signing secret', async () => {
    const { gitlabManifest } = await import('../src/manifest');
    expect(gitlabManifest.webhookSetup).toEqual({
      values: [{ label: 'Events to subscribe to', value: 'Comments' }],
      usesSecret: true,
    });
  });
});

describe('connect methods', () => {
  it('offers only the token way: no redirect method, no OAuth', async () => {
    expect(gitlabProvider.manifest.connect.map((m) => m.id)).toEqual(['token']);
    expect(gitlabProvider.manifest.connect.some((m) => m.actsAsPerson)).toBe(false);
    expect(Object.keys(gitlabProvider.config.shape)).toEqual(['GITLAB_BASE_URL']);
    const { part } = connectOf([]);
    for (const methodId of ['token', 'person']) {
      await expect(part.startConnect({ methodId, state: 'S', redirectUri: REDIRECT })).rejects.toMatchObject({
        code: 'not_found',
      });
    }
    expect(part.refreshCredential).toBeUndefined();
  });

  it('refuses the person way that was removed', async () => {
    const { part } = connectOf([]);
    await expect(
      part.completeConnect({ methodId: 'person', params: { code: 'abc' }, redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('uses the configured GitLab host', async () => {
    const { part, sent } = connectOf(
      [
        { method: 'GET', url: 'https://git.example.com/api/v4/user', status: 200, body: fixture('user.json') },
        { method: 'GET', url: /^https:\/\/git\.example\.com\/api\/v4\/projects\?/, status: 200, body: [] },
      ],
      { GITLAB_BASE_URL: 'https://git.example.com/' },
    );
    const done = await part.completeConnect({ methodId: 'token', fields: { token: 'glpat-x' }, redirectUri: REDIRECT });
    expect(done.manageUrl).toBe('https://git.example.com/-/user_settings/personal_access_tokens');
    expect(new URL(sent[0]?.url ?? '').origin).toBe('https://git.example.com');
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
