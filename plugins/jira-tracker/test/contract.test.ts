import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ProviderManifestSchema, type PluginDeps } from '@agentdesk/plugin-sdk';
import { guideProblems, recordedTransport, runContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { jiraProvider } from '../src/index';
import { jiraManifest } from '../src/manifest';

const SITE = 'https://acme.atlassian.net';
const SECRET = 'hook-secret-contract';
const text = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const json = (name: string): unknown => JSON.parse(text(name));
const sign = (body: string, secret: string): string =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

describe('Jira provider contract', () => {
  it('has a logo that is path data only', () => {
    const logo = jiraManifest.logo;
    expect(logo).not.toBeNull();
    expect(logo?.viewBox).toBe('0 0 24 24');
    expect(logo?.paths).toHaveLength(1);
    // The same plain path-command check the web app applies before drawing (apps/web/src/ds/providerLogos.ts).
    expect(logo?.paths.every((d) => /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s-]+$/.test(d))).toBe(true);
    expect(ProviderManifestSchema.safeParse(jiraManifest).success).toBe(true);
  });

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
    const deps: PluginDeps = {
      config: {},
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
        directory: { scope: '' },
      },
    });

    expect(report.failures).toEqual([]);
    expect(report.checks.length).toBeGreaterThan(10);
  });
});

describe('Jira manifest guidance', () => {
  const manifest = jiraProvider.manifest;
  const method = manifest.connect[0];
  if (method?.kind !== 'form') throw new Error('jira has no form connect method');
  const field = (key: string) => {
    const f = method.fields.find((x) => x.key === key);
    if (!f) throw new Error(`no field ${key}`);
    return f;
  };

  it('manifest is 2.21.0', () => {
    expect(manifest.contractVersion).toBe('2.21.0');
  });

  it('each field has help and the API token link', () => {
    for (const key of ['site', 'email', 'apiToken']) expect(field(key).help).toBeTruthy();
    expect(field('apiToken').link).toEqual({
      label: 'Create an API token',
      url: 'https://id.atlassian.com/manage-profile/security/api-tokens',
    });
    expect(field('site').messages?.invalid).toBeTruthy();
    expect(field('apiToken').messages?.invalid).toBeTruthy();
  });

  it('the API token help names the three scopes', () => {
    expect(field('apiToken').help).toContain('read:jira-work');
    expect(field('apiToken').help).toContain('read:jira-user');
    expect(field('apiToken').help).toContain('write:jira-work');
  });

  it('messages.refused is data', () => {
    expect(method.messages?.refused?.title).toBeTruthy();
    expect(method.messages?.refused?.body).toBeTruthy();
  });

  it('webhookSetup carries URL values, the JQL hint and a secret', () => {
    const setup = manifest.webhookSetup;
    expect(setup?.values).toEqual([
      { label: 'Events', value: 'Comment created' },
      { label: 'JQL filter (optional)', value: 'project = <KEY>' },
    ]);
    expect(setup?.steps).toHaveLength(4);
    expect(setup?.usesSecret).toBe(true);
    expect(manifest.webhookTip).toBe(
      'Creating a webhook in Jira needs the Administer Jira permission. Agent Desk cannot create it for you: you set it up by hand with Configure webhook.',
    );
    expect(manifest.docsUrl).toBe('https://github.com/haicanhdieu/agent-desk/blob/main/docs/runbooks/connect-jira.md');
  });
});

describe('Jira setup guide', () => {
  const method = jiraManifest.connect[0];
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
    expect(guide).toContain('- **Secret**');
  });

  it('the guide says what Jira is, where each value comes from and how to fix errors', () => {
    expect(guide).toMatch(/board only/i);
    expect(guide).toContain('Atlassian Cloud only');
    for (const t of [/does not say which/i, /CAPTCHA/, /path/i]) expect(guide).toMatch(t);
    for (const t of [
      'id.atlassian.com',
      'address bar',
      '.atlassian.net',
      '`read:jira-work`',
      '`read:jira-user`',
      '`write:jira-work`',
      'Administer Jira',
      'Comment created',
      'Configure webhook',
      'Generate',
    ])
      expect(guide).toContain(t);
  });
});
