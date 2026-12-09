import { readFileSync } from 'node:fs';
import type { ConnectPart, ConnectionContext, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { trelloProvider } from '../src/index';

const API = 'https://api.trello.com/1';
const TOKEN = `ATTA${'a'.repeat(64)}`;
const KEY = 'k'.repeat(32);
const me = JSON.parse(readFileSync(new URL('./fixtures/members.me.json', import.meta.url), 'utf8')) as unknown;

const ctx: ConnectionContext = {
  connectionId: 'c1',
  externalId: '5e1a2b3c4d5e6f7a8b9c0001',
  config: {},
  credential: { apiKey: KEY, token: TOKEN },
};

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function connectOf(
  exchanges: RecordedExchange[],
  config: Record<string, unknown> = { TRELLO_API_KEY: 'deploy-key', TRELLO_API_SECRET: 's' },
): { part: ConnectPart; sent: Sent[] } {
  const t = recordedTransport(exchanges);
  const sent: Sent[] = [];
  const deps: PluginDeps = {
    config,
    fetch: (input, init) => {
      sent.push({
        method: init?.method ?? 'GET',
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return t.fetch(input, init);
    },
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  return { part: trelloProvider.create(deps).connect, sent };
}

const meExchange = (status = 200, body: unknown = me): RecordedExchange => ({
  method: 'GET',
  url: new RegExp(`^${API}/members/me\\?`),
  status,
  body,
});

describe('completeConnect', () => {
  it('completeConnect(key) reads members/me', async () => {
    const { part, sent } = connectOf([meExchange()]);
    await expect(
      part.completeConnect({ methodId: 'key', fields: { apiKey: KEY, token: ` ${TOKEN} ` }, redirectUri: 'https://x' }),
    ).resolves.toEqual({
      externalId: '5e1a2b3c4d5e6f7a8b9c0001',
      accountName: 'jdoe',
      capabilities: { code: false, board: true },
      config: {},
      credential: { apiKey: KEY, token: TOKEN },
      actingAs: null,
      manageUrl: 'https://trello.com/my/account',
    });
    expect(sent[0]?.headers.authorization).toBe(`OAuth oauth_consumer_key="${KEY}", oauth_token="${TOKEN}"`);
    expect(sent[0]?.url).not.toContain(TOKEN);
  });

  it('completeConnect(key) without a key or token asks to reconnect', async () => {
    const { part, sent } = connectOf([]);
    await expect(
      part.completeConnect({ methodId: 'key', fields: { apiKey: KEY }, redirectUri: 'https://x' }),
    ).rejects.toMatchObject({ code: 'reauth' });
    expect(sent).toEqual([]);
  });

  it('completeConnect(key) with a token Trello refuses is reauth', async () => {
    const { part } = connectOf([meExchange(401, 'invalid token')]);
    await expect(
      part.completeConnect({ methodId: 'key', fields: { apiKey: KEY, token: TOKEN }, redirectUri: 'https://x' }),
    ).rejects.toMatchObject({ code: 'reauth' });
  });

  it('completeConnect(person) uses the deployment key and acts as the person', async () => {
    const { part, sent } = connectOf([meExchange()]);
    const done = await part.completeConnect({ methodId: 'person', params: { token: TOKEN }, redirectUri: 'https://x' });
    expect(done.credential).toEqual({ apiKey: 'deploy-key', token: TOKEN });
    expect(done.actingAs).toEqual({ login: 'jdoe' });
    expect(sent[0]?.headers.authorization).toContain('oauth_consumer_key="deploy-key"');
  });

  it('completeConnect(person) without a token is reauth, and an unknown method is not_found', async () => {
    const { part } = connectOf([]);
    await expect(
      part.completeConnect({ methodId: 'person', params: {}, redirectUri: 'https://x' }),
    ).rejects.toMatchObject({ code: 'reauth' });
    await expect(part.completeConnect({ methodId: 'zzz', redirectUri: 'https://x' })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('completeConnect(person) without a deployment key is unavailable', async () => {
    const { part } = connectOf([], {});
    await expect(
      part.completeConnect({ methodId: 'person', params: { token: TOKEN }, redirectUri: 'https://x' }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('startConnect', () => {
  it('sends the person to Trello with the state and the return URL', async () => {
    const { part } = connectOf([]);
    const { url } = await part.startConnect({ methodId: 'person', state: 'st-1', redirectUri: 'https://desk.test/cb' });
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe('https://trello.com/1/authorize');
    expect(u.searchParams.get('key')).toBe('deploy-key');
    expect(u.searchParams.get('scope')).toBe('read,write');
    expect(u.searchParams.get('expiration')).toBe('never');
    const back = new URL(u.searchParams.get('return_url') ?? '');
    expect(back.origin + back.pathname).toBe('https://desk.test/cb');
    expect(back.searchParams.get('state')).toBe('st-1');
  });

  it('refuses an unknown method', async () => {
    const { part } = connectOf([]);
    await expect(part.startConnect({ methodId: 'key', state: 's', redirectUri: 'https://x' })).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('checkConnection', () => {
  it('is ok when Trello knows the token', async () => {
    const { part } = connectOf([meExchange()]);
    await expect(part.checkConnection(ctx)).resolves.toBe('ok');
  });

  it('401 becomes reauth', async () => {
    const { part } = connectOf([meExchange(401, 'invalid token')]);
    await expect(part.checkConnection(ctx)).resolves.toBe('reauth');
  });

  it('a server error is unavailable', async () => {
    const { part } = connectOf([meExchange(503, 'down')]);
    await expect(part.checkConnection(ctx)).resolves.toBe('unavailable');
  });

  it('a connection without a token is reauth', async () => {
    const { part } = connectOf([]);
    await expect(part.checkConnection({ ...ctx, credential: {} })).resolves.toBe('reauth');
  });
});

describe('registerWebhookTarget', () => {
  // Trello signs deliveries with the deployment's app secret, so only a connection made with the deployment's key can verify.
  const deployCtx: ConnectionContext = { ...ctx, credential: { apiKey: 'deploy-key', token: TOKEN } };
  const url = 'https://desk.test/webhooks/trello/o1/c1';
  const boardId = '5f1a2b3c4d5e6f7a8b9c0d1e';
  const hooks = new RegExp(`^${API}/tokens/${TOKEN}/webhooks`);

  it('trello: without the deployment secret returns skipped secret_missing', async () => {
    const { part, sent } = connectOf([], { TRELLO_API_KEY: 'deploy-key' });
    await expect(part.registerWebhookTarget?.(deployCtx, { url, secret: 'unused', path: boardId })).resolves.toEqual({
      status: 'skipped',
      reason: 'secret_missing',
      scope: 'connection',
    });
    expect(sent).toEqual([]);
  });

  it('trello: a pasted key that is not the deployment key returns skipped key_not_deployment with scope connection', async () => {
    const { part, sent } = connectOf([]);
    await expect(part.registerWebhookTarget?.(ctx, { url, secret: 'unused', path: boardId })).resolves.toEqual({
      status: 'skipped',
      reason: 'key_not_deployment',
      scope: 'connection',
    });
    expect(sent).toEqual([]);
  });

  it('trello: existing webhook for url and board → registered, no POST', async () => {
    const { part, sent } = connectOf([
      { method: 'GET', url: hooks, status: 200, body: [{ callbackURL: url, idModel: boardId }] },
    ]);
    await expect(part.registerWebhookTarget?.(deployCtx, { url, secret: 'unused', path: boardId })).resolves.toEqual({
      status: 'registered',
      scope: 'target',
    });
    expect(sent.map((s) => s.method)).toEqual(['GET']);
  });

  it('trello: new board → one POST', async () => {
    const { part, sent } = connectOf([
      // A hook for this url on another board, and one for this board on another url, do not count.
      {
        method: 'GET',
        url: hooks,
        status: 200,
        body: [
          { callbackURL: url, idModel: 'other-board' },
          { callbackURL: 'https://other.test/x', idModel: boardId },
        ],
      },
      { method: 'POST', url: `${API}/webhooks`, status: 200, body: { id: 'w1' } },
    ]);
    await expect(part.registerWebhookTarget?.(deployCtx, { url, secret: 'unused', path: boardId })).resolves.toEqual({
      status: 'registered',
      scope: 'target',
    });
    expect(sent.filter((s) => s.method === 'POST').map((p) => p.body)).toEqual([
      { callbackURL: url, idModel: boardId, description: 'Agent Desk' },
    ]);
    expect(sent.every((s) => !s.url.includes('callbackURL'))).toBe(true);
  });

  it('trello: no cap (no listing of other boards)', async () => {
    const { part, sent } = connectOf([
      { method: 'GET', url: hooks, status: 200, body: [] },
      { method: 'POST', url: `${API}/webhooks`, status: 200, body: { id: 'w1' } },
    ]);
    await part.registerWebhookTarget?.(deployCtx, { url, secret: 'unused', path: boardId });
    expect(sent.some((s) => s.url.includes('/members/me/boards'))).toBe(false);
  });

  it('trello: a board id with odd characters is sent as data, never put in a path', async () => {
    const odd = "o'brien/%41";
    const { part, sent } = connectOf([
      { method: 'GET', url: hooks, status: 200, body: [] },
      { method: 'POST', url: `${API}/webhooks`, status: 200, body: { id: 'w1' } },
    ]);
    await part.registerWebhookTarget?.(deployCtx, { url, secret: 'unused', path: odd });
    expect(sent.find((s) => s.method === 'POST')?.body).toMatchObject({ idModel: odd });
    expect(sent.every((s) => !s.url.includes('brien'))).toBe(true);
  });

  it('trello: registerWebhook is gone, the host uses registerWebhookTarget', () => {
    const { part } = connectOf([]);
    expect(part.registerWebhook).toBeUndefined();
  });
});

describe('manifest', () => {
  it('says the token comes back in the address fragment, so the host returns to its web landing page', async () => {
    const { trelloManifest } = await import('../src/manifest');
    expect(trelloManifest.returnsInFragment).toBe(true);
  });

  it('trello: tip and setup guide link', async () => {
    const { trelloManifest } = await import('../src/manifest');
    expect(trelloManifest.webhookTip).toBe(
      "Webhooks need the deployment's own Trello API key and secret (TRELLO_API_KEY, TRELLO_API_SECRET). A pasted key from another app can only poll.",
    );
    expect(trelloManifest.docsUrl).toBe(
      'https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-trello.md',
    );
  });
});
