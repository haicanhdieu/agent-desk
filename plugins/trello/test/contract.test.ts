import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, runContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { trelloProvider } from '../src/index';

const API = 'https://api.trello.com/1';
const text = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const json = (name: string): unknown => JSON.parse(text(name));

describe('Trello provider contract', () => {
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
    // Trello keeps the hooks: a POST adds one, a GET lists them, so "registering twice" can be counted.
    const hooks: unknown[] = [];
    const fetchWithHooks: typeof fetch = (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && /\/tokens\/[^/]+\/webhooks/.test(url)) {
        return Promise.resolve(new Response(JSON.stringify(hooks), { status: 200 }));
      }
      if (method === 'POST' && url === `${API}/webhooks`) {
        hooks.push(JSON.parse(String(init?.body)));
        return Promise.resolve(new Response('{"id":"w1"}', { status: 200 }));
      }
      return t.fetch(input, init);
    };
    const deps: PluginDeps = {
      config: { TRELLO_API_KEY: 'k'.repeat(32), TRELLO_API_SECRET: 'app-secret' },
      fetch: fetchWithHooks,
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
        webhookTarget: {
          path: '5f1a2b3c4d5e6f7a8b9c0d1e',
          url: 'https://desk.test/webhooks/trello/o1/c1',
          secret: 'unused',
          countHooks: () => Promise.resolve(hooks.length),
        },
        boardPath: '5f1a2b3c4d5e6f7a8b9c0d1e',
        ticketRef: '12',
        form: { methodId: 'key', fields: { apiKey: 'k'.repeat(32), token } },
        directory: { scope: '5f1a2b3c4d5e6f7a8b9c0d1e' },
      },
    });

    expect(report.failures).toEqual([]);
    expect(report.checks.map((c) => c.name)).toContain('registering twice creates one hook');
    expect(hooks).toHaveLength(1);
    expect(report.checks.length).toBeGreaterThan(10);
  });
});
