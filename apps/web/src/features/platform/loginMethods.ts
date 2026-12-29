import type {
  CreateLoginMethodRequest,
  LoginMethodDto,
  LoginPluginDto,
  Page,
  UpdateLoginMethodRequest,
} from '@agentdesk/contracts';
import type { ApiError } from '@agentdesk/contracts/client';
import {
  keepPreviousData,
  queryOptions,
  useMutation,
  useQueryClient,
  type QueryClient,
  type UseMutationResult,
} from '@tanstack/react-query';
import { api } from '../api';
import { authMethodsKey } from '../auth/signInMethods';
import { formatFullDate } from '../invitations/dates';
import { relativeTime } from '../relativeTime';
import type { LoginMethodView, LoginPluginView } from './loginMethodViews';

// The platform Login methods page: the list, the plugins it can be built from, and the writes. Every write fetches
// the list again and the sign-in methods the sign-in page and Profile read. Add and edit are not optimistic.

export const loginMethodsKey = ['platform', 'login-methods'] as const;
export const loginPluginsKey = ['platform', 'login-plugins'] as const;

/** Login methods are few: one page of the largest size holds them all. */
const LIST_QUERY = { page: 1, pageSize: 100 } as const;

export const loginPluginsQuery = () =>
  queryOptions({
    queryKey: loginPluginsKey,
    queryFn: (): Promise<LoginPluginDto[]> => api.platformLoginPlugins.list(),
  });

export const loginMethodsQuery = () =>
  queryOptions({
    queryKey: loginMethodsKey,
    queryFn: (): Promise<Page<LoginMethodDto>> => api.platformLoginMethods.list({ query: LIST_QUERY }),
    placeholderData: keepPreviousData,
  });

/** One row of the list. The secret values are never in the answer, only which keys have one. */
export function toLoginMethodRow(dto: LoginMethodDto, now: Date, timeZone?: string): LoginMethodView {
  return {
    id: dto.id,
    pluginId: dto.pluginId,
    slug: dto.slug,
    name: dto.name,
    enabled: dto.enabled,
    config: dto.config,
    secretsSet: dto.secretsSet,
    callbackUrl: dto.callbackUrl,
    updatedAt: { label: relativeTime(dto.updatedAt, now), title: formatFullDate(dto.updatedAt, timeZone) },
    updatedBy: dto.updatedBy,
  };
}

/** A plugin as the dialog draws it. The docs link is the manifest's first link, else the plain docs URL. */
export function toLoginPluginView(dto: LoginPluginDto): LoginPluginView {
  const link = dto.guidance.links?.find((l) => l.url === dto.guidance.docsUrl) ?? dto.guidance.links?.[0];
  return {
    id: dto.id,
    displayName: dto.displayName,
    logo: dto.logo,
    fields: dto.fields,
    guidance: {
      steps: dto.guidance.steps,
      docsUrl: dto.guidance.docsUrl,
      docsLabel: link?.label ?? 'Documentation',
    },
    callbackUrl: dto.callbackUrl,
    ...(dto.guide !== undefined && { guide: dto.guide }),
  };
}

/** The dialog hands plugin fields as one map; secret fields go to `secrets`, the rest to `config`. */
export function splitFields(
  plugin: LoginPluginDto,
  fields: Record<string, string>,
): { config: Record<string, string>; secrets: Record<string, string> } {
  const config: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  for (const f of plugin.fields) {
    const value = fields[f.key];
    if (value === undefined) continue;
    if (f.type === 'secret' || f.type === 'secret-file') secrets[f.key] = value;
    else config[f.key] = value;
  }
  return { config, secrets };
}

async function refresh(queryClient: QueryClient): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: loginMethodsKey }),
    queryClient.invalidateQueries({ queryKey: authMethodsKey }),
  ]);
}

export function useCreateLoginMethod(): UseMutationResult<LoginMethodDto, ApiError, CreateLoginMethodRequest> {
  const queryClient = useQueryClient();
  return useMutation<LoginMethodDto, ApiError, CreateLoginMethodRequest>({
    mutationFn: (body) => api.platformLoginMethods.create({ body }),
    onSuccess: () => refresh(queryClient),
  });
}

export function useUpdateLoginMethod(): UseMutationResult<
  LoginMethodDto,
  ApiError,
  { id: string; body: UpdateLoginMethodRequest }
> {
  const queryClient = useQueryClient();
  return useMutation<LoginMethodDto, ApiError, { id: string; body: UpdateLoginMethodRequest }>({
    mutationFn: ({ id, body }) => api.platformLoginMethods.update({ params: { loginMethodId: id }, body }),
    onSuccess: () => refresh(queryClient),
  });
}

export function useRemoveLoginMethod(): UseMutationResult<void, ApiError, { id: string }> {
  const queryClient = useQueryClient();
  return useMutation<void, ApiError, { id: string }>({
    mutationFn: async ({ id }) => {
      await api.platformLoginMethods.remove({ params: { loginMethodId: id } });
    },
    onSuccess: () => refresh(queryClient),
    // A refusal or a method that is already gone: the list may have changed under the admin.
    onError: () => refresh(queryClient),
  });
}
