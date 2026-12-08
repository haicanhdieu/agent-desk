import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';
import type { ApiError } from '@agentdesk/contracts/client';
import type { CreateUserMappingRequest, UserMappingDto } from '@agentdesk/contracts';
import { api } from '../api';
import { userMappingsKey } from './userMappings.queries';

const auditKey = (org: string) => ['org', org, 'audit'] as const;

/** Adds a mapping. Not optimistic: the row shows once the server has it, and the list and the audit log are read again. */
export function useCreateUserMapping(
  org: string,
  connectionId: string,
): UseMutationResult<UserMappingDto, ApiError, CreateUserMappingRequest> {
  const queryClient = useQueryClient();
  return useMutation<UserMappingDto, ApiError, CreateUserMappingRequest>({
    mutationFn: (body) => api.connections.userMappingsCreate({ params: { connectionId }, body }),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: userMappingsKey(org, connectionId) }),
        queryClient.invalidateQueries({ queryKey: auditKey(org) }),
      ]),
  });
}

/** Removes a mapping. A 404 (the row is already gone) also reads the list again, so the page shows what is true. */
export function useRemoveUserMapping(
  org: string,
  connectionId: string,
): UseMutationResult<null, ApiError, { mappingId: string }> {
  const queryClient = useQueryClient();
  return useMutation<null, ApiError, { mappingId: string }>({
    mutationFn: ({ mappingId }) => api.connections.userMappingsRemove({ params: { connectionId, mappingId } }),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: userMappingsKey(org, connectionId) }),
        queryClient.invalidateQueries({ queryKey: auditKey(org) }),
      ]),
    onError: (e) => {
      if (e.status === 404) void queryClient.invalidateQueries({ queryKey: userMappingsKey(org, connectionId) });
    },
  });
}
