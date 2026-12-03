import { useMutation, useQueryClient, type QueryClient, type UseMutationResult } from '@tanstack/react-query';
import type {
  OrgResourceAllocationsResponse,
  PlatformResourceAllocationsResponse,
  PutOrgResourceAllocationsRequest,
  PutPlatformResourceAllocationsRequest,
} from '@agentdesk/contracts';
import type { ApiError } from '@agentdesk/contracts/client';
import { api } from '../api';
import { resourcesKeys } from './queries';

// Saving limits changes what runs may start, so a save reloads the figures, the projects (their counts and limits tab)
// and the runs (their wait reasons), and the audit log. Nothing is patched in the cache first: the screen shows the
// saved rows only once the API has answered and the reload is done.

/** Every org's cached lists that a change of limits can alter: the resource figures, the projects and the runs. */
const ofAnyOrg = (key: readonly unknown[]) => key[0] === 'org' && (key[2] === 'resources' || key[2] === 'projects');

function refreshPlatform(queryClient: QueryClient): Promise<unknown> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: resourcesKeys.platform() }),
    queryClient.invalidateQueries({ queryKey: ['platform', 'audit'] }),
    queryClient.invalidateQueries({ predicate: (q) => ofAnyOrg(q.queryKey) }),
  ]);
}

function refreshOrg(queryClient: QueryClient, org: string): Promise<unknown> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: resourcesKeys.org(org) }),
    queryClient.invalidateQueries({ queryKey: ['org', org, 'projects'] }),
    queryClient.invalidateQueries({ queryKey: ['org', org, 'audit'] }),
  ]);
}

/** `PUT /api/platform/resource-allocations`: the changed org rows, saved together or not at all. */
export function useSavePlatformAllocations(): UseMutationResult<
  PlatformResourceAllocationsResponse,
  ApiError,
  PutPlatformResourceAllocationsRequest
> {
  const queryClient = useQueryClient();
  return useMutation<PlatformResourceAllocationsResponse, ApiError, PutPlatformResourceAllocationsRequest>({
    mutationFn: (body) => api.resources.platformResourceAllocationsUpdate({ body }),
    onSuccess: () => refreshPlatform(queryClient),
  });
}

/** `PUT /api/orgs/:orgId/resource-allocations`: the changed project rows of the org, saved together or not at all. */
export function useSaveOrgAllocations(
  org: string,
  orgId: string,
): UseMutationResult<OrgResourceAllocationsResponse, ApiError, PutOrgResourceAllocationsRequest> {
  const queryClient = useQueryClient();
  return useMutation<OrgResourceAllocationsResponse, ApiError, PutOrgResourceAllocationsRequest>({
    mutationFn: (body) => api.resources.orgResourceAllocationsUpdate({ params: { orgId }, body }),
    onSuccess: () => refreshOrg(queryClient, org),
  });
}
