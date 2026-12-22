import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { PutSecretPolicyRequest, SecretPolicyDto } from '@agentdesk/contracts';
import type { ApiError } from '@agentdesk/contracts/client';
import { api } from '../api';
import { orgsQuery } from '../auth/session';

// The org's exposed-secrets setting (`GET/PUT /api/orgs/:orgId/secret-policy`). The tenant is the route's org id, taken
// from the signed-in user's own org list by the slug in the URL, never from a body. No optimistic update.

/** The org read's cache key; the project read of the same rule is `['org', org, 'project', project, 'secret-policy']`. */
export const orgSecretPolicyKey = (org: string) => ['org', org, 'secret-policy'] as const;

async function orgIdOf(qc: QueryClient, org: string): Promise<string> {
  const orgs = await qc.ensureQueryData(orgsQuery);
  const found = orgs.find((o) => o.slug === org);
  if (found === undefined) throw new Error('Unknown organization.');
  return found.id;
}

/** Reads the setting; hold `secret-policy:read` (show/hide only) and pass `enabled` accordingly. */
export function useOrgSecretPolicy(org: string, { enabled = true }: { enabled?: boolean } = {}) {
  const qc = useQueryClient();
  return useQuery<SecretPolicyDto, ApiError>({
    queryKey: orgSecretPolicyKey(org),
    queryFn: async () => api.orgSecretPolicy.get({ params: { orgId: await orgIdOf(qc, org) } }),
    enabled,
  });
}

/** Whether a cached read is a secret-policy read of this org: the org's own and each project's. */
const isSecretPolicyKey = (key: readonly unknown[]) => key[key.length - 1] === 'secret-policy';

/** Saves the setting. The answer is cached and every secret-policy read of the org refetches (runner keys need no change). */
export function useSaveOrgSecretPolicy(org: string) {
  const qc = useQueryClient();
  return useMutation<SecretPolicyDto, ApiError, PutSecretPolicyRequest>({
    mutationFn: async (body) => api.orgSecretPolicy.put({ params: { orgId: await orgIdOf(qc, org) }, body }),
    onSuccess: async (saved) => {
      qc.setQueryData(orgSecretPolicyKey(org), saved);
      await qc.invalidateQueries({ queryKey: ['org', org], predicate: (q) => isSecretPolicyKey(q.queryKey) });
    },
  });
}
