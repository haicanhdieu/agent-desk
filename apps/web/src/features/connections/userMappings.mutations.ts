import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';
import type { ApiError } from '@agentdesk/contracts/client';
import type { CreateUserMappingRequest, UserMappingDto } from '@agentdesk/contracts';
import { api } from '../api';
import { userMappingsKey } from './userMappings.queries';

const auditKey = (org: string) => ['org', org, 'audit'] as const;

export function useCreateUserMapping(
  org: string,
  projectId: string,
  connectionId: string,
): UseMutationResult<UserMappingDto, ApiError, CreateUserMappingRequest> {
  const queryClient = useQueryClient();
  return useMutation<UserMappingDto, ApiError, CreateUserMappingRequest>({
    mutationFn: (body) => api.projectConnections.userMappingsCreate({ params: { projectId, connectionId }, body }),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: userMappingsKey(org, projectId, connectionId) }),
        queryClient.invalidateQueries({ queryKey: auditKey(org) }),
      ]),
  });
}

export function useRemoveUserMapping(
  org: string,
  projectId: string,
  connectionId: string,
): UseMutationResult<null, ApiError, { mappingId: string }> {
  const queryClient = useQueryClient();
  return useMutation<null, ApiError, { mappingId: string }>({
    mutationFn: ({ mappingId }) =>
      api.projectConnections.userMappingsRemove({ params: { projectId, connectionId, mappingId } }),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: userMappingsKey(org, projectId, connectionId) }),
        queryClient.invalidateQueries({ queryKey: auditKey(org) }),
      ]),
    onError: (e) => {
      if (e.status === 404)
        void queryClient.invalidateQueries({ queryKey: userMappingsKey(org, projectId, connectionId) });
    },
  });
}
