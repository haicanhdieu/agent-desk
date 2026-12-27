import { swapOnly } from '@agentdesk/plugin-sdk/testkit';
import { PodAccessSchema, type ConnectionContext, type PodAccessRun } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { gitlabManifest, gitlabProvider } from '../src/index';

const ctx: ConnectionContext = { connectionId: 'c1', externalId: '1', config: {}, credential: {} };
const TOKEN = 'glpat-0123456789abcdefghij';
const run: PodAccessRun = { repoPath: 'acme/tools/cli', ticketRef: '7', boardPath: null };

function access(r: PodAccessRun = run, config: Record<string, unknown> = {}) {
  const code = gitlabProvider.create({
    config,
    fetch: async () => new Response('{}'),
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn() {} },
  }).code;
  return code?.podAccess?.(ctx, { run: r, workspaceToken: TOKEN }).then(swapOnly);
}

describe('gitlab podAccess (#602)', () => {
  it('parses with PodAccessSchema and carries the workspace token as the one credential', async () => {
    const a = await access();
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
    expect(a?.credentials).toEqual([{ id: 'workspace', value: TOKEN }]);
  });

  it('attaches Basic oauth2 on the GitLab host smart HTTP for the run repo only', async () => {
    const a = await access();
    const git = (a?.routes ?? []).filter((r) => r.attach.kind === 'basic');
    expect(git.every((r) => r.hosts.length === 1 && r.hosts[0] === 'gitlab.com')).toBe(true);
    expect(git.every((r) => r.attach.kind === 'basic' && r.attach.username === 'oauth2')).toBe(true);
    expect(git.flatMap((r) => r.paths).sort()).toEqual([
      '/{repoPath}.git/git-receive-pack',
      '/{repoPath}.git/git-upload-pack',
      '/{repoPath}.git/info/refs',
    ]);
    const methodsOf = (p: string) => git.find((r) => r.paths.includes(p))?.methods;
    expect(methodsOf('/{repoPath}.git/info/refs')).toEqual(['GET']);
    expect(methodsOf('/{repoPath}.git/git-upload-pack')).toEqual(['POST']);
    expect(methodsOf('/{repoPath}.git/git-receive-pack')).toEqual(['POST']);
  });

  it('opens exactly the listed API v4 and GraphQL routes, with private-token', async () => {
    const a = await access();
    const api = (a?.routes ?? []).filter((r) => r.attach.kind === 'header');
    for (const r of api) {
      expect(r.hosts).toEqual(['gitlab.com']);
      expect(r.attach).toEqual({ kind: 'header', name: 'private-token' });
    }
    const project = '/api/v4/projects/{repoPathEncoded}';
    expect(api.map((r) => [r.methods, r.paths])).toEqual([
      [['GET'], ['/api/v4/user', project]],
      [
        ['GET', 'POST', 'PUT'],
        [`${project}/merge_requests`, `${project}/merge_requests/**`, `${project}/issues`, `${project}/issues/**`],
      ],
      [
        ['GET'],
        [
          `${project}/repository/**`,
          `${project}/labels`,
          `${project}/milestones`,
          `${project}/pipelines`,
          `${project}/pipelines/**`,
          `${project}/jobs`,
          `${project}/jobs/**`,
        ],
      ],
      [['POST'], ['/api/graphql']],
    ]);
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
  });

  it('has no route for any other repo, host or credential, and none without a repo', async () => {
    const a = await access();
    for (const r of a?.routes ?? []) {
      expect(r.credentialId).toBe('workspace');
      expect(r.hosts).toEqual(['gitlab.com']);
      for (const p of r.paths) expect(p).not.toContain('acme');
    }
    expect(await access({ ...run, repoPath: null })).toBeNull();
  });

  it('uses the configured host and keeps its path prefix', async () => {
    const a = await access(run, { GITLAB_BASE_URL: 'https://git.example.com:8443/gl' });
    expect(a?.routes.every((r) => r.hosts[0] === 'git.example.com:8443')).toBe(true);
    const paths = (a?.routes ?? []).flatMap((r) => r.paths);
    expect(paths).toContain('/gl/{repoPath}.git/info/refs');
    expect(paths).toContain('/gl/api/v4/projects/{repoPathEncoded}');
    expect(paths).toContain('/gl/api/graphql');
    expect(paths.every((p) => p.startsWith('/gl/'))).toBe(true);
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
  });

  it('keeps glab from calling home, and names a self-hosted instance for it', async () => {
    const quiet = [
      { name: 'GLAB_CHECK_UPDATE', value: 'false' },
      { name: 'GLAB_SEND_TELEMETRY', value: 'false' },
    ];
    expect((await access())?.vars).toEqual(quiet);
    const own = await access(run, { GITLAB_BASE_URL: 'https://git.example.com:8443/gl' });
    expect(own?.vars).toEqual([
      ...quiet,
      { name: 'GITLAB_HOST', value: 'https://git.example.com:8443' },
      { name: 'GITLAB_SUBFOLDER', value: 'gl' },
    ]);
    const root = await access(run, { GITLAB_BASE_URL: 'https://git.example.com' });
    expect(root?.vars).toEqual([...quiet, { name: 'GITLAB_HOST', value: 'https://git.example.com' }]);
  });

  it('maps GITLAB_TOKEN to the workspace credential', async () => {
    const a = await access();
    expect(a?.env).toEqual([{ name: 'GITLAB_TOKEN', credentialId: 'workspace' }]);
  });

  it('flags only the personal token method as a person credential', () => {
    const flag = (id: string) => gitlabManifest.connect.find((m) => m.id === id)?.personCredential;
    expect(flag('pat')).toBe(true);
    expect(flag('bot')).not.toBe(true);
  });
});

describe('gitlab comment reply rules (#703)', () => {
  const rules = (host: string, prefix: string) =>
    ['merge_requests', 'issues'].flatMap((kind) => {
      const base = `${prefix}/api/v4/projects/{repoPathEncoded}/${kind}/*`;
      return [
        { host, path: `${base}/notes`, at: ['id'], id: '^(\\d+)$' },
        { host, path: `${base}/discussions`, at: ['notes', 0, 'id'], id: '^(\\d+)$' },
        { host, path: `${base}/discussions/*/notes`, at: ['id'], id: '^(\\d+)$' },
      ];
    });

  it('comment reply: declares where a note, a discussion and a reply put the id', async () => {
    const a = await access();
    expect(a?.commentReplies).toEqual(rules('gitlab.com', ''));
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
  });

  it('comment reply: keeps the path prefix and port of a self-hosted instance', async () => {
    const a = await access(run, { GITLAB_BASE_URL: 'https://git.example.com:8443/gitlab' });
    expect(a?.commentReplies).toEqual(rules('git.example.com:8443', '/gitlab'));
    expect(a?.changeRequestReplies).toEqual([
      {
        host: 'git.example.com:8443',
        path: '/gitlab/api/v4/projects/{repoPathEncoded}/merge_requests',
        at: ['web_url'],
      },
      {
        host: 'git.example.com:8443',
        path: '/gitlab/api/graphql',
        at: ['data', 'mergeRequestCreate', 'mergeRequest', 'webUrl'],
        mutation: 'mergeRequestCreate',
      },
    ]);
  });
});
