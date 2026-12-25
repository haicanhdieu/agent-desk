import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { can, type Access, type ExposedSecretPolicy, type UpdateOrgRequest } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { requirePermission } from '@/features/access/guards';
import { orgAccessQuery, toAccess } from '@/features/access/queries';
import { orgsQuery } from '@/features/auth/session';
import { fieldErrorsFromProblem } from '@/features/desk/problem';
import { useOrgSecretPolicy, useSaveOrgSecretPolicy } from '@/features/orgs/secretPolicy';
import { useToast } from '@/ds';
import { generalProblem, useGeneralForm, type GeneralControls } from '@/features/orgSettings/general.form';
import { useUpdateOrg } from '@/features/orgSettings/mutations';
import { OrgGeneral, type OrgGeneralProps } from '@/screens';

export const Route = createFileRoute('/o/$org/settings/general')({
  staticData: { chrome: { mode: 'standard', scope: 'org', item: 'general', crumb: 'General' } },
  // General needs `org:update` at org level (a project grant never gives it); the API is the authority.
  beforeLoad: ({ context: { queryClient }, params }) => requirePermission(queryClient, params.org, 'org:update'),
  component: GeneralPage,
});

function GeneralPage() {
  const { org } = Route.useParams();
  const { data: orgs } = useSuspenseQuery(orgsQuery);
  const { data: accessDto } = useSuspenseQuery(orgAccessQuery(org));
  const found = orgs.find((o) => o.slug === org);
  // Right after a URL change the orgs cache holds the new slug while the router still shows the old one (the new
  // route's guard is loading). The form must stay mounted then, or its "Organization updated" toast and state are lost.
  const [lastFound, setLastFound] = useState(found);
  if (found !== undefined && found !== lastFound) setLastFound(found);
  const current = found ?? lastFound;
  // Without `org:update` the page is the no-access state and nothing is sent.
  if (!can(toAccess(accessDto), 'org:update')) return <OrgGeneral {...FORBIDDEN} />;
  if (current === undefined) return null;
  return <GeneralForm key={current.id} org={org} saved={current} access={toAccess(accessDto)} />;
}

const noop = () => {};
const FORBIDDEN: OrgGeneralProps = {
  state: { kind: 'forbidden' },
  name: { value: '', onChange: noop },
  slug: { value: '', onChange: noop },
  dirty: false,
  saving: false,
  onSave: noop,
};

function GeneralForm({
  org,
  saved,
  access,
}: {
  org: string;
  saved: { id: string; name: string; slug: string };
  access: Access;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const update = useUpdateOrg(org, saved.id);
  const [formError, setFormError] = useState<OrgGeneralProps['formError']>();
  const [confirm, setConfirm] = useState<{ body: UpdateOrgRequest; to: string; controls: GeneralControls }>();
  const [notice, setNotice] = useState(false);
  const runnerSecrets = useRunnerSecrets(org, access);

  async function send(body: UpdateOrgRequest, controls: GeneralControls) {
    setFormError(undefined);
    try {
      const result = await update.mutateAsync(body);
      controls.reset({ name: result.name, slug: result.slug });
      setNotice(true);
      if (result.slug !== org) {
        // The orgs cache already holds the new slug, so the router resolves it; the old slug's data is dropped.
        await navigate({ to: '/o/$org/settings/general', params: { org: result.slug }, replace: true });
        queryClient.removeQueries({ queryKey: ['org', org] });
      }
      void queryClient.invalidateQueries({ queryKey: orgsQuery.queryKey });
    } catch (e) {
      const problem = generalProblem(e);
      controls.setServerErrors(problem.fields);
      setFormError(problem.formError);
    }
  }

  const form = useGeneralForm(saved, (body, controls) => {
    if (body.slug !== undefined) setConfirm({ body, to: body.slug, controls });
    else return send(body, controls);
  });

  return (
    <OrgGeneral
      state={{ kind: 'ready' }}
      name={{
        value: form.values.name,
        ...(form.errors.name !== undefined && { error: form.errors.name }),
        onChange: (v) => form.change('name', v),
      }}
      slug={{
        value: form.values.slug,
        ...(form.errors.slug !== undefined && { error: form.errors.slug }),
        onChange: (v) => form.change('slug', v),
      }}
      dirty={form.dirty}
      saving={form.saving || update.isPending}
      {...(formError !== undefined && { formError })}
      {...(runnerSecrets !== undefined && { runnerSecrets })}
      onSave={form.submit}
      {...(confirm !== undefined && {
        slugConfirm: {
          from: saved.slug,
          to: confirm.to,
          onConfirm: () => {
            setConfirm(undefined);
            void send(confirm.body, confirm.controls);
          },
          onCancel: () => setConfirm(undefined),
        },
      })}
      {...(notice && {
        notice: { tone: 'ok' as const, title: 'Organization updated', onDismiss: () => setNotice(false) },
      })}
    />
  );
}

type RunnerSecretsSection = NonNullable<OrgGeneralProps['runnerSecrets']>;

const READ_ERROR = 'Could not load the runner secrets setting.';

/**
 * The Runner secrets section by what the caller holds: `secret-policy:update` edits, `secret-policy:read` alone shows
 * the value as text, neither (`org:update` gives no read) shows no section and sends no read. Show/hide only: the API
 * is the authority.
 */
function useRunnerSecrets(org: string, access: Access): RunnerSecretsSection | undefined {
  const mayUpdate = can(access, 'secret-policy:update');
  const mayRead = mayUpdate || can(access, 'secret-policy:read');
  const read = useOrgSecretPolicy(org, { enabled: mayRead });
  const save = useSaveOrgSecretPolicy(org);
  const toast = useToast();
  // The picked value; undefined until the owner picks, then it is what the radio group shows.
  const [picked, setPicked] = useState<ExposedSecretPolicy>();
  const [fieldError, setFieldError] = useState<string>();
  const [formError, setFormError] = useState<{ title: string; requestId?: string }>();
  if (!mayRead) return undefined;
  const saved = read.data?.policy;
  if (saved === undefined) {
    if (!read.isError) return { kind: 'loading' };
    const requestId = read.error instanceof ApiError ? read.error.requestId : undefined;
    return {
      kind: 'error',
      message: READ_ERROR,
      ...(requestId !== undefined && { requestId }),
      onRetry: () => void read.refetch(),
    };
  }
  if (!mayUpdate) return { kind: 'read', policy: saved };
  return {
    kind: 'edit',
    policy: picked ?? saved,
    saved,
    saving: save.isPending,
    ...(fieldError !== undefined && { fieldError }),
    ...(formError !== undefined && { formError }),
    onChange: (policy) => {
      setPicked(policy);
      setFieldError(undefined);
      setFormError(undefined);
    },
    onSave: () => {
      if (picked === undefined) return;
      setFieldError(undefined);
      setFormError(undefined);
      save.mutate(
        { policy: picked },
        {
          onSuccess: () => {
            setPicked(undefined);
            toast.show({ tone: 'ok', title: 'Saved' });
          },
          onError: (e) => {
            const { fields } = fieldErrorsFromProblem(e, { '/policy': 'policy' });
            if (fields.policy !== undefined) {
              setFieldError(fields.policy);
              return;
            }
            setFormError({
              title: e instanceof ApiError && e.status >= 500 ? e.title : 'Something went wrong. Try again.',
              ...(e instanceof ApiError && e.requestId !== undefined && { requestId: e.requestId }),
            });
          },
        },
      );
    },
  };
}
