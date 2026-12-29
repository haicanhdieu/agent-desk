import { createHmac, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ProviderManifestSchema, type PluginDeps } from '@agentdesk/plugin-sdk';
import { guideProblems, recordedTransport, runContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { githubManifest, githubProvider } from '../src/index';

const API = 'https://api.github.com';
const SECRET = 'whsec-contract';
/** A throwaway App key, made per run. */
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const text = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const json = (name: string): unknown => JSON.parse(text(name));

describe('GitHub provider contract', () => {
  it('has a logo that is path data only', () => {
    const logo = githubManifest.logo;
    expect(logo).not.toBeNull();
    expect(logo?.viewBox).toBe('0 0 24 24');
    expect(logo?.paths).toHaveLength(1);
    // The same plain path-command check the web app applies before drawing (apps/web/src/ds/providerLogos.ts).
    expect(logo?.paths.every((d) => /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s-]+$/.test(d))).toBe(true);
    expect(ProviderManifestSchema.safeParse(githubManifest).success).toBe(true);
  });

  it('runContractChecks passes', async () => {
    const t = recordedTransport([
      { method: 'GET', url: `${API}/user`, status: 200, body: json('user.json') },
      {
        method: 'GET',
        url: `${API}/user/repos?per_page=100`,
        status: 200,
        body: [
          {
            full_name: 'acme/widgets',
            open_issues_count: 2,
            private: true,
            default_branch: 'main',
            updated_at: '2026-11-10T09:00:00Z',
          },
        ],
      },
      {
        method: 'GET',
        url: /^https:\/\/api\.github\.com\/repos\/acme\/widgets\/pulls\?/,
        status: 200,
        body: [{ number: 5, html_url: 'https://github.com/acme/widgets/pull/5' }],
      },
      {
        method: 'GET',
        url: /^https:\/\/api\.github\.com\/repos\/acme\/widgets\/issues\/comments\?/,
        status: 200,
        body: json('comments.list.json'),
      },
      { method: 'GET', url: `${API}/repos/acme/widgets/issues/5`, status: 200, body: json('issue.json') },
      { method: 'GET', url: `${API}/user/orgs?per_page=5`, status: 200, body: [] },
      { method: 'GET', url: `${API}/app`, status: 200, body: { id: 12345, slug: 'desk' } },
      { method: 'GET', url: `${API}/app/installations?per_page=2`, status: 200, body: [] },
      {
        method: 'GET',
        url: `${API}/app/installations?per_page=100`,
        status: 200,
        body: [{ id: 11, account: { login: 'acme' } }],
      },
      {
        method: 'GET',
        url: `${API}/users/agent-desk-contract-unknown-ref`,
        status: 404,
        body: { message: 'Not Found' },
      },
    ]);
    // A stateful stand-in for the repository's hooks: a POST adds one, a GET lists what was added.
    const posted: { config: { url: string } }[] = [];
    const hooksFetch: typeof fetch = (input, init) => {
      const target = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (target.startsWith(`${API}/repos/acme/widgets/hooks`)) {
        if (method === 'POST') {
          const sent = z.object({ config: z.object({ url: z.string() }) }).parse(JSON.parse(String(init?.body)));
          posted.push(sent);
          return Promise.resolve(new Response(JSON.stringify({ id: posted.length }), { status: 201 }));
        }
        return Promise.resolve(new Response(JSON.stringify(posted), { status: 200 }));
      }
      return t.fetch(input, init);
    };
    const deps: PluginDeps = {
      config: {},
      fetch: hooksFetch,
      now: () => new Date('2026-11-12T10:00:00Z'),
      publicOrigin: 'https://desk.test',
      log: { warn: () => undefined },
    };
    const rawBody = text('issue_comment.created.json');
    const sig = (body: string): string => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
    const headers = {
      'x-github-event': 'issue_comment',
      'x-github-delivery': 'd-1',
      'x-hub-signature-256': sig(rawBody),
    };
    const report = await runContractChecks({
      pkg: githubProvider,
      deps,
      fixtures: {
        connection: {
          connectionId: 'c1',
          externalId: '583231',
          config: {},
          // One sample per declared secret shape, so the redaction patterns are proven against real-looking values.
          credential: { token: `ghp_${'a'.repeat(36)}`, refreshToken: `github_pat_${'B'.repeat(30)}` },
        },
        webhook: {
          headers,
          rawBody,
          secret: SECRET,
          expectSide: 'board',
          badHeaders: { ...headers, 'x-hub-signature-256': `sha256=${'0'.repeat(64)}` },
        },
        webhookTarget: {
          path: 'acme/widgets',
          url: 'https://desk.test/webhooks/github/o/c1',
          secret: 's3cret',
          countHooks: () => Promise.resolve(posted.length),
        },
        boardPath: 'acme/widgets',
        repoPath: 'acme/widgets',
        branch: 'agent/fix-5',
        ticketRef: '#5',
        form: { methodId: 'token', fields: { token: `ghp_${'a'.repeat(36)}` } },
        redirect: {
          methodId: 'app',
          setup: { appId: '12345', slug: 'desk', privateKey: PEM, clientId: 'cid', clientSecret: 'csecret' },
          account: '11',
        },
        directory: { scope: '' },
      },
    });

    expect(report.failures).toEqual([]);
    expect(report.checks.length).toBeGreaterThan(10);
    expect(report.checks.map((c) => c.name)).toContain('registering twice creates one hook');
  });

  it('the manifest declares the App setup fields and the testkit accepts it', () => {
    const app = githubManifest.connect.find((m) => m.id === 'app');
    expect(app?.kind).toBe('redirect');
    expect(app && 'setup' in app ? app.setup?.map((f) => [f.key, f.type, f.optional ?? false]) : null).toEqual([
      ['appId', 'text', false],
      ['slug', 'text', false],
      ['privateKey', 'secret-file', false],
      ['clientId', 'text', true],
      ['clientSecret', 'secret', true],
    ]);
    expect(githubManifest.contractVersion).toBe('2.21.0');
  });

  const guideOf = (id: string): string => githubManifest.connect.find((m) => m.id === id)?.guide ?? '';

  it.each(['app', 'token'])('the %s method has a safe guide with a bullet for every value', (id) => {
    const method = githubManifest.connect.find((m) => m.id === id);
    const inputs = method?.kind === 'redirect' ? method.setup : method?.kind === 'form' ? method.fields : [];
    expect(inputs?.length).toBeGreaterThan(0);
    const guide = guideOf(id);
    expect(guideProblems(guide)).toEqual([]);
    for (const input of inputs ?? []) expect(guide).toContain(`- **${input.label}**`);
  });

  it('only the App method declares the callback field', () => {
    const [app, token] = githubManifest.connect;
    expect(app && 'callback' in app ? app.callback : undefined).toEqual({
      label: 'Callback URL',
      help: 'Add it as a Callback URL in your GitHub App if you fill in Client ID and Client secret.',
    });
    expect(token && 'callback' in token).toBe(false);
  });

  it('the App note names the organization permission and the webhook order', () => {
    expect(githubManifest.connect.find((m) => m.id === 'app')?.note).toBe(
      'The App must be installed on the GitHub account that owns the repositories you want to use. Grant the App these repository permissions: Contents (Read and write), Issues (Read and write), and Pull requests (Read and write), and this organization permission: Members: read. For webhooks, connect first, then use Configure webhook and subscribe to Issue comments.',
    );
  });

  it('the App guide gives the values to set at GitHub and where each value comes from', () => {
    const app = guideOf('app');
    expect(app).toMatch(/organi[sz]ation[^.]*(create[^.]*under|any account)/i); // BR-23
    expect(app).toMatch(/\|\s*Homepage URL\s*\|\s*`<PUBLIC_ORIGIN>`/); // BR-24
    expect(app).toMatch(/Setup URL[^\n]*optional|optional[^\n]*Setup URL/i); // BR-25
    expect(app).toContain('`<PUBLIC_ORIGIN>/api/connections/github/callback`');
    expect(app).toMatch(/finds the installation itself/);
    for (const t of [
      'github.com/settings/apps',
      'Generate a private key',
      'Generate a new client secret',
      'application/json',
      'Issue comments',
      'Configure webhook',
      'Generate',
      'Members',
      'redirect_uri',
      '/auth/callback/',
    ]) {
      expect(app).toContain(t); // BR-59, BR-64
    }
    expect(app).not.toMatch(/fine-grained|classic token|`repo` scope/i); // BR-46
  });

  it('the token guide covers both token kinds and has no App setup', () => {
    const token = guideOf('token');
    for (const t of [
      'github.com/settings/personal-access-tokens/new',
      'Contents',
      'Pull requests',
      'Metadata',
      '`repo`',
      'approv',
      'admin',
    ]) {
      expect(token).toContain(t);
    }
    expect(token).not.toMatch(/App ID|Private key|Client secret|App slug/); // BR-46
  });

  it('manifest carries a short webhookTip and an https docsUrl', () => {
    expect(githubManifest.webhookTip?.length).toBeLessThanOrEqual(200);
    expect(githubManifest.webhookTip).toBe(
      "Webhooks need admin rights on the repository. For the project's App, set its webhook up from Configure webhook on the connection.",
    );
    expect(githubManifest.webhookTip).not.toContain('GITHUB_WEBHOOK_SECRET');
    expect(githubManifest.docsUrl?.startsWith('https://')).toBe(true);
    expect(githubManifest.docsUrl).toMatch(/docs\/runbooks\/connect-github-app-local\.md$/);
  });
});
