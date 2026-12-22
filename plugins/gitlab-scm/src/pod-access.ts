import type { PodAccess, PodAccessRun } from '@agentdesk/plugin-sdk';

/**
 * What a run pod may reach on GitLab with the workspace token: git smart HTTP and the project and merge request
 * API v4 of its own project. The broker attaches the token; the pod only holds a placeholder in `GITLAB_TOKEN`. No
 * repository in the run means no access. `baseUrl` is the instance origin with an optional path prefix.
 */
export function gitlabPodAccess(run: PodAccessRun, workspaceToken: string, baseUrl: string): PodAccess | null {
  if (run.repoPath === null) return null;
  const url = new URL(baseUrl);
  const prefix = url.pathname.replace(/\/+$/, '');
  const hosts = [url.host];
  const credentialId = 'workspace';
  const git = { kind: 'basic' as const, username: 'oauth2' };
  const api = { kind: 'header' as const, name: 'private-token' };
  const project = `${prefix}/api/v4/projects/{repoPathEncoded}`;
  return {
    credentials: [{ id: credentialId, value: workspaceToken }],
    routes: [
      { credentialId, hosts, methods: ['GET'], paths: [`${prefix}/{repoPath}.git/info/refs`], attach: git },
      {
        credentialId,
        hosts,
        methods: ['POST'],
        paths: [`${prefix}/{repoPath}.git/git-upload-pack`, `${prefix}/{repoPath}.git/git-receive-pack`],
        attach: git,
      },
      { credentialId, hosts, methods: ['GET'], paths: [project], attach: api },
      {
        credentialId,
        hosts,
        methods: ['GET', 'POST', 'PUT'],
        paths: [`${project}/merge_requests`, `${project}/merge_requests/**`],
        attach: api,
      },
    ],
    env: [{ name: 'GITLAB_TOKEN', credentialId }],
  };
}
