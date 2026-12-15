import type { PluginSettingDto, UpdatePluginSettingRequest } from '@agentdesk/contracts';
import type { ApiError } from '@agentdesk/contracts/client';
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { api } from '../api';
import { refreshOrgPlugins } from '../orgSettings/plugins';
import { platformKeys } from './keys';

export const platformPluginsQuery = () =>
  queryOptions<PluginSettingDto[], ApiError>({
    queryKey: platformKeys.plugins(),
    queryFn: (): Promise<PluginSettingDto[]> => api.platformPlugins.list(),
  });

/** Every installed agent and connector plugin and whether it is on at the platform. */
export function usePlatformPlugins(): UseQueryResult<PluginSettingDto[], ApiError> {
  return useQuery<PluginSettingDto[], ApiError>(platformPluginsQuery());
}

/**
 * Switches one plugin for the whole platform. Not optimistic: a refused write leaves the cached list as it was, and the
 * error carries the request id. A saved write reads the platform list, the organization lists and the project pickers
 * again (a plugin the platform turns off leaves every organization's choices).
 */
export function useSetPlatformPlugin(): UseMutationResult<
  PluginSettingDto,
  ApiError,
  { id: string } & UpdatePluginSettingRequest
> {
  const queryClient = useQueryClient();
  return useMutation<PluginSettingDto, ApiError, { id: string } & UpdatePluginSettingRequest>({
    mutationFn: ({ id, enabled }) => api.platformPlugins.update({ params: { pluginId: id }, body: { enabled } }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: platformKeys.plugins() }),
        refreshOrgPlugins(queryClient),
      ]);
    },
  });
}
