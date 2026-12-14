import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { LoginPluginDto } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { createFileRoute } from '@tanstack/react-router';
import { toastFromError } from '@/app/boundaries';
import { useNow } from '@/app/useNow';
import type { LoginMethodDialogProps, LoginMethodSubmit } from '@/components/LoginMethodDialog';
import { useToast } from '@/ds';
import {
  loginMethodsQuery,
  loginPluginsQuery,
  splitFields,
  toLoginMethodRow,
  toLoginPluginView,
  useCreateLoginMethod,
  useRemoveLoginMethod,
  useUpdateLoginMethod,
} from '@/features/platform/loginMethods';
import type { LoginMethodView } from '@/features/platform/loginMethodViews';
import { PlatformLoginMethods, type PlatformLoginMethodsProps } from '@/screens/PlatformLoginMethods';

// Who may open the platform area. The shell has already refused anyone who is not a platform admin; a 403 from the
// list (rights lost since) shows the same forbidden state. UI only: the API is the authority.
export const Route = createFileRoute('/platform/login-methods')({
  staticData: { chrome: { mode: 'standard', scope: 'platform', item: 'platformLoginMethods' } },
  component: PlatformLoginMethodsPage,
});

const NAME_TAKEN = 'A login method with this name already exists.';

type DialogState = { mode: 'add' } | { mode: 'edit'; row: LoginMethodView };
type Notice = NonNullable<PlatformLoginMethodsProps['notice']>;
type FormError = LoginMethodDialogProps['formError'];

const requestIdOf = (e: unknown): string | null => (e instanceof ApiError ? (e.requestId ?? null) : null);

/** The field a problem+json pointer names: `/name`, `/slug`, `/config/<key>` or `/secrets/<key>`. */
function fieldOfPointer(pointer: string): string | undefined {
  const parts = pointer.split('/').filter(Boolean);
  if (parts.length === 1 && (parts[0] === 'name' || parts[0] === 'slug')) return parts[0];
  if (parts.length === 2 && (parts[0] === 'config' || parts[0] === 'secrets')) return parts[1];
  return undefined;
}

/** What a failed save shows: the server's message under the named field, else a banner with the request id. */
function saveFailure(e: unknown): { fieldErrors: Record<string, string>; formError: FormError } {
  const fieldErrors: Record<string, string> = {};
  if (e instanceof ApiError) {
    for (const err of e.errors ?? []) {
      const field = fieldOfPointer(err.pointer);
      if (field === undefined) continue;
      fieldErrors[field] ??= field === 'name' && e.status === 409 ? NAME_TAKEN : err.detail;
    }
    if (Object.keys(fieldErrors).length > 0) return { fieldErrors, formError: null };
    return { fieldErrors, formError: { title: e.title, requestId: requestIdOf(e) } };
  }
  return { fieldErrors, formError: { title: 'Something went wrong. Try again.', requestId: null } };
}

const noticeOf = (e: unknown): Notice => ({
  title: e instanceof ApiError ? e.title : 'Something went wrong',
  ...(e instanceof ApiError && e.detail !== undefined && { detail: e.detail }),
  ...(requestIdOf(e) !== null && { requestId: requestIdOf(e) as string }),
});

/** The only 409 a disable or a remove gets is the last-enabled-method guard: name the method and the rule. */
const refusalOf = (e: unknown, verb: 'enable' | 'disable' | 'remove', name: string): Notice =>
  e instanceof ApiError && e.status === 409
    ? {
        title: `Could not ${verb} ${name}`,
        detail: 'It is the last enabled method. Enable another one first.',
        ...(requestIdOf(e) !== null && { requestId: requestIdOf(e) as string }),
      }
    : noticeOf(e);

