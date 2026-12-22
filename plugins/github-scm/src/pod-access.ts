import type { PodAccess, PodAccessRun } from '@agentdesk/plugin-sdk';

const GIT_HOST = 'github.com';
const API_HOST = 'api.github.com';

/**
 * What a run pod may reach on GitHub with the workspace token: git smart HTTP and the repository and pull request
 * API of its own repository. The broker attaches the token; the pod only holds a placeholder in `GH_TOKEN`. No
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
        {
          credentialId,
          hosts: apiHosts,
          methods: ['GET' as const, 'POST' as const, 'PATCH' as const],
          paths: ['/repos/{repoPath}/pulls', '/repos/{repoPath}/pulls/**'],
          attach,
        },
      ]),
    ],
    env: [{ name: 'GH_TOKEN', credentialId }],
  };
}
