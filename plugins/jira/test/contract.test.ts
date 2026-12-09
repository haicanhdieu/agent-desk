import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, runContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { jiraProvider } from '../src/index';

const SITE = 'https://acme.atlassian.net';
const SECRET = 'hook-secret-contract';
const text = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const json = (name: string): unknown => JSON.parse(text(name));
const sign = (body: string, secret: string): string =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

describe('Jira provider contract', () => {
  it('runContractChecks passes', async () => {
    const t = recordedTransport([
      { method: 'GET', url: `${SITE}/rest/api/3/myself`, status: 200, body: json('myself.json') },
      { method: 'GET', url: /\/rest\/api\/3\/project\/search\?/, status: 200, body: json('projects.json') },
      { method: 'POST', url: `${SITE}/rest/api/3/search/approximate-count`, status: 200, body: { count: 3 } },
      { method: 'POST', url: `${SITE}/rest/api/3/search/jql`, status: 200, body: json('search.comments.json') },
      { method: 'GET', url: /\/rest\/api\/3\/issue\/ABC-12\?/, status: 200, body: json('issue.json') },
      {
        method: 'GET',
        url: `${SITE}/rest/api/3/users/search?maxResults=100`,
        status: 200,
        body: [json('myself.json')],
      },
      { method: 'GET', url: /\/rest\/api\/3\/user\?accountId=/, status: 404 },
    ]);
    // Jira keeps the site hooks: a POST adds one, a GET lists them, so "registering twice" can be counted.
    const hooks: { url: string }[] = [];
    const fetchWithHooks: typeof fetch = (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === `${SITE}/rest/webhooks/1.0/webhook`) {
        if (method === 'GET') return Promise.resolve(new Response(JSON.stringify(hooks), { status: 200 }));
        if (method === 'POST') {
          hooks.push(JSON.parse(String(init?.body)) as { url: string });
          return Promise.resolve(new Response('{}', { status: 201 }));
        }
      }
      return t.fetch(input, init);
    };
    const deps: PluginDeps = {
      config: {},
      fetch: fetchWithHooks,
      now: () => new Date('2026-11-12T10:00:00Z'),
      publicOrigin: 'https://desk.test',
      log: { warn: () => undefined },
    };
    const rawBody = text('comment_created.json');
    const apiToken = `ATATT3${'a'.repeat(30)}`;
    const report = await runContractChecks({
      pkg: jiraProvider,
      deps,
      fixtures: {
        connection: {
          connectionId: 'c1',
          externalId: '5b10a2844c20165700ede21g',
          config: { apiBase: SITE, siteUrl: SITE },
          credential: { email: 'mia@example.com', apiToken },
        },
        webhook: {
          headers: { 'x-hub-signature': sign(rawBody, SECRET) },
          rawBody,
          secret: SECRET,
          expectSide: 'board',
          badHeaders: { 'x-hub-signature': sign(rawBody, 'wrong') },
        },
        webhookTarget: {
          path: 'ABC',
          url: 'https://desk.test/webhooks/jira/o1/c1',
          secret: SECRET,
          countHooks: () => Promise.resolve(hooks.length),
        },
        boardPath: 'ABC',
        ticketRef: 'ABC-12',
        form: { methodId: 'token', fields: { site: 'acme.atlassian.net', email: 'mia@example.com', apiToken } },
        directory: { scope: '' },
      },
    });

    expect(report.failures).toEqual([]);
    expect(report.checks.map((c) => c.name)).toContain('registering twice creates one hook');
    expect(hooks).toHaveLength(1);
    expect(report.checks.length).toBeGreaterThan(10);
  });
});
