import type { CreateLoginMethodRequest, LoginMethodDto, LoginPluginDto, SignInMethodsDto } from '@agentdesk/contracts';
import { ApiError, createApi } from '@agentdesk/contracts/client';
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { authCall, authClient } from './client';

/** The code better-auth redirects back with when a new sign-in method's email belongs to an existing account. */
export const EMAIL_ALREADY_USED = 'EMAIL_ALREADY_USED';

/**
 * Reads the `error` a sign-in refusal comes back with: only whether it is the email-used code, never the value itself,
 * so nothing from the address bar is rendered. Compared case-insensitively (better-auth may lower-case codes).
 */
export function isEmailUsedCode(value: unknown): boolean {
  return typeof value === 'string' && value.toUpperCase() === EMAIL_ALREADY_USED;
}

export const authMethodsKey = ['auth-methods'] as const;

/** The public routes carry no session, so a 401 must not sign anyone out: no hooks, unlike `features/api`. */
const publicApi = createApi();

/**
 * The enabled login methods and whether first-run setup is needed. The route is public and carries no session, so it is
 * read with the contracts client that never signs the person out on a 401.
 */
export const offeredSignInMethodsQuery = queryOptions({
  queryKey: authMethodsKey,
  queryFn: (): Promise<SignInMethodsDto> => publicApi.auth.methods(),
});

/** The methods the deployment offers, as the query reports them (loading, error with `refetch`, data). */
export function useSignInMethods(): UseQueryResult<SignInMethodsDto> {
  return useQuery(offeredSignInMethodsQuery);
}

/**
 * Starts the sign-in with one login method: better-auth serves every method through `sign-in/social` (the method's slug
 * is the `provider`), answers with the authorize URL and the page moves there.
 */
export function signInWithMethod(slug: string, callbackURL: string, errorCallbackURL: string): Promise<unknown> {
  return authCall(() =>
    authClient.$fetch('/sign-in/social', {
      method: 'POST',
      body: { provider: slug, callbackURL, errorCallbackURL },
    }),
  );
}

const SETUP_CODE_HEADER = 'x-setup-code';

/** A contracts client that sends the setup code with every request. The code is held by this closure only. */
function setupApi(code: string | null) {
  if (code === null) throw new ApiError({ status: 0, type: 'setup-code', title: 'No setup code' });
  return createApi({
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set(SETUP_CODE_HEADER, code);
      return globalThis.fetch(input, { ...init, headers });
    },
  });
}

export const loginSetupPluginsKey = ['login-setup', 'plugins'] as const;

/**
 * The login plugins of the first-run setup, read with the setup code. The code is a closure variable only: it is not in
 * the query key, the cached data or the URL, and nothing here retries (a wrong code must not be sent twice).
 */
export function useLoginSetupPlugins(
  code: string | null,
  onRefused?: (status: number) => void,
): UseQueryResult<LoginPluginDto[], ApiError> {
  return useQuery<LoginPluginDto[], ApiError>({
    queryKey: loginSetupPluginsKey,
    queryFn: async () => {
      try {
        return await setupApi(code).loginSetup.plugins();
      } catch (cause) {
        // A wrong code (403) or a closed setup (404) is told to the caller at once, so it can forget the code.
        if (cause instanceof ApiError && (cause.status === 403 || cause.status === 404)) onRefused?.(cause.status);
        throw cause;
      }
    },
    enabled: code !== null,
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
}

/**
 * Creates the first login method with the setup code. The code is passed to the hook, not as a variable, so the
 * mutation cache never holds it. Once it succeeds the cached methods answer is stale (read again on the next visit).
 */
export function useCreateFirstLoginMethod(
  code: string | null,
): UseMutationResult<LoginMethodDto, ApiError, CreateLoginMethodRequest> {
  const queryClient = useQueryClient();
  return useMutation<LoginMethodDto, ApiError, CreateLoginMethodRequest>({
    mutationFn: (body) => setupApi(code).loginSetup.create({ body }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: authMethodsKey, refetchType: 'none' }),
  });
}
