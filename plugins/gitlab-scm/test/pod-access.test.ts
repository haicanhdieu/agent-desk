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
  return code?.podAccess?.(ctx, { run: r, workspaceToken: TOKEN });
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

  it('attaches private-token on API v4 routes under the encoded run project only', async () => {
    const a = await access();
    const api = (a?.routes ?? []).filter((r) => r.attach.kind === 'header');
    expect(api.length).toBeGreaterThan(0);
    for (const r of api) {
      expect(r.hosts).toEqual(['gitlab.com']);
      expect(r.attach).toEqual({ kind: 'header', name: 'private-token' });
      for (const p of r.paths) expect(p.startsWith('/api/v4/projects/{repoPathEncoded}')).toBe(true);
    }
    const paths = api.flatMap((r) => r.paths);
    expect(paths).toEqual(
      expect.arrayContaining([
        '/api/v4/projects/{repoPathEncoded}',
        '/api/v4/projects/{repoPathEncoded}/merge_requests',
        '/api/v4/projects/{repoPathEncoded}/merge_requests/**',
      ]),
    );
  });

  it('refuses PUT on a merge request and on its /merge path: merge request routes allow GET and POST only (D13)', async () => {
    const a = await access();
    const mr = (a?.routes ?? []).filter((r) =>
      r.paths.some((p) => p.startsWith('/api/v4/projects/{repoPathEncoded}/merge_requests')),
    );
    expect(mr.length).toBeGreaterThan(0);
    for (const r of mr) expect([...r.methods].sort()).toEqual(['GET', 'POST']);
    const all = (a?.routes ?? []).flatMap((r) => r.methods);
    expect(all).not.toContain('PUT');
  });

  it('has no GraphQL route: glab mr create is refused with the broker on (known gap, ADR 0107)', async () => {
    const a = await access();
    const paths = (a?.routes ?? []).flatMap((r) => r.paths);
    expect(paths.filter((p) => p.includes('graphql'))).toEqual([]);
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
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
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
