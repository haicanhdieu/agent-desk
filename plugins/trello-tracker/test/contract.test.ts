import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ProviderManifestSchema, type PluginDeps } from '@agentdesk/plugin-sdk';
import { guideProblems, recordedTransport, runContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { trelloProvider } from '../src/index';
import { trelloManifest } from '../src/manifest';

const API = 'https://api.trello.com/1';
const text = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const json = (name: string): unknown => JSON.parse(text(name));

describe('Trello provider contract', () => {
  it('has a logo that is path data only', () => {
    const logo = trelloManifest.logo;
    expect(logo).not.toBeNull();
    expect(logo?.viewBox).toBe('0 0 24 24');
    expect(logo?.paths).toHaveLength(1);
    // The same plain path-command check the web app applies before drawing (apps/web/src/ds/providerLogos.ts).
    expect(logo?.paths.every((d) => /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s-]+$/.test(d))).toBe(true);
    expect(ProviderManifestSchema.safeParse(trelloManifest).success).toBe(true);
  });

  it('runContractChecks passes', async () => {
    const t = recordedTransport([
      { method: 'GET', url: /\/members\/me\?/, status: 200, body: json('members.me.json') },
      { method: 'GET', url: /\/members\/me\/boards\?/, status: 200, body: json('members.me.boards.json') },
      {
        method: 'GET',
        url: /\/boards\/5f1a2b3c4d5e6f7a8b9c0d1e\/actions\?/,
        status: 200,
        body: json('board.actions.json'),
      },
      { method: 'GET', url: /\/boards\/5f1a2b3c4d5e6f7a8b9c0d1e\/cards\/12\?/, status: 200, body: json('card.json') },
      {
        method: 'GET',
        url: /\/boards\/5f1a2b3c4d5e6f7a8b9c0d1e\/members\?/,
        status: 200,
        body: [{ id: '5e1a2b3c4d5e6f7a8b9c0001', username: 'jdoe', fullName: 'Jane Doe' }],
      },
    ]);
    const deps: PluginDeps = {
      config: {},
      fetch: t.fetch,
      now: () => new Date('2026-11-12T10:00:00Z'),
      publicOrigin: 'https://desk.test',
      log: { warn: () => undefined },
    };
    const rawBody = text('action.commentCard.json');
    const headers = {
      'x-trello-webhook': createHmac('sha1', 'app-secret')
        .update(rawBody + `${API}/cb`)
        .digest('base64'),
    };
    const token = `ATTA${'a'.repeat(64)}`;
    const report = await runContractChecks({
      pkg: trelloProvider,
      deps,
      fixtures: {
        connection: {
          connectionId: 'c1',
          externalId: '5e1a2b3c4d5e6f7a8b9c0001',
          config: {},
          // One sample per declared secret shape, so the redaction pattern is proven against a real-looking value.
          credential: { apiKey: 'k'.repeat(32), token },
        },
        webhook: {
          headers,
          rawBody,
          secret: null,
          expectSide: 'board',
          badHeaders: { 'x-trello-webhook': 'wrong' },
        },
        boardPath: '5f1a2b3c4d5e6f7a8b9c0d1e',
        ticketRef: '12',
        form: { methodId: 'key', fields: { apiKey: 'k'.repeat(32), apiSecret: 's'.repeat(64), token } },
        directory: { scope: '5f1a2b3c4d5e6f7a8b9c0d1e' },
      },
    });

    expect(report.failures).toEqual([]);
    expect(report.checks.length).toBeGreaterThan(10);
  });

  it('the manifest carries the connect help, link, origin and refusal text as data', () => {
    const method = trelloManifest.connect[0];
    if (method?.kind !== 'form') throw new Error('the Trello method is a form');
    expect(method.fields.map((f) => f.key)).toEqual(['apiKey', 'apiSecret', 'token']);
    expect(method.fields.map((f) => f.type)).toEqual(['text', 'secret', 'secret']);
    const [apiKey, apiSecret, token] = method.fields;
    expect(apiKey?.help).toBe('In your Trello app, open Trello Auth and copy the API key.');
    expect(apiKey?.link).toEqual({ label: "Open Trello's app page", url: 'https://trello.com/apps/admin' });
    expect(apiKey?.messages?.invalid).toBe('Trello refused this API key.');
    expect(apiSecret?.help).toBe("The Secret on the same page. Agent Desk uses it to check Trello's deliveries.");
    expect(token?.help).toBe('Not the Secret. Create it for the API key above, select Allow, and paste it here.');
    expect(token?.link?.label).toBe('Create token on Trello');
    const url = new URL((token?.link?.url ?? '').replace('{apiKey}', 'KEY'));
    expect(`${url.origin}${url.pathname}`).toBe('https://trello.com/1/authorize');
    expect(token?.link?.url).toContain('key={apiKey}');
    expect(url.searchParams.get('scope')).toBe('read,write');
    expect(url.searchParams.get('expiration')).toBe('never');
    expect(url.searchParams.get('response_type')).toBe('token');
    expect(token?.messages?.invalid).toBe(
      'Trello refused this token. Create it with Create token on Trello; the Secret is not the token.',
    );
    expect(method.origin).toEqual({
      label: 'Allowed origin',
      help: "Trello asks for it when you create the app. Add it to the app's allowed origins.",
    });
    expect(method.messages?.refused).toEqual({
      title: 'Trello refused the key or token',
      body: 'Check both values. The Secret is not the token.',
    });
  });

  it('the manifest declares a managed webhook for card comments and no manual API steps', () => {
    expect(trelloManifest.webhookSetup?.managed?.listensFor).toBe('card comments');
    expect(trelloManifest.webhookSetup?.steps).toBeUndefined();
    expect(trelloManifest.webhookTip).toBe(
      'Webhooks need a public address Trello can reach. Create one with Configure webhook on Connections.',
    );
  });

  it('a credential with no apiKey reads as needs reconnect, and polling still works with a key and token', async () => {
    const t = recordedTransport([
      { method: 'GET', url: /\/members\/me\?/, status: 200, body: json('members.me.json') },
    ]);
    const deps: PluginDeps = {
      config: {},
      fetch: t.fetch,
      now: () => new Date('2026-11-12T10:00:00Z'),
      publicOrigin: 'https://desk.test',
      log: { warn: () => undefined },
    };
    const { connect } = trelloProvider.create(deps);
    const base = { connectionId: 'c1', externalId: '5e1a2b3c4d5e6f7a8b9c0001', config: {} };
    const token = `ATTA${'a'.repeat(64)}`;
    await expect(connect.checkConnection({ ...base, credential: { token } })).resolves.toBe('reauth');
    await expect(connect.checkConnection({ ...base, credential: { apiKey: 'k'.repeat(32), token } })).resolves.toBe(
      'ok',
    );
  });
});