function PlatformLoginMethodsPage() {
  const toast = useToast();
  const now = useNow();
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [removing, setRemoving] = useState<LoginMethodView | null>(null);
  const [notice, setNotice] = useState<Notice | undefined>();
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<FormError>(null);

  const list = useQuery(loginMethodsQuery());
  // The Type column and the dialog both need the plugins; a list that failed (403) has no use for them.
  const plugins = useQuery({ ...loginPluginsQuery(), enabled: list.isSuccess });
  const create = useCreateLoginMethod();
  const update = useUpdateLoginMethod();
  const remove = useRemoveLoginMethod();

  const pluginDtos: LoginPluginDto[] = plugins.data ?? [];
  const pluginViews = pluginDtos.map(toLoginPluginView);

  const busyId = remove.isPending
    ? remove.variables.id
    : update.isPending && update.variables.body.enabled !== undefined
      ? update.variables.id
      : undefined;

  let view: PlatformLoginMethodsProps['view'];
  if (list.error instanceof ApiError && list.error.status === 403) {
    view = { kind: 'forbidden' };
  } else if (list.isError) {
    const failure = list.error;
    view = {
      kind: 'error',
      title: failure instanceof ApiError ? failure.title : 'Something went wrong',
      ...(requestIdOf(failure) !== null && { requestId: requestIdOf(failure) as string }),
      onRetry: () => void list.refetch(),
    };
  } else if (list.data === undefined) {
    view = { kind: 'loading' };
  } else {
    view = {
      kind: 'ready',
      rows: list.data.items.map((dto) => toLoginMethodRow(dto, now)),
      ...(busyId !== undefined && { busyId }),
    };
  }

  const openDialog = (state: DialogState) => {
    setFieldErrors({});
    setFormError(null);
    setNotice(undefined);
    setDialog(state);
  };

  const pluginsState: LoginMethodDialogProps['plugins'] = plugins.isError
    ? {
        kind: 'error',
        onRetry: () => void plugins.refetch(),
        ...(requestIdOf(plugins.error) !== null && { requestId: requestIdOf(plugins.error) as string }),
      }
    : plugins.data === undefined
      ? { kind: 'loading' }
      : { kind: 'ready', plugins: pluginViews };

  const onSubmit = async (state: DialogState, value: LoginMethodSubmit) => {
    const plugin = pluginDtos.find((p) => p.id === value.pluginId);
    if (plugin === undefined || create.isPending || update.isPending) return;
    const { config, secrets } = splitFields(plugin, value.fields);
    setFieldErrors({});
    setFormError(null);
    try {
      if (state.mode === 'add') {
        await create.mutateAsync({ pluginId: plugin.id, slug: value.slug, name: value.name, config, secrets });
        toast.show({ tone: 'ok', title: 'Login method added' });
      } else {
        // A secret left blank is not sent, so the stored one stays.
        const sentSecrets = Object.fromEntries(Object.entries(secrets).filter(([, v]) => v !== ''));
        await update.mutateAsync({
          id: state.row.id,
          body: { name: value.name, config, ...(Object.keys(sentSecrets).length > 0 && { secrets: sentSecrets }) },
        });
        toast.show({ tone: 'ok', title: 'Login method saved' });
      }
      setDialog(null);
    } catch (e) {
      const failure = saveFailure(e);
      setFieldErrors(failure.fieldErrors);
      setFormError(failure.formError);
    }
  };

  const onToggle = async (row: LoginMethodView) => {
    if (update.isPending) return;
    setNotice(undefined);
    try {
      await update.mutateAsync({ id: row.id, body: { enabled: !row.enabled } });
    } catch (e) {
      setNotice(refusalOf(e, row.enabled ? 'disable' : 'enable', row.name));
    }
  };

  const onConfirmRemove = async () => {
    if (removing === null || remove.isPending) return;
    const row = removing;
    try {
      await remove.mutateAsync({ id: row.id });
      toast.show({ tone: 'ok', title: 'Login method removed' });
    } catch (e) {
      // A refusal (the last enabled method) shows above the list; anything else also toasts.
      if (e instanceof ApiError && e.status === 409) setNotice(refusalOf(e, 'remove', row.name));
      else toast.show(toastFromError(e));
    }
    setRemoving(null);
  };

  const saving = create.isPending || update.isPending;
  const dialogProps: PlatformLoginMethodsProps['dialog'] =
    dialog === null
      ? undefined
      : {
          plugins: pluginsState,
          mode: dialog.mode,
          ...(dialog.mode === 'edit' && { method: dialog.row }),
          saving,
          fieldErrors,
          formError,
          onSubmit: (value) => void onSubmit(dialog, value),
          onClose: () => {
            if (!saving) setDialog(null);
          },
        };

  return (
    <PlatformLoginMethods
      view={view}
      plugins={pluginViews}
      onAdd={() => openDialog({ mode: 'add' })}
      onEdit={(row) => openDialog({ mode: 'edit', row })}
      onToggle={(row) => void onToggle(row)}
      onRemove={(row) => {
        setNotice(undefined);
        setRemoving(row);
      }}
      {...(notice && { notice })}
      {...(dialogProps && { dialog: dialogProps })}
      {...(removing && {
        removeConfirm: {
          row: removing,
          busy: remove.isPending,
          onConfirm: () => void onConfirmRemove(),
          onCancel: () => {
            if (!remove.isPending) setRemoving(null);
          },
        },
      })}
    />
  );
}
