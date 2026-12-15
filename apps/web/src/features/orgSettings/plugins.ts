import type { AvailablePluginsDto, PluginSettingDto, UpdatePluginSettingRequest } from '@agentdesk/contracts';
import type { ApiError } from '@agentdesk/contracts/client';
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { api } from '../api';

// The organization's plugin switches and the plugins an organization's projects and the project wizard pick from. Every
// key sits under `['org', 'plugins']`, so one invalidation reads them all again after any plugin write (platform or org).

/** Prefix of every organization and project plugin query. */
export const orgPluginsRoot = () => ['org', 'plugins'] as const;

export const orgPluginKeys = {
  list: (orgId: string) => ['org', 'plugins', 'org', orgId] as const,
  available: (orgId: string) => ['org', 'plugins', 'available', orgId] as const,
  project: (projectId: string) => ['org', 'plugins', 'project', projectId] as const,
};

export const orgPluginsQuery = (orgId: string) =>
  queryOptions<PluginSettingDto[], ApiError>({
    queryKey: orgPluginKeys.list(orgId),
    queryFn: (): Promise<PluginSettingDto[]> => api.orgPlugins.list({ params: { orgId } }),
  });

export const availablePluginsQuery = (orgId: string) =>
  queryOptions<AvailablePluginsDto, ApiError>({
    queryKey: orgPluginKeys.available(orgId),
    queryFn: (): Promise<AvailablePluginsDto> => api.orgPlugins.available({ params: { orgId } }),
  });

/** Reads every organization and project plugin list again (the picker queries included). */
export function refreshOrgPlugins(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: orgPluginsRoot() });
}

/** The organization's plugins: what the platform allows, each with this organization's state. */
export function useOrgPlugins(orgId: string): UseQueryResult<PluginSettingDto[], ApiError> {
  return useQuery<PluginSettingDto[], ApiError>(orgPluginsQuery(orgId));
}

/** The plugins the project wizard offers: on at the platform and in this organization. */
export function useAvailablePlugins(orgId: string): UseQueryResult<AvailablePluginsDto, ApiError> {
  return useQuery<AvailablePluginsDto, ApiError>(availablePluginsQuery(orgId));
}

/**
 * Switches one plugin for the organization. Not optimistic: a refused write leaves the cached list as it was, and the
 * error carries the request id. A saved write reads the organization lists and the project pickers again.
 */
export function useSetOrgPlugin(
  orgId: string,
): UseMutationResult<PluginSettingDto, ApiError, { id: string } & UpdatePluginSettingRequest> {
  const queryClient = useQueryClient();
  return useMutation<PluginSettingDto, ApiError, { id: string } & UpdatePluginSettingRequest>({
    mutationFn: ({ id, enabled }) => api.orgPlugins.update({ params: { orgId, pluginId: id }, body: { enabled } }),
    onSuccess: () => refreshOrgPlugins(queryClient),
  });
}