describe('Trello setup guide', () => {
  const method = trelloManifest.connect[0];
  const guide = method?.guide ?? '';

  it('the guide is safe to show and lists dated official docs', () => {
    expect(guideProblems(method?.guide ?? 'missing')).toEqual([]);
    const docs = guide.split('## Official docs')[1]?.trim().split('\n') ?? [];
    expect(docs.length).toBeGreaterThan(0);
    for (const line of docs) expect(line).toMatch(/^- \[[^\]]+\]\(https:\/\/[^)]+\), checked \d{4}-\d{2}-\d{2}$/);
  });

  it('the guide has its own steps for every value the manifest asks for', () => {
    const fields = method?.kind === 'form' ? method.fields : [];
    expect(fields).toHaveLength(3);
    for (const field of fields) expect(guide).toContain(`- **${field.label}**`);
  });

  it('manifest is 2.21.0', () => {
    expect(trelloManifest.contractVersion).toBe('2.21.0');
  });

  it('the guide says what Trello is, where each value comes from and how to fix errors', () => {
    expect(guide).toMatch(/board only/i);
    for (const t of [
      "doesn't use Power-up capabilities",
      'trello.com/apps/admin',
      'API key',
      'Allowed origins',
      '`<PUBLIC_ORIGIN>`',
      'Create token on Trello',
      'Create webhook',
    ])
      expect(guide).toContain(t);
    for (const t of [/secret[^\n]*token/i, /closed|not shared/i, /not reachable|cannot reach/i])
      expect(guide).toMatch(t);
  });
});
