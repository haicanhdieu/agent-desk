import { readFileSync } from 'node:fs';
import type { PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, runContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { gitlabProvider } from '../src/index';

const API = 'https://gitlab.com/api/v4';
const SECRET = 'hook-secret-contract';
const text = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const json = (name: string): unknown => JSON.parse(text(name));

describe('GitLab provider contract', () => {
  it('runContractChecks passes', async () => {
    const t = recordedTransport([
      { method: 'GET', url: `${API}/user`, status: 200, body: json('user.json') },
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
      {
        method: 'GET',
        url: `${API}/projects/acme%2Fwidgets/issues/5?with_labels_details=true`,
        status: 200,
        body: json('issue.json'),
      },
    ]);
    const deps: PluginDeps = {
      config: { GITLAB_CLIENT_ID: 'cid', GITLAB_CLIENT_SECRET: 'csecret' },
      fetch: t.fetch,
      now: () => new Date('2026-11-12T10:00:00Z'),
      publicOrigin: 'https://desk.test',
      log: { warn: () => undefined },
    };
    const rawBody = text('note.issue.json');
    const headers = { 'x-gitlab-token': SECRET, 'x-gitlab-event': 'Note Hook', 'x-gitlab-event-uuid': 'u-1' };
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
          badHeaders: { ...headers, 'x-gitlab-token': 'wrong' },
        },
        boardPath: 'acme/widgets',
        repoPath: 'acme/widgets',
        branch: 'agent-desk/run-5',
        ticketRef: '#5',
        form: { methodId: 'token', fields: { token: `glpat-${'a'.repeat(20)}` } },
      },
    });

    expect(report.failures).toEqual([]);
    expect(report.checks.length).toBeGreaterThan(10);
  });
});
