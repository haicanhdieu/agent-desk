import { swapOnly } from '@agentdesk/plugin-sdk/testkit';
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
  return code?.podAccess?.(ctx, { run: r, workspaceToken }).then(swapOnly);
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
      for (const p of r.paths) expect(p === '/graphql' || p.startsWith('/repos/{repoPath}')).toBe(true);
    }
    const paths = api.flatMap((r) => r.paths);
    expect(paths).toEqual(expect.arrayContaining(['/repos/{repoPath}', '/repos/{repoPath}/**']));
  });

  it('opens exactly the run repository subtree and GraphQL, for both schemes gh uses', async () => {
    const a = await access();
    const api = (a?.routes ?? []).filter((r) => r.hosts.includes('api.github.com'));
    for (const prefix of ['Bearer ', 'token ']) {
      const own = api.filter((r) => r.attach.kind === 'header' && r.attach.prefix === prefix);
      expect(own.map((r) => [r.methods, r.paths])).toEqual([
        [['GET'], ['/repos/{repoPath}']],
        [['GET', 'POST', 'PATCH', 'PUT', 'DELETE'], ['/repos/{repoPath}/**']],
        [['POST'], ['/graphql']],
      ]);
    }
    expect(api).toHaveLength(6);
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
  });

  it('opens nothing about the user, search or organisations', async () => {
    const a = await access();
    const paths = (a?.routes ?? []).flatMap((r) => r.paths);
    expect(paths.filter((p) => /^\/(user|search|orgs)\b/.test(p))).toEqual([]);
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

describe('github change request reply rules (#714)', () => {
  it('declares where GraphQL and REST put the link of a created pull request', async () => {
    expect((await access())?.changeRequestReplies).toEqual([
      {
        host: 'api.github.com',
        path: '/graphql',
        at: ['data', 'createPullRequest', 'pullRequest', 'url'],
        mutation: 'createPullRequest',
      },
      {
        host: 'api.github.com',
        path: '/graphql',
        at: ['data', 'revertPullRequest', 'revertPullRequest', 'url'],
        mutation: 'revertPullRequest',
      },
      { host: 'api.github.com', path: '/repos/{repoPath}/pulls', at: ['html_url'] },
    ]);
  });
});

describe('github comment reply rules (#703)', () => {
  it('comment reply: declares where GraphQL and REST put the id of a created comment', async () => {
    expect((await access())?.commentReplies).toEqual([
      {
        host: 'api.github.com',
        path: '/graphql',
        at: ['data', 'addComment', 'commentEdge', 'node', 'url'],
        id: '#issuecomment-(\\d+)$',
        mutation: 'addComment',
      },
      { host: 'api.github.com', path: '/repos/{repoPath}/issues/*/comments', at: ['id'], id: '^(\\d+)$' },
    ]);
  });
});
