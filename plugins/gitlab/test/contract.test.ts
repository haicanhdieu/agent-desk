import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, runContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { gitlabManifest, gitlabProvider } from '../src/index';

const API = 'https://gitlab.com/api/v4';
const SECRET = 'whsec_c2lnbmluZy1rZXktZm9yLXRlc3Rz';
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
      { method: 'GET', url: /\/groups\?/, status: 200, body: [{ id: 10 }] },
      { method: 'GET', url: /\/users\?/, status: 200, body: [] },
      {
        method: 'GET',
        url: `${API}/projects/acme%2Fwidgets/issues/5?with_labels_details=true`,
        status: 200,
        body: json('issue.json'),
      },
    ]);
    // A stateful stand-in for the project's hooks: a POST adds one, a GET lists what was added.
    const posted: { url: string }[] = [];
    const hooksFetch: typeof fetch = (input, init) => {
      const target = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (target === `${API}/projects/acme%2Fwidgets`) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: 3, permissions: { project_access: { access_level: 40 } } }), {
            status: 200,
          }),
        );
      }
      if (target === `${API}/projects/acme%2Fwidgets/hooks`) {
        if (method === 'POST') {
          posted.push(z.object({ url: z.string() }).parse(JSON.parse(String(init?.body))));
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
        webhookTarget: {
          path: 'acme/widgets',
          url: 'https://desk.test/webhooks/gitlab/o/c1',
          secret: 's3cret',
          countHooks: () => Promise.resolve(posted.length),
        },
        boardPath: 'acme/widgets',
        repoPath: 'acme/widgets',
        branch: 'agent-desk/run-5',
        ticketRef: '#5',
        directory: { scope: 'acme/widgets' },
        form: { methodId: 'token', fields: { token: `glpat-${'a'.repeat(20)}` } },
      },
    });

    expect(report.failures).toEqual([]);
    expect(report.checks.length).toBeGreaterThan(10);
    expect(report.checks.map((c) => c.name)).toContain('registering twice creates one hook');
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
});
