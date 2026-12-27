import {
  ManagedWebhookReason,
  PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE,
  RUNS_IN_PROGRESS_PROBLEM_TYPE,
  type ConnectionDto,
  type ConnectionRequestBody,
  type ConnectStartResponse,
  type CredentialUpdateRequest,
  type ProjectConnectFormRequest,
  type WebhookConfigurationDto,
} from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useMutation, useQueryClient, type QueryClient, type UseMutationResult } from '@tanstack/react-query';
import { api } from '../api';
import { projectsListKey, projectsQueries } from '../projects/queries';
import { projectConnectionsKey } from './queries';

/** Where the person leaves for the provider; a seam so tests can watch the address without leaving the page. */
export const redirects = {
  to: (url: string): void => window.location.assign(url),
  /** Opens the provider in a new tab that cannot reach this page; false when the browser blocked it. */
  open: (url: string): boolean => {
    const tab = window.open(url, '_blank');
    if (tab === null) return false;
    tab.opener = null;
    return true;
  },
};

// No optimistic add: a connection shows only once the API has made it and the list is read again. Every write reads
// again what it can change: the connections list, the project (its sides), its connection health and the projects list.
export const settled = (queryClient: QueryClient, org: string, projectId: string) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: projectConnectionsKey(org, projectId) }),
    // The project's key is the prefix of its connection health.
    queryClient.invalidateQueries({ queryKey: projectsQueries.detail(org, projectId).queryKey }),
    queryClient.invalidateQueries({ queryKey: projectsListKey(org) }),
  ]);

/** A form method: what the person typed, to the project's own connections. */
export function useConnectForm(
  org: string,
  projectId: string,
): UseMutationResult<
  ConnectionDto,
  ApiError,
  { provider: ProjectConnectFormRequest['provider']; body: Pick<ProjectConnectFormRequest, 'method' | 'fields'> }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ provider, body }) =>
      api.projectConnections.connect({ params: { projectId }, body: { provider, ...body } }),
    onSettled: () => settled(queryClient, org, projectId),
  });
}

/**
 * A redirect method (or a reconnect, with `connectionId`): the answer is where the person goes next. With a `requestId`
 * they do not leave: the caller waits for that request here (`useWaitingConnect`).
 */
export function useStartConnect(
  org: string,
  projectId: string,
): UseMutationResult<ConnectStartResponse, ApiError, ConnectionRequestBody> {
  const queryClient = useQueryClient();
  return useMutation<ConnectStartResponse, ApiError, ConnectionRequestBody>({
    mutationFn: (body) => api.projectConnections.requestsCreate({ params: { projectId }, body }),
    onSuccess: (res) => {
      if (res.requestId === undefined) redirects.to(res.url);
    },
    onError: () => settled(queryClient, org, projectId),
  });
}

/** A form connection that works again: the new fields replace its credential. */
export function useUpdateCredential(
  org: string,
  projectId: string,
): UseMutationResult<ConnectionDto, ApiError, { connectionId: string; body: CredentialUpdateRequest }> {
  const queryClient = useQueryClient();
  return useMutation<ConnectionDto, ApiError, { connectionId: string; body: CredentialUpdateRequest }>({
    mutationFn: ({ connectionId, body }) =>
      api.projectConnections.credentialUpdate({ params: { projectId, connectionId }, body }),
    onSettled: () => settled(queryClient, org, projectId),
  });
}

/**
 * Saves a connection's webhook secret (the dialog's Save). The answer never carries the secret and the secret is not
 * kept anywhere else: only the connection list, the project's connection state and the trigger view are read again.
 */
export function useSaveWebhookConfiguration(
  org: string,
  projectId: string,
): UseMutationResult<WebhookConfigurationDto, ApiError, { connectionId: string; secret: string }> {
  const queryClient = useQueryClient();
  return useMutation<WebhookConfigurationDto, ApiError, { connectionId: string; secret: string }>({
    mutationFn: ({ connectionId, secret }) =>
      api.projectConnections.webhookConfigurationReplace({ params: { projectId, connectionId }, body: { secret } }),
    onSettled: () =>
      Promise.all([
        settled(queryClient, org, projectId),
        queryClient.invalidateQueries({ queryKey: projectsQueries.connection(org, projectId).queryKey }),
      ]),
  });
}

/** What a webhook change touches: the status, the connections, the project's connection health and its trigger view. */
const webhookSettled = (queryClient: QueryClient, org: string, projectId: string) =>
  Promise.all([
    settled(queryClient, org, projectId),
    queryClient.invalidateQueries({ queryKey: projectsQueries.connection(org, projectId).queryKey }),
  ]);

/** Creates the managed webhook on the project's board. Not optimistic: the provider decides. */
export function useCreateWebhook(
  org: string,
  projectId: string,
): UseMutationResult<WebhookConfigurationDto, ApiError, { connectionId: string }> {
  const queryClient = useQueryClient();
  return useMutation<WebhookConfigurationDto, ApiError, { connectionId: string }>({
    mutationFn: ({ connectionId }) =>
      api.projectConnections.webhookCreate({ params: { projectId }, body: { connectionId } }),
    onSettled: () => webhookSettled(queryClient, org, projectId),
  });
}

/** Removes one managed webhook of the project at the provider. Not optimistic. */
export function useRemoveWebhook(
  org: string,
  projectId: string,
): UseMutationResult<null, ApiError, { webhookId: string }> {
  const queryClient = useQueryClient();
  return useMutation<null, ApiError, { webhookId: string }>({
    mutationFn: ({ webhookId }) => api.projectConnections.webhookRemove({ params: { projectId, webhookId } }),
    onSettled: () => webhookSettled(queryClient, org, projectId),
  });
}

/**
 * Why a create was refused, for the dialog: the reason the API named on its error entry; the reconnect problem type
 * when it named none; otherwise the provider could not be asked (`unavailable`).
 */
export function createWebhookFailureOf(e: unknown): ManagedWebhookReason | 'unavailable' {
  if (!(e instanceof ApiError)) return 'unavailable';
  for (const entry of e.errors ?? []) {
    const reason = 'reason' in entry ? ManagedWebhookReason.safeParse(entry.reason) : undefined;
    if (reason?.success) return reason.data;
  }
  return e.type.endsWith(PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE) ? 'reauth' : 'unavailable';
}

/** Removes a connection; the sections it served become not set. A 409 means runs are still in progress. */
export function useDisconnect(
  org: string,
  projectId: string,
): UseMutationResult<null, ApiError, { connectionId: string }> {
  const queryClient = useQueryClient();
  return useMutation<null, ApiError, { connectionId: string }>({
    mutationFn: ({ connectionId }) => api.projectConnections.remove({ params: { projectId, connectionId } }),
    onSettled: () => settled(queryClient, org, projectId),
  });
}

/**
 * How many runs a 409 "runs in progress" counts: the problem body carries the number. Anything else is not that
 * refusal and gives `undefined`.
 */
export function runsInProgressOf(e: unknown): number | undefined {
  if (!(e instanceof ApiError) || e.status !== 409 || !e.type.endsWith(RUNS_IN_PROGRESS_PROBLEM_TYPE)) return undefined;
  return e.runsInProgress ?? 1;
}
