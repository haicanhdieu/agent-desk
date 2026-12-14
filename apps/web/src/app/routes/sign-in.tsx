import { NO_INVITATION_CODE, type CreateLoginMethodRequest, type LoginPluginDto } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useQueryClient } from '@tanstack/react-query';
import { createFileRoute, redirect as redirectTo } from '@tanstack/react-router';
import { useState } from 'react';
import { z } from 'zod';
import { FirstRunSetup, type FirstRunView } from '@/components/FirstRunSetup';
import type { LoginMethodSubmit } from '@/components/LoginMethodDialog';
import { safeRedirect } from '@/features/auth/redirect';
import { sessionQuery } from '@/features/auth/session';
import {
  EMAIL_ALREADY_USED,
  authMethodsKey,
  isEmailUsedCode,
  loginSetupPluginsKey,
  signInWithMethod,
  useCreateFirstLoginMethod,
  useLoginSetupPlugins,
  useSignInMethods,
} from '@/features/auth/signInMethods';
import type { LoginPluginView, SignInOffer } from '@/mocks/dto/loginMethods';
import { SignIn, SignInNoInvitationError } from '@/screens';
import { SignInEmailUsedError, SignInFailedError } from '@/screens/SignIn';

// `redirect` keeps only same-origin relative paths; anything else (absolute, protocol-relative, `/\host`) is dropped.
// `error` (the refusal better-auth redirects with) keeps only whether it is the no-invitation code: any other value
// is `'other'`, so the value itself is never rendered.
type SignInError = 'no_invitation' | typeof EMAIL_ALREADY_USED | 'other';

const SignInSearch = z.object({
  redirect: z
    .unknown()
    .transform((v) => safeRedirect(v))
    .optional(),
  error: z
    .unknown()
    .transform((v): SignInError =>
      v === NO_INVITATION_CODE ? NO_INVITATION_CODE : isEmailUsedCode(v) ? EMAIL_ALREADY_USED : 'other',
    )
    .optional(),
  // The id of the request the api refused, so a person can quote it: kept only if it is a plain id.
  requestId: z
    .unknown()
    .transform((v) => (typeof v === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(v) ? v : undefined))
    .optional(),
});

export const Route = createFileRoute('/sign-in')({
  // Always returns the keys: match search merges over the root's raw params, so an omitted key would let the raw
  // `redirect`, `error` or `requestId` through.
  validateSearch: (
    search,
  ): { redirect?: string | undefined; error?: SignInError | undefined; requestId?: string | undefined } =>
    SignInSearch.parse(search),
  // Already signed in: on to the landing org (`/` redirects there). A failed session check shows the page.
  beforeLoad: async ({ context: { queryClient } }) => {
    const session = await queryClient.ensureQueryData(sessionQuery).catch(() => null);
    if (session) throw redirectTo({ to: '/' });
  },
  // The sign-in page draws its own layout: the shell never owns it, whatever a boundary reports.
  staticData: { chrome: { mode: 'none' } },
  component: SignInPage,
});

function SignInPage() {
  const { redirect, error, requestId } = Route.useSearch();
  const href = Route.fullPath + (redirect === undefined ? '' : `?redirect=${encodeURIComponent(redirect)}`);
  const methods = useSignInMethods();
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ requestId?: string | undefined } | null>(null);
  // Every method starts the same round trip (better-auth answers with the authorize URL and the page moves there). A
  // failure comes back as a thrown error, shown so the click is never silently lost; a refusal after the provider round
  // trip comes back to this page as `?error=…` (`errorCallbackURL`), keeping `redirect`.
  const signInWith = (slug: string) => {
    setFailure(null);
    setPending(slug);
    signInWithMethod(slug, redirect ?? '/', href).catch((cause: unknown) => {
      setPending(null);
      setFailure({ requestId: cause instanceof ApiError ? cause.requestId : undefined });
    });
  };
  const setupRequired = methods.data?.setupRequired === true;
  const firstRun = useFirstRun(signInWith, setupRequired);
  const shown =
    failure !== null ? (
      <SignInFailedError requestId={failure.requestId} />
    ) : error === 'other' && requestId !== undefined ? (
      <SignInFailedError requestId={requestId} />
    ) : error === 'other' ? (
      'Sign-in failed'
    ) : error === NO_INVITATION_CODE ? (
      <SignInNoInvitationError />
    ) : error === EMAIL_ALREADY_USED ? (
      <SignInEmailUsedError />
    ) : firstRun.notice !== undefined ? (
      firstRun.notice
    ) : firstRun.closedBanner ? (
      <FirstRunSetup view={{ kind: 'closed' }} />
    ) : undefined;
  return (
    <SignIn
      methods={
        methods.isError
          ? { kind: 'error', onRetry: () => void methods.refetch() }
          : methods.data
            ? { kind: 'ready', offers: methods.data }
            : { kind: 'loading' }
      }
      onSignInWith={signInWith}
      pending={pending}
      error={shown}
      setup={firstRun.view}
    />
  );
}

