import { readFileSync } from 'node:fs';
import type { ConnectionContext, ConnectPart, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { jiraProvider, jiraManifest } from '../src/index';

const SITE = 'https://acme.atlassian.net';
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
  config: Record<string, unknown> = {},
  unreachable = false,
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
    if (unreachable) return Promise.reject(new TypeError('fetch failed'));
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
const GATEWAY = 'https://api.atlassian.com/ex/jira/7d1f0c5e-3b2a-4c8e-9a61-2f4b8d0e1a35';
const fields = { site: 'acme.atlassian.net', email: 'mia@example.com', apiToken: API_TOKEN };

describe('manifest', () => {
  it('offers a token form only, with board and directory', () => {
    expect(jiraManifest.connect.map((m) => [m.id, m.kind, m.actsAsPerson])).toEqual([['token', 'form', false]]);
    expect(jiraManifest.offers).toEqual({ code: false, board: true, directory: true });
    expect(jiraManifest.intake).toEqual(['webhook', 'polling']);
    expect(jiraManifest.changeRequestLabel).toBe('Pull request');
    expect(new RegExp(jiraManifest.secretShapes[0] ?? '').test(API_TOKEN)).toBe(true);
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
      ).rejects.toMatchObject({ code: 'conflict', reason: 'setup_field_invalid', field: 'site' });
      expect(calls).toEqual([]);
    }
  });

  it('empty site, email, token each give a field error and save nothing', async () => {
    for (const field of ['site', 'email', 'apiToken'] as const) {
      const { connect, calls } = connectOf([myself]);
      await expect(
        connect.completeConnect({ methodId: 'token', fields: { ...fields, [field]: '  ' }, redirectUri: REDIRECT }),
      ).rejects.toMatchObject({ code: 'conflict', reason: 'setup_field_invalid', field });
      expect(calls).toEqual([]);
    }
  });

  it('a 401 is a field error on apiToken', async () => {
    const { connect } = connectOf([
      { method: 'GET', url: `${SITE}/rest/api/3/myself`, status: 401 },
      { method: 'GET', url: `${SITE}/_edge/tenant_info`, status: 200, body: fixture('tenant_info.json') },
      { method: 'GET', url: `${GATEWAY}/rest/api/3/myself`, status: 401 },
    ]);
    const err: unknown = await connect
      .completeConnect({ methodId: 'token', fields, redirectUri: REDIRECT })
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'conflict', reason: 'setup_field_invalid', field: 'apiToken' });
    expect(JSON.stringify(err)).not.toContain(API_TOKEN);
  });

  it('a scoped token connects through the gateway', async () => {
    const { connect, calls } = connectOf([
      { method: 'GET', url: `${SITE}/rest/api/3/myself`, status: 401 },
      { method: 'GET', url: `${SITE}/_edge/tenant_info`, status: 200, body: fixture('tenant_info.json') },
      { method: 'GET', url: `${GATEWAY}/rest/api/3/myself`, status: 200, body: fixture('myself.json') },
    ]);
    await expect(connect.completeConnect({ methodId: 'token', fields, redirectUri: REDIRECT })).resolves.toMatchObject({
      config: { apiBase: GATEWAY, siteUrl: SITE },
      credential: { email: 'mia@example.com', apiToken: API_TOKEN },
    });
    expect(calls.map((c) => c.url)).toEqual([
      `${SITE}/rest/api/3/myself`,
      `${SITE}/_edge/tenant_info`,
      `${GATEWAY}/rest/api/3/myself`,
    ]);
  });

  it('tenant_info 404 or no cloud id ends as a site error and leaks no token', async () => {
    for (const info of [
      { status: 404 },
      { status: 200, body: {} },
      { status: 200, body: { cloudId: 'not-a-cloud-id' } },
    ]) {
      const { connect } = connectOf([
        { method: 'GET', url: `${SITE}/rest/api/3/myself`, status: 401 },
        { method: 'GET', url: `${SITE}/_edge/tenant_info`, ...info },
      ]);
      const err: unknown = await connect
        .completeConnect({ methodId: 'token', fields, redirectUri: REDIRECT })
        .catch((e) => e);
      expect(err).toMatchObject({ code: 'conflict', reason: 'setup_field_invalid', field: 'site' });
      expect(JSON.stringify(err)).not.toContain(API_TOKEN);
    }
  });

  it('a 404 on /myself is a site error', async () => {
    const { connect } = connectOf([{ method: 'GET', url: `${SITE}/rest/api/3/myself`, status: 404 }]);
    await expect(connect.completeConnect({ methodId: 'token', fields, redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'conflict',
      reason: 'setup_field_invalid',
      field: 'site',
    });
  });

  it('a 403 on /myself is a conflict with no field and saves nothing', async () => {
    const { connect } = connectOf([
      { method: 'GET', url: `${SITE}/rest/api/3/myself`, status: 403, body: fixture('myself.403.json') },
    ]);
    const err: unknown = await connect
      .completeConnect({ methodId: 'token', fields, redirectUri: REDIRECT })
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'conflict', upstreamStatus: 403 });
    expect((err as { field?: string }).field).toBeUndefined();
    expect((err as { code: string }).code).not.toBe('reauth');
  });

  it('a CAPTCHA lockout is a conflict with no field', async () => {
    const { connect } = connectOf([
      {
        method: 'GET',
        url: `${SITE}/rest/api/3/myself`,
        status: 401,
        headers: { 'X-Seraph-LoginReason': 'AUTHENTICATION_DENIED_CAPTCHA_CHALLENGE' },
      },
    ]);
    const err: unknown = await connect
      .completeConnect({ methodId: 'token', fields, redirectUri: REDIRECT })
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'conflict' });
    expect((err as { field?: string }).field).toBeUndefined();
  });

  it('no answer is unreachable, not refused', async () => {
    const { connect } = connectOf([], {}, true);
    await expect(connect.completeConnect({ methodId: 'token', fields, redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'unavailable',
    });
  });

  it('reconnect sends only the /myself probe', async () => {
    const { connect, calls } = connectOf([myself]);
    await connect.completeConnect({ methodId: 'token', fields, redirectUri: REDIRECT });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${SITE}/rest/api/3/myself`]);
  });

  it('connect creates no webhook and the definition has no registerWebhookTarget', async () => {
    const { connect, calls } = connectOf([myself]);
    await connect.completeConnect({ methodId: 'token', fields, redirectUri: REDIRECT });
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(connect.registerWebhookTarget).toBeUndefined();
    expect(connect.registerWebhook).toBeUndefined();
  });

  it('refuses the removed person method and an unknown method', async () => {
    for (const methodId of ['person', 'nope']) {
      await expect(
        connectOf([]).connect.completeConnect({ methodId, params: { code: 'c' }, redirectUri: REDIRECT }),
      ).rejects.toMatchObject({ code: 'not_found' });
    }
  });
});

describe('startConnect', () => {
  it('has no redirect method: every method is refused', async () => {
    for (const methodId of ['person', 'token']) {
      await expect(
        connectOf([]).connect.startConnect({ methodId, state: 'S', redirectUri: REDIRECT }),
      ).rejects.toMatchObject({ code: 'not_found' });
    }
  });
});

describe('no OAuth', () => {
  it('has an empty config schema and no credential refresh', () => {
    expect(Object.keys(jiraProvider.config.shape)).toEqual([]);
    const { connect } = connectOf([], {});
    expect(connect.refreshCredential).toBeUndefined();
  });
});

describe('checkConnection', () => {
  const ctx: ConnectionContext = {
    connectionId: 'c1',
    externalId: '5b10a2844c20165700ede21g',
    config: { apiBase: SITE, siteUrl: SITE },
    credential: { email: 'mia@example.com', apiToken: API_TOKEN },
  };

  it('is ok for a working credential, reauth on 401, unavailable on 403 and other failures', async () => {
    await expect(connectOf([myself]).connect.checkConnection(ctx)).resolves.toBe('ok');
    for (const [status, want] of [
      [401, 'reauth'],
      [403, 'unavailable'],
      [500, 'unavailable'],
    ] as const) {
      const { connect } = connectOf([{ method: 'GET', url: `${SITE}/rest/api/3/myself`, status }]);
      await expect(connect.checkConnection(ctx)).resolves.toBe(want);
    }
    await expect(connectOf([]).connect.checkConnection({ ...ctx, credential: {} })).resolves.toBe('reauth');
  });
});
