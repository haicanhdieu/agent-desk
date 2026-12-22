import { PodAccessSchema, type ConnectionContext, type PodAccessRun } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { githubManifest, githubProvider } from '../src/index';

const ctx: ConnectionContext = { connectionId: 'c1', externalId: '4242', config: {}, credential: {} };
const WS = 'ghs_0123456789abcdefghijklmnopqrstuv';
const run: PodAccessRun = { repoPath: 'acme/widgets', ticketRef: '7', boardPath: null };

function access(r: PodAccessRun = run, workspaceToken = WS) {
  const code = githubProvider.create({
    config: {},
    fetch: async () => new Response('{}'),
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn() {} },
  }).code;
  return code?.podAccess?.(ctx, { run: r, workspaceToken });
}

describe('github podAccess (#602)', () => {
  it('parses with PodAccessSchema and carries the workspace token as the one credential', async () => {
    const a = await access();
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
    expect(a?.credentials).toEqual([{ id: 'workspace', value: WS }]);
  });

  it('attaches Basic on github.com smart HTTP for the run repo only', async () => {
    const a = await access();
    const git = (a?.routes ?? []).filter((r) => r.hosts.includes('github.com'));
    expect(git.every((r) => r.hosts.length === 1)).toBe(true);
    expect(git.every((r) => r.attach.kind === 'basic' && r.attach.username === 'x-access-token')).toBe(true);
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

  it('attaches an authorization header (Bearer or token) on api.github.com routes under the run repo only', async () => {
    const a = await access();
    const api = (a?.routes ?? []).filter((r) => r.hosts.includes('api.github.com'));
    expect(api.length).toBeGreaterThan(0);
    for (const r of api) {
      expect(r.hosts).toEqual(['api.github.com']);
      expect(r.attach.kind === 'header' && r.attach.name).toBe('authorization');
      expect(['Bearer ', 'token ']).toContain(r.attach.kind === 'header' ? r.attach.prefix : undefined);
      for (const p of r.paths) expect(p.startsWith('/repos/{repoPath}')).toBe(true);
    }
    const paths = api.flatMap((r) => r.paths);
    expect(paths).toEqual(expect.arrayContaining(['/repos/{repoPath}', '/repos/{repoPath}/pulls/**']));
  });

  it('accepts both gh schemes: every api route also exists with the "token " prefix', async () => {
    const a = await access();
    const api = (a?.routes ?? []).filter((r) => r.hosts.includes('api.github.com'));
    const prefixOf = (r: (typeof api)[number]) => (r.attach.kind === 'header' ? r.attach.prefix : undefined);
    const bearer = api.filter((r) => prefixOf(r) === 'Bearer ');
    const token = api.filter((r) => prefixOf(r) === 'token ');
    expect(token.length).toBe(bearer.length);
    expect(token.map((r) => [r.methods, r.paths])).toEqual(bearer.map((r) => [r.methods, r.paths]));
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
  });

  it('has no GraphQL route: gh pr create and gh pr edit are refused with the broker on (known gap, ADR 0107)', async () => {
    const a = await access();
    const api = (a?.routes ?? []).filter((r) => r.hosts.includes('api.github.com'));
    expect(api.flatMap((r) => r.paths).filter((p) => p.includes('graphql'))).toEqual([]);
    expect(
      api.every((r) => !r.methods.includes('POST') || r.paths.every((p) => p.startsWith('/repos/{repoPath}/pulls'))),
    ).toBe(true);
  });

  it('has no issues route on the API host', async () => {
    const a = await access();
    const paths = (a?.routes ?? []).flatMap((r) => r.paths);
    expect(paths.filter((p) => p.includes('/issues'))).toEqual([]);
  });

  it('has no route for any other repo, host or credential', async () => {
    const a = await access();
    for (const r of a?.routes ?? []) {
      expect(r.credentialId).toBe('workspace');
      expect(['github.com', 'api.github.com']).toContain(r.hosts[0]);
      for (const p of r.paths) expect(p).not.toContain('acme');
    }
    expect(await access({ ...run, repoPath: null })).toBeNull();
  });

  it('maps GH_TOKEN to the workspace credential', async () => {
    const a = await access();
    expect(a?.env).toEqual([{ name: 'GH_TOKEN', credentialId: 'workspace' }]);
  });

  it('flags only the personal token method as a person credential', () => {
    const flag = (id: string) => githubManifest.connect.find((m) => m.id === id)?.personCredential;
    expect(flag('token')).toBe(true);
    expect(flag('app')).not.toBe(true);
  });
});