/** The plugin manifest as the form draws it. */
function toPluginView(p: LoginPluginDto): LoginPluginView {
  return {
    id: p.id,
    displayName: p.displayName,
    logo: p.logo,
    fields: p.fields,
    guidance: {
      steps: p.guidance.steps,
      docsUrl: p.guidance.docsUrl,
      docsLabel: p.guidance.links?.[0]?.label ?? 'Documentation',
    },
  };
}

/** What the form sent, in the contract's shape: secret fields go to `secrets`, the rest to `config`. */
function toCreateRequest(value: LoginMethodSubmit, plugin: LoginPluginDto | undefined): CreateLoginMethodRequest {
  const secretKeys = new Set(
    (plugin?.fields ?? []).filter((f) => f.type === 'secret' || f.type === 'secret-file').map((f) => f.key),
  );
  const config: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  for (const [key, v] of Object.entries(value.fields)) (secretKeys.has(key) ? secrets : config)[key] = v;
  return { pluginId: value.pluginId, slug: value.slug, name: value.name, config, secrets };
}

/** `/config/clientId` and `/name` name the form field by their last segment. */
function fieldErrorsOf(error: ApiError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of error.errors ?? []) {
    const key = e.pointer.split('/').filter(Boolean).at(-1);
    if (key !== undefined && out[key] === undefined) out[key] = e.detail;
  }
  return out;
}

/**
 * The first-run setup panel: code, plugin picker and fields, closed, done. The code lives in this hook's state only (never
 * in a URL, storage or the query cache) and is dropped on a failure of any step except field errors.
 */
function useFirstRun(signInWith: (slug: string) => void, setupRequired: boolean) {
  const queryClient = useQueryClient();
  const [code, setCode] = useState<string | null>(null);
  const [wrong, setWrong] = useState(false);
  const [closed, setClosed] = useState(false);
  const [created, setCreated] = useState<SignInOffer | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [stepFailed, setStepFailed] = useState(false);
  const create = useCreateFirstLoginMethod(code);

  // The code is forgotten, with everything created with it.
  const drop = () => {
    setCode(null);
    setFieldErrors({});
    create.reset();
  };
  const refused = (status: number) => {
    drop();
    if (status === 403) setWrong(true);
    else if (status === 404) {
      // A method exists now (or another operator won): the page reads the methods again.
      setClosed(true);
      void queryClient.invalidateQueries({ queryKey: authMethodsKey });
    } else setStepFailed(true);
  };
  // The plugin read tells a wrong code or a closed setup at once; the code is dropped there.
  const plugins = useLoginSetupPlugins(code, refused);

  const submitCode = (next: string) => {
    setWrong(false);
    setStepFailed(false);
    // A refused read left its error under the same key: start from none.
    queryClient.removeQueries({ queryKey: loginSetupPluginsKey });
    setCode(next);
  };
  const submitForm = (value: LoginMethodSubmit) => {
    const plugin = plugins.data?.find((p) => p.id === value.pluginId);
    setFieldErrors({});
    create.mutate(toCreateRequest(value, plugin), {
      onSuccess: (row) => {
        setCreated({ id: row.slug, name: row.name, pluginId: row.pluginId, logo: row.pluginId });
        drop();
        queryClient.removeQueries({ queryKey: loginSetupPluginsKey });
      },
      onError: (e) => {
        if (e.errors !== undefined && e.errors.length > 0) setFieldErrors(fieldErrorsOf(e));
        else refused(e.status === 403 || e.status === 404 ? e.status : 0);
      },
    });
  };

  let view: FirstRunView;
  if (closed) view = { kind: 'closed' };
  else if (created !== null) view = { kind: 'done', method: created, onSignIn: signInWith };
  else if (code === null || plugins.isPending) {
    view = { kind: 'code', checking: code !== null, wrong, onSubmit: submitCode };
  } else {
    view = {
      kind: 'form',
      form: {
        plugins: plugins.isError
          ? {
              kind: 'error',
              onRetry: () => void plugins.refetch(),
              ...(plugins.error.requestId !== undefined && { requestId: plugins.error.requestId }),
            }
          : { kind: 'ready', plugins: (plugins.data ?? []).map(toPluginView) },
        saving: create.isPending,
        fieldErrors,
        formError: null,
        onSubmit: submitForm,
      },
    };
  }
  return {
    view,
    // After the first method exists the page offers its buttons; the notice says why the panel went.
    closedBanner: closed && !setupRequired,
    notice: stepFailed ? 'Setup failed. Enter the setup code again.' : undefined,
  };
}
