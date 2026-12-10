import {
  RUNS_IN_PROGRESS_PROBLEM_TYPE,
  type ConnectionDto,
  type ConnectionRequestBody,
  type ConnectStartResponse,
  type CredentialUpdateRequest,
  type ProjectConnectFormRequest,
} from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useMutation, useQueryClient, type QueryClient, type UseMutationResult } from '@tanstack/react-query';
import { api } from '../api';
import { projectsListKey, projectsQueries } from '../projects/queries';
import { projectConnectionsKey } from './queries';

/** Where the person leaves for the provider; a seam so tests can watch the address without leaving the page. */
export const redirects = {
  to: (url: string): void => window.location.assign(url),
};

// No optimistic add: a connection shows only once the API has made it and the list is read again. Every write reads
// again what it can change: the connections list, the project (its sides), its connection health and the projects list.
const settled = (queryClient: QueryClient, org: string, projectId: string) =>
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

/** A redirect method (or a reconnect, with `connectionId`): the answer is where the person goes next. */
export function useStartConnect(
  org: string,
  projectId: string,
): UseMutationResult<ConnectStartResponse, ApiError, ConnectionRequestBody> {
  const queryClient = useQueryClient();
  return useMutation<ConnectStartResponse, ApiError, ConnectionRequestBody>({
    mutationFn: (body) => api.projectConnections.requestsCreate({ params: { projectId }, body }),
    onSuccess: (res) => redirects.to(res.url),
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
 * How many runs a 409 "runs in progress" counts: the API words its `detail` with the number first. Anything else is
 * not that refusal and gives `undefined`.
 */
export function runsInProgressOf(e: unknown): number | undefined {
  if (!(e instanceof ApiError) || e.status !== 409 || !e.type.endsWith(RUNS_IN_PROGRESS_PROBLEM_TYPE)) return undefined;
  const n = Number(/^(\d+)\s/.exec(e.detail ?? '')?.[1]);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}
