import type { PodAccess, PodAccessRun } from '@agentdesk/plugin-sdk';

/**
 * What a run pod may reach on GitLab with the workspace token: git smart HTTP, the API v4 of its own project (merge
 * requests, issues, and read-only repository, label, milestone and pipeline data), and GraphQL. The broker attaches the token; the pod only holds a placeholder in `GITLAB_TOKEN`. No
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
  const v4 = `${prefix}/api/v4`;
  const project = `${v4}/projects/{repoPathEncoded}`;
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
      // `glab` asks who it is before it works on a project.
      { credentialId, hosts, methods: ['GET'], paths: [`${v4}/user`, project], attach: api },
      {
        credentialId,
        hosts,
        methods: ['GET', 'POST', 'PUT'],
        paths: [
          `${project}/merge_requests`,
          `${project}/merge_requests/**`,
          `${project}/issues`,
          `${project}/issues/**`,
        ],
        attach: api,
      },
      // Read only. The project's settings, variables, hooks, tokens, keys and members stay closed.
      {
        credentialId,
        hosts,
        methods: ['GET'],
        paths: [
          `${project}/repository/**`,
          `${project}/labels`,
          `${project}/milestones`,
          `${project}/pipelines`,
          `${project}/pipelines/**`,
          `${project}/jobs`,
          `${project}/jobs/**`,
        ],
        attach: api,
      },
      // The project is named in the body, which the broker does not read: GraphQL reaches whatever the token does
      // (owner's choice, 2026-12-23; #638).
      { credentialId, hosts, methods: ['POST'], paths: [`${prefix}/api/graphql`], attach: api },
    ],
    env: [{ name: 'GITLAB_TOKEN', credentialId }],
  };
}
