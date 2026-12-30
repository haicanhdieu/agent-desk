import { queryOptions, useQuery } from '@tanstack/react-query';
import type { EnvKind, PageQuery } from '@agentdesk/contracts';
import { api } from '../api';

/** Every setup read of a project, or of one of its runners when `runnerId` is given (the runner routes). */
const setupKey = (org: string, projectId: string, runnerId?: string) =>
  [
    'org',
    org,
    'projects',
    projectId,
    'setup',
    ...(runnerId === undefined ? [] : (['runner', runnerId] as const)),
  ] as const;

/** Prefix of every cached page of one kind of the environment entries of the project, or of one runner. */
export const envKey = (org: string, projectId: string, kind: EnvKind, runnerId?: string) =>
  [...setupKey(org, projectId, runnerId), 'env', kind] as const;

/** Prefix of every cached page of the version history of the project, or of one runner. */
export const versionsKey = (org: string, projectId: string, runnerId?: string) =>
  [...setupKey(org, projectId, runnerId), 'versions'] as const;

// Workspace setup reads: the saved script and its history, the plugins panel and the latest setup test. With a
// `runnerId` they read that runner's routes; without one, the project routes (the default runner's).
export const setupQueries = {
  script: (org: string, projectId: string, runnerId?: string) =>
    queryOptions({
      queryKey: [...setupKey(org, projectId, runnerId), 'script'] as const,
      queryFn: () =>
        runnerId === undefined
          ? api.setupScript.get({ params: { projectId } })
          : api.runnerSetupScript.get({ params: { runnerId } }),
    }),
  versions: (org: string, projectId: string, q: PageQuery, runnerId?: string) =>
    queryOptions({
      queryKey: [...versionsKey(org, projectId, runnerId), q.page, q.pageSize] as const,
      queryFn: () =>
        runnerId === undefined
          ? api.setupScript.versions({ params: { projectId }, query: q })
          : api.runnerSetupScript.versions({ params: { runnerId }, query: q }),
    }),
  version: (org: string, projectId: string, version: number, runnerId?: string) =>
    queryOptions({
      queryKey: [...setupKey(org, projectId, runnerId), 'version', version] as const,
      queryFn: () =>
        runnerId === undefined
          ? api.setupScript.version({ params: { projectId, version } })
          : api.runnerSetupScript.version({ params: { runnerId, version } }),
      // A saved version never changes.
      staleTime: Infinity,
    }),
  env: (org: string, projectId: string, q: { kind: EnvKind; page: number; pageSize: number }, runnerId?: string) =>
    queryOptions({
      queryKey: [...envKey(org, projectId, q.kind, runnerId), { page: q.page, pageSize: q.pageSize }] as const,
      queryFn: () => {
        const query = { kind: q.kind, page: q.page, pageSize: q.pageSize };
        return runnerId === undefined
          ? api.projectEnv.list({ params: { projectId }, query })
          : api.runnerEnv.list({ params: { runnerId }, query });
      },
    }),
  plugins: (org: string, projectId: string) =>
    queryOptions({
      queryKey: [...setupKey(org, projectId), 'plugins'] as const,
      queryFn: () => api.setup.plugins({ params: { projectId } }),
    }),
  /** The newest test of one agent kind. Its key is under `latest`'s, so what refetches that refetches these too. */
  latestOfKind: (org: string, projectId: string, agentKind: string, runnerId?: string) =>
    queryOptions({
      queryKey: [...setupKey(org, projectId, runnerId), 'latest-test', agentKind] as const,
      queryFn: () =>
        runnerId === undefined
          ? api.setupTests.latest({ params: { projectId }, query: { agentKind } })
          : api.runnerSetupTests.latest({ params: { runnerId }, query: { agentKind } }),
      // Only the newest test of any kind is streamed: a running test of another kind is polled until it ends.
      refetchInterval: (query) => (query.state.data?.endedAt === null ? 5_000 : false),
    }),
  latest: (org: string, projectId: string, runnerId?: string) =>
    queryOptions({
      queryKey: [...setupKey(org, projectId, runnerId), 'latest-test'] as const,
      queryFn: () =>
        runnerId === undefined
          ? api.setupTests.latest({ params: { projectId } })
          : api.runnerSetupTests.latest({ params: { runnerId } }),
    }),
};

/** The project's secret-policy read (`ProjectSecretPolicyDto`: the org rule and whether the caller may add Exposed). */
export const projectSecretPolicyQuery = (org: string, projectId: string) =>
  queryOptions({
    queryKey: ['org', org, 'project', projectId, 'secret-policy'] as const,
    queryFn: () => api.projectSecretPolicy.get({ params: { projectId } }),
  });

export const useProjectSecretPolicy = (org: string, projectId: string) =>
  useQuery(projectSecretPolicyQuery(org, projectId));
