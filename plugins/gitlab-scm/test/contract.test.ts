import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ProviderManifestSchema, type PluginDeps } from '@agentdesk/plugin-sdk';
import { guideProblems, recordedTransport, runContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { gitlabManifest, gitlabProvider } from '../src/index';

const API = 'https://gitlab.com/api/v4';
const SECRET = 'whsec_c2lnbmluZy1rZXktZm9yLXRlc3Rz';
const text = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const json = (name: string): unknown => JSON.parse(text(name));

describe('GitLab provider contract', () => {
  it('has a logo that is path data only', () => {
    const logo = gitlabManifest.logo;
    expect(logo).not.toBeNull();
    expect(logo?.viewBox).toBe('0 0 24 24');
    expect(logo?.paths).toHaveLength(1);
    // The same plain path-command check the web app applies before drawing (apps/web/src/ds/providerLogos.ts).
    expect(logo?.paths.every((d) => /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s-]+$/.test(d))).toBe(true);
    expect(ProviderManifestSchema.safeParse(gitlabManifest).success).toBe(true);
  });

  it('runContractChecks passes', async () => {
    const t = recordedTransport([
      { method: 'GET', url: `${API}/user`, status: 200, body: json('user.json') },
      { method: 'GET', url: `${API}/personal_access_tokens/self`, status: 200, body: json('token.self.json') },
      {
        method: 'GET',
        url: /^https:\/\/gitlab\.com\/api\/v4\/projects\?/,
        status: 200,
        body: [
          {
            id: 3,
            path_with_namespace: 'acme/widgets',
            visibility: 'private',
            default_branch: 'main',
            last_activity_at: '2026-11-10T09:30:00.000Z',
            open_issues_count: 2,
            namespace: { full_path: 'acme' },
          },
        ],
      },
      {
        method: 'GET',
        url: /\/projects\/acme%2Fwidgets\/merge_requests\?/,
        status: 200,
        body: [
          { iid: 5, updated_at: '2026-11-12T09:00:00Z', web_url: 'https://gitlab.com/acme/widgets/-/merge_requests/5' },
        ],
      },
      { method: 'GET', url: /\/merge_requests\/5\/notes\?/, status: 200, body: [] },
      { method: 'GET', url: /\/projects\/acme%2Fwidgets\/issues\?/, status: 200, body: [json('issue.json')] },
      { method: 'GET', url: /\/issues\/5\/notes\?/, status: 200, body: json('issue.notes.json') },
      { method: 'GET', url: /\/members\/all\?/, status: 200, body: json('project.members.json') },
      { method: 'GET', url: /\/groups\?/, status: 200, body: [{ id: 10 }] },
      { method: 'GET', url: /\/users\?/, status: 200, body: [] },
      {
        method: 'GET',
        url: `${API}/projects/acme%2Fwidgets/issues/5?with_labels_details=true`,
        status: 200,
        body: json('issue.json'),
      },
    ]);
    const deps: PluginDeps = {
      config: {},
      fetch: t.fetch,
      now: () => new Date('2026-11-12T10:00:00Z'),
      publicOrigin: 'https://desk.test',
      log: { warn: () => undefined },
    };
    const rawBody = text('note.issue.json');
    const timestamp = String(Date.parse('2026-11-12T10:00:00Z') / 1000);
    const key = Buffer.from(SECRET.slice('whsec_'.length), 'base64');
    const signature = `v1,${createHmac('sha256', key).update(`msg_contract_1.${timestamp}.${rawBody}`).digest('base64')}`;
    const headers = {
      'webhook-id': 'msg_contract_1',
      'webhook-timestamp': timestamp,
      'webhook-signature': signature,
      'x-gitlab-event': 'Note Hook',
    };
    const report = await runContractChecks({
      pkg: gitlabProvider,
      deps,
      fixtures: {
        connection: {
          connectionId: 'c1',
          externalId: '1',
          config: {},
          // One sample per declared secret shape, so the redaction patterns are proven against real-looking values.
          credential: {
            token: `glpat-${'a'.repeat(20)}`,
            refreshToken: `gloas-${'b'.repeat(40)}`,
            runnerToken: `glrt-${'c'.repeat(20)}`,
          },
        },
        webhook: {
          headers,
          rawBody,
          secret: SECRET,
          expectSide: 'board',
          badHeaders: { ...headers, 'webhook-signature': 'v1,wrong' },
        },
        boardPath: 'acme/widgets',
        repoPath: 'acme/widgets',
        branch: 'agent-desk/run-5',
        ticketRef: '#5',
        directory: { scope: 'acme/widgets' },
        form: { methodId: 'pat', fields: { token: `glpat-${'a'.repeat(20)}` } },
      },
    });

    expect(report.failures).toEqual([]);
    expect(report.checks.length).toBeGreaterThan(10);
    expect(report.checks.map((c) => c.name)).toEqual(
      expect.arrayContaining(['directory.listUsers within limit', 'directory.lookupUser unknown ref is null']),
    );
  });

  it('manifest carries a short webhookTip and an https docsUrl', () => {
    expect(gitlabManifest.webhookTip?.length).toBeLessThanOrEqual(200);
    expect(gitlabManifest.webhookTip).toBe(
      'Webhooks need the Maintainer or Owner role on the GitLab project, and GitLab must be able to reach this Agent Desk address.',
    );
    expect(gitlabManifest.docsUrl?.startsWith('https://')).toBe(true);
    expect(gitlabManifest.docsUrl).toMatch(/docs\/runbooks\/connect-gitlab\.md$/);
  });

  const methodOf = (id: string) => gitlabManifest.connect.find((m) => m.id === id);
  const guideOf = (id: string): string => methodOf(id)?.guide ?? '';
  const fieldsOf = (id: string) => {
    const method = methodOf(id);
    return method?.kind === 'form' ? method.fields : [];
  };

  it('every method has a safe guide, and no two are the same', () => {
    const guides = gitlabManifest.connect.map((m) => m.guide);
    for (const guide of guides) expect(guideProblems(guide ?? 'missing')).toEqual([]);
    expect(new Set(guides).size).toBe(guides.length);
  });

  it('each guide has its own steps for every value the manifest asks for', () => {
    const webhookValue = gitlabManifest.webhookSetup?.issuedSecret?.label;
    for (const { id } of gitlabManifest.connect) {
      for (const field of fieldsOf(id)) expect(guideOf(id)).toContain(`- **${field.label}**`);
      expect(guideOf(id)).toContain(`- **${webhookValue}**`);
    }
  });

  it('both guides cover webhooks, scopes, self-hosted addresses and errors', () => {
    for (const guide of [guideOf('bot'), guideOf('pat')]) {
      for (const t of [
        '19.1',
        '`whsec_',
        'Comments',
        'Confidential comments',
        'SSL verification',
        'polling',
        '`api`',
        '`write_repository`',
        '`https://`',
        'connect-gitlab.md',
      ])
        expect(guide).toContain(t);
      expect(guide).toMatch(/internal note[^\n]*visible to everyone/i);
      expect(guide).toMatch(/publicly reachable/i);
      for (const t of [/scope/i, /expired/i, /wrong (token )?type/i]) expect(guide).toMatch(t);
    }
  });

  it('the bot guide names each token type, its plan and role, and has no personal token steps', () => {
    const bot = guideOf('bot');
    expect(bot).toMatch(/service account/i);
    for (const t of [
      /project access token/i,
      /group access token/i,
      /Premium|Ultimate|Free/,
      /Developer/,
      /Maintainer/,
      /runs (refuse|cannot use)/i,
    ])
      expect(bot).toMatch(t);
    expect(bot).not.toContain('Edit profile');
  });

  it('the personal token guide states the plan and has no bot token steps', () => {
    const pat = guideOf('pat');
    expect(pat).toMatch(/Free|Premium|Ultimate/);
    expect(pat).toMatch(/personal[_ ]access[_ ]tokens/i);
    expect(pat).not.toMatch(/project access token|Developer role/i);
  });

  it('the bot token help says a group access token cannot be used by runs', () => {
    expect(fieldsOf('bot')[0]?.help).toContain('A group access token connects, but runs cannot use it.');
  });
});
