import type { PodAccess, PodAccessRun } from '@agentdesk/plugin-sdk';

const GIT_HOST = 'github.com';
const API_HOST = 'api.github.com';

/**
 * What a run pod may reach on GitHub with the workspace token: git smart HTTP and the REST API of its own
 * repository, and GraphQL. The broker attaches the token; the pod only holds a placeholder in `GH_TOKEN`. No
 * repository in the run means no access.
 */
export function githubPodAccess(run: PodAccessRun, workspaceToken: string): PodAccess | null {
  if (run.repoPath === null) return null;
  const credentialId = 'workspace';
  const git = { kind: 'basic' as const, username: 'x-access-token' };
  // gh and curl send "Bearer", older tools send "token": both schemes swap (a route whose prefix does not match the
  // request changes nothing).
  const apiBearer = { kind: 'header' as const, name: 'authorization', prefix: 'Bearer ' };
  const apiToken = { kind: 'header' as const, name: 'authorization', prefix: 'token ' };
  const gitHosts = [GIT_HOST];
  const apiHosts = [API_HOST];
  return {
    credentials: [{ id: credentialId, value: workspaceToken }],
    routes: [
      { credentialId, hosts: gitHosts, methods: ['GET'], paths: ['/{repoPath}.git/info/refs'], attach: git },
      {
        credentialId,
        hosts: gitHosts,
        methods: ['POST'],
        paths: ['/{repoPath}.git/git-upload-pack', '/{repoPath}.git/git-receive-pack'],
        attach: git,
      },
      ...[apiBearer, apiToken].flatMap((attach) => [
        { credentialId, hosts: apiHosts, methods: ['GET' as const], paths: ['/repos/{repoPath}'], attach },
        // The whole subtree of the run's own repository: a list of sub-paths breaks silently when `gh` uses a new one.
        // A personal token is not limited to the repository, so these paths are its limit here; an admin's one can
        // change deploy keys, webhooks or branch protection, and that outlasts the run.
        {
          credentialId,
          hosts: apiHosts,
          methods: ['GET' as const, 'POST' as const, 'PATCH' as const, 'PUT' as const, 'DELETE' as const],
          paths: ['/repos/{repoPath}/**'],
          attach,
        },
        // The repository is named in the body, which the broker does not read: GraphQL reaches whatever the token
        // does (owner's choice, 2026-12-23; #638).
        { credentialId, hosts: apiHosts, methods: ['POST' as const], paths: ['/graphql'], attach },
      ]),
    ],
    env: [{ name: 'GH_TOKEN', credentialId }],
    commentReplies: [
      {
        host: API_HOST,
        path: '/graphql',
        at: ['data', 'addComment', 'commentEdge', 'node', 'url'],
        id: '#issuecomment-(\\d+)$',
        mutation: 'addComment',
      },
      { host: API_HOST, path: '/repos/{repoPath}/issues/*/comments', at: ['id'], id: '^(\\d+)$' },
    ],
    changeRequestReplies: [
      {
        host: API_HOST,
        path: '/graphql',
        at: ['data', 'createPullRequest', 'pullRequest', 'url'],
        mutation: 'createPullRequest',
      },
      {
        host: API_HOST,
        path: '/graphql',
        at: ['data', 'revertPullRequest', 'revertPullRequest', 'url'],
        mutation: 'revertPullRequest',
      },
      { host: API_HOST, path: '/repos/{repoPath}/pulls', at: ['html_url'] },
    ],
  };
}
