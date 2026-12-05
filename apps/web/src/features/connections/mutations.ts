import type {
  ConnectFormRequest,
  ConnectionDto,
  ConnectStartResponse,
  ReconnectRequest,
  ReconnectResponse,
} from '@agentdesk/contracts';
import type { ApiError } from '@agentdesk/contracts/client';
import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';
import { api } from '../api';
import { connectionsKey } from './queries';

/** Where the person leaves for the provider; a seam so tests can watch the address without leaving the page. */
export const redirects = {
  to: (url: string): void => window.location.assign(url),
};

// No optimistic add: a connection shows only once the API has made it and the list is read again.
// Success and failure both read the list again, so a row that changed elsewhere shows its new state.

/** Connects with a form method (the person's fields, e.g. a token). The secret goes to the API and is not kept. */
export function useConnectForm(
  org: string,
): UseMutationResult<ConnectionDto, ApiError, { provider: string; body: ConnectFormRequest }> {
  const queryClient = useQueryClient();
  return useMutation<ConnectionDto, ApiError, { provider: string; body: ConnectFormRequest }>({
    mutationFn: ({ provider, body }) => api.connections.connectForm({ params: { provider }, body }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: connectionsKey(org) }),
  });
}

/** Starts a redirect method: the API returns the provider's address and the person goes there. */
export function useStartConnect(
  org: string,
): UseMutationResult<ConnectStartResponse, ApiError, { provider: string; method: string }> {
  const queryClient = useQueryClient();
  return useMutation<ConnectStartResponse, ApiError, { provider: string; method: string }>({
    mutationFn: ({ provider, method }) => api.connections.install({ params: { provider }, body: { method } }),
    onSuccess: (res) => redirects.to(res.url),
    onError: () => queryClient.invalidateQueries({ queryKey: connectionsKey(org) }),
  });
}

/** Makes a connection work again: a redirect to the provider, or the connection is back with new fields. */
export function useReconnect(
  org: string,
): UseMutationResult<ReconnectResponse, ApiError, { connectionId: string; body: ReconnectRequest }> {
  const queryClient = useQueryClient();
  return useMutation<ReconnectResponse, ApiError, { connectionId: string; body: ReconnectRequest }>({
    mutationFn: ({ connectionId, body }) => api.connections.reconnect({ params: { connectionId }, body }),
    onSuccess: (res) => {
      if (res.kind === 'redirect') redirects.to(res.url);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: connectionsKey(org) }),
  });
}
