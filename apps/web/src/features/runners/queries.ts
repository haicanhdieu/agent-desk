import { RUNNERS_MAX_PER_PROJECT } from '@agentdesk/contracts';
import { queryOptions } from '@tanstack/react-query';
import { api } from '../api';

/** Prefix of every runner read of a project (the list and each runner): invalidate with it. */
export const runnersKey = (org: string, projectId: string) => ['org', org, 'projects', projectId, 'runners'] as const;

export const runnersKeys = { all: runnersKey };

export const runnerQueries = {
  /** Every runner of the project: one page of `RUNNERS_MAX_PER_PROJECT`, the most a project can have. */
  list: (org: string, projectId: string) =>
    queryOptions({
      queryKey: [...runnersKey(org, projectId), 'list'] as const,
      queryFn: () => api.runners.list({ params: { projectId }, query: { page: 1, pageSize: RUNNERS_MAX_PER_PROJECT } }),
    }),
  /** One runner by id; not under a project prefix, so a write invalidates it by key. */
  get: (org: string, runnerId: string) =>
    queryOptions({
      queryKey: ['org', org, 'runners', runnerId] as const,
      queryFn: () => api.runners.get({ params: { runnerId } }),
    }),
};
