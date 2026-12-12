import { readFileSync } from 'node:fs';
import type { ConnectPart, ConnectionContext, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { trelloProvider } from '../src/index';

const API = 'https://api.trello.com/1';
const TOKEN = `ATTA${'a'.repeat(64)}`;
const KEY = 'k'.repeat(32);
const SECRET = 's'.repeat(64);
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
  config: Record<string, unknown> = {},
  noAnswer?: RegExp,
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
      // A request Trello never answers (the network fails), as opposed to an answer with an error status.
      if (noAnswer?.test(String(input))) return Promise.reject(new TypeError('network down'));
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
      part.completeConnect({
        methodId: 'key',
        fields: { apiKey: KEY, apiSecret: SECRET, token: ` ${TOKEN} ` },
        redirectUri: 'https://x',
      }),
    ).resolves.toEqual({
      externalId: '5e1a2b3c4d5e6f7a8b9c0001',
      accountName: 'jdoe',
      capabilities: { code: false, board: true },
      config: {},
      credential: { apiKey: KEY, token: TOKEN },
      webhookSecret: SECRET,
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

  it('completeConnect no longer has a sign-in method: person is not_found and sends nothing', async () => {
    const { part, sent } = connectOf([]);
    await expect(
      part.completeConnect({ methodId: 'person', params: { token: TOKEN }, redirectUri: 'https://x' }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(part.completeConnect({ methodId: 'zzz', redirectUri: 'https://x' })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(sent).toEqual([]);
  });
});

describe('startConnect', () => {
  it('has no redirect flow: every method is not_found', async () => {
    const { part } = connectOf([]);
    for (const methodId of ['person', 'key']) {
      await expect(part.startConnect({ methodId, state: 's', redirectUri: 'https://x' })).rejects.toMatchObject({
        code: 'not_found',
      });
    }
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

describe('connect refusal', () => {
  const PROBE = new RegExp(`^${API}/members/trello\\?`);
  const form = (fields: Record<string, string>) => ({
    methodId: 'key',
    fields,
    redirectUri: 'https://x',
  });
  const members401 = JSON.parse(
    readFileSync(new URL('./fixtures/members.me.401.json', import.meta.url), 'utf8'),
  ) as unknown;
  const probeExchange = (status: number, body: unknown = { id: 'public' }): RecordedExchange => ({
    method: 'GET',
    url: PROBE,
    status,
    body,
  });
  const values = { apiKey: KEY, apiSecret: SECRET, token: TOKEN };

  it('completeConnect: a token equal to the secret is refused on token, and nothing is sent', async () => {
    const { part, sent } = connectOf([]);
    await expect(part.completeConnect(form({ ...values, token: SECRET }))).rejects.toMatchObject({
      code: 'conflict',
      reason: 'setup_field_invalid',
      field: 'token',
    });
    expect(sent).toEqual([]);
  });

  it('completeConnect: me 401 and the key alone accepted refuses the token', async () => {
    const { part } = connectOf([meExchange(401, members401), probeExchange(200)]);
    await expect(part.completeConnect(form(values))).rejects.toMatchObject({
      code: 'conflict',
      reason: 'setup_field_invalid',
      field: 'token',
    });
  });

  it('completeConnect: me 401 and the key alone refused refuses the key', async () => {
    const { part } = connectOf([meExchange(401, members401), probeExchange(401, 'invalid key')]);
    await expect(part.completeConnect(form(values))).rejects.toMatchObject({
      code: 'conflict',
      reason: 'setup_field_invalid',
      field: 'apiKey',
    });
  });

  it('completeConnect: me 401 and an other probe answer is the generic reauth', async () => {
    const { part } = connectOf([meExchange(401, members401), probeExchange(500, 'oops')]);
    await expect(part.completeConnect(form(values))).rejects.toMatchObject({ code: 'reauth' });
  });

  it('completeConnect: me 401 and no probe answer is unavailable', async () => {
    const { part } = connectOf([meExchange(401, members401)], {}, PROBE);
    await expect(part.completeConnect(form(values))).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('completeConnect: Trello not answering on me is unavailable, with no probe', async () => {
    const { part, sent } = connectOf([meExchange(503, 'down')]);
    await expect(part.completeConnect(form(values))).rejects.toMatchObject({ code: 'unavailable' });
    expect(sent).toHaveLength(1);
  });

  it('the probe carries the key only: no token, no secret, no authorization header', async () => {
    const { part, sent } = connectOf([meExchange(401, members401), probeExchange(200)]);
    await part.completeConnect(form(values)).catch(() => undefined);
    const probe = sent[1];
    expect(probe?.method).toBe('GET');
    expect(probe?.url).toBe(`${API}/members/trello?fields=id&key=${KEY}`);
    expect(probe?.url).not.toContain(TOKEN);
    expect(probe?.url).not.toContain(SECRET);
    expect(JSON.stringify(probe?.headers)).not.toContain(TOKEN);
    expect(JSON.stringify(probe?.headers)).not.toContain(SECRET);
    expect(probe?.headers.authorization).toBeUndefined();
  });

  it('completeConnect returns the secret as the webhook secret and keeps it out of the credential', async () => {
    const { part } = connectOf([meExchange()]);
    const done = await part.completeConnect(form(values));
    expect(done.webhookSecret).toBe(SECRET);
    expect(done.credential).toEqual({ apiKey: KEY, token: TOKEN });
  });

  it('completeConnect without the secret asks to reconnect and sends nothing', async () => {
    const { part, sent } = connectOf([]);
    await expect(part.completeConnect(form({ apiKey: KEY, token: TOKEN }))).rejects.toMatchObject({
      code: 'reauth',
    });
    expect(sent).toEqual([]);
  });

  it('there is no registerWebhookTarget: connecting creates no webhook', () => {
    const { part } = connectOf([]);
    expect(part.registerWebhookTarget).toBeUndefined();
  });
});

describe('manifest', () => {
  it('offers the directory, not identity, and only the key and token method without a fragment flow', async () => {
    const { trelloManifest } = await import('../src/manifest');
    expect(trelloManifest.offers).toEqual({ code: false, board: true, directory: true });
    expect(trelloManifest.connect.map((m) => m.id)).toEqual(['key']);
    expect(trelloManifest.returnsInFragment).toBeUndefined();
  });
});
