import type { AvailablePluginsDto } from '@agentdesk/contracts';
import type { ApiError } from '@agentdesk/contracts/client';
import { queryOptions, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { api } from '../api';
import { orgPluginKeys } from '../orgSettings/plugins';

export const projectPluginsQuery = (projectId: string) =>
  queryOptions<AvailablePluginsDto, ApiError>({
    queryKey: orgPluginKeys.project(projectId),
    queryFn: (): Promise<AvailablePluginsDto> => api.projectPlugins.list({ params: { projectId } }),
  });

/** The agents and connectors a project can pick from: the plugins enabled at the platform and in its organization. */
export function useProjectPlugins(projectId: string): UseQueryResult<AvailablePluginsDto, ApiError> {
  return useQuery<AvailablePluginsDto, ApiError>(projectPluginsQuery(projectId));
}
