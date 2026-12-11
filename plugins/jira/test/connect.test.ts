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
  it('offers a token form only, with board and directory', () => {
    expect(jiraManifest.connect.map((m) => [m.id, m.kind, m.actsAsPerson])).toEqual([['token', 'form', false]]);
    expect(jiraManifest.offers).toEqual({ code: false, board: true, directory: true });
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

describe('webhookSetup', () => {
  it('jira: lists the comment events and a signing secret', async () => {
    const { jiraManifest } = await import('../src/manifest');
    expect(jiraManifest.webhookSetup).toEqual({
      values: [{ label: 'Events to subscribe to', value: 'Comment created' }],
      usesSecret: true,
    });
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
