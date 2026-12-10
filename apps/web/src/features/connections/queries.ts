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

/** A project's own connections. The prefix is shared by everything read through them (mappings, users, pickers). */
export const projectConnectionsKey = (org: string, projectId: string) =>
  ['project', org, projectId, 'connections'] as const;

export const projectConnectionsQuery = (org: string, projectId: string) =>
  queryOptions({
    queryKey: projectConnectionsKey(org, projectId),
    queryFn: () => api.projectConnections.list({ params: { projectId } }),
    refetchOnWindowFocus: 'always',
  });

/** The repositories one of the project's connections lists; read only while a picker is open on a working connection. */
export const connectionReposQuery = (org: string, projectId: string, connectionId: string, enabled = true) =>
  queryOptions({
    queryKey: [...projectConnectionsKey(org, projectId), connectionId, 'repos'] as const,
    queryFn: () => api.projectConnections.repos({ params: { projectId, connectionId } }),
    enabled,
    retry: false,
  });

/** The boards one of the project's connections lists; read only while a picker is open on a working connection. */
export const connectionBoardsQuery = (org: string, projectId: string, connectionId: string, enabled = true) =>
  queryOptions({
    queryKey: [...projectConnectionsKey(org, projectId), connectionId, 'boards'] as const,
    queryFn: () => api.projectConnections.boards({ params: { projectId, connectionId } }),
    enabled,
    retry: false,
  });
