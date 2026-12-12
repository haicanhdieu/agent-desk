import { queryOptions, useQuery } from '@tanstack/react-query';
import { api } from '../api';

export const providersKey = (org: string) => ['org', org, 'providers'] as const;

/** The providers installed on this deployment, in the order they are offered. Read again when the window gains focus. */
export const providersQuery = (org: string) =>
  queryOptions({
    queryKey: providersKey(org),
    queryFn: () => api.providers.list(),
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

/**
 * The webhook values of one connection (URL, provider values, steps) and whether it is configured; never the secret.
 * Read only while the Configure webhook dialog is open, and always fresh: the last event time moves.
 */
export const webhookConfigurationQuery = (org: string, projectId: string, connectionId: string, enabled = true) =>
  queryOptions({
    queryKey: [...projectConnectionsKey(org, projectId), connectionId, 'webhook-configuration'] as const,
    queryFn: () => api.projectConnections.webhookConfigurationGet({ params: { projectId, connectionId } }),
    enabled,
    // A failed read says so with Try again; it is not retried behind the person's back.
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });

/** The same read, named for what the screens call it. */
export const useWebhookConfiguration = (org: string, projectId: string, connectionId: string | null) =>
  useQuery(webhookConfigurationQuery(org, projectId, connectionId ?? '', connectionId !== null));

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
