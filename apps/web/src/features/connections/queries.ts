import { queryOptions } from '@tanstack/react-query';
import { api } from '../api';

export const providersKey = (org: string) => ['org', org, 'providers'] as const;
export const connectionsKey = (org: string) => ['org', org, 'connections'] as const;

/** The providers installed on this deployment, in the order they are offered. Read again when the window gains focus. */
export const providersQuery = (org: string) =>
  queryOptions({
    queryKey: providersKey(org),
    queryFn: () => api.providers.list(),
    refetchOnWindowFocus: 'always',
  });

/** The org's connections. Read again when the window gains focus: a person may have fixed one at the provider. */
export const connectionsQuery = (org: string) =>
  queryOptions({
    queryKey: connectionsKey(org),
    queryFn: () => api.connections.list(),
    refetchOnWindowFocus: 'always',
  });
