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
    ]);
    const deps: PluginDeps = {
      config: { JIRA_CLIENT_ID: 'cid', JIRA_CLIENT_SECRET: 'csecret' },
      fetch: t.fetch,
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
        boardPath: 'ABC',
        ticketRef: 'ABC-12',
        form: { methodId: 'token', fields: { site: 'acme.atlassian.net', email: 'mia@example.com', apiToken } },
      },
    });

    expect(report.failures).toEqual([]);
    expect(report.checks.length).toBeGreaterThan(10);
  });
});
