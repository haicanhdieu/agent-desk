import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  CreateEnvSecretRequest,
  CreateEnvVarRequest,
  GATEWAY_ENV_NAME,
  GATEWAY_ENV_NAME_MESSAGE,
  NEW_DESTINATION_VALUE_HELP,
  type ExposedSecretPolicy,
  UpdateEnvSecretRequest,
  UpdateEnvVarRequest,
} from '@agentdesk/contracts';
import { Banner, Button, Dialog, Field, Icon, InlineStatus, LabelChip, PasswordInput, Skeleton, TextInput } from '@/ds';
import { Pagination, type PaginationProps } from './Pagination';
import {
  draftOf,
  emptySecretModeDraft,
  gatewayOf,
  SECRET_MODE_LABEL,
  secretChangeNeedsValue,
  SecretModeFields,
  validateSecretMode,
  type GatewaySpec,
  type SecretMode,
  type SecretModeDraft,
  type SecretModeErrors,
} from './SecretModeFields';
import styles from './EnvEntryList.module.css';

export interface EnvEntryRow {
  name: string;
  /** Plain rows only. A secret row never carries a value. */
  value?: string;
  /** Secret rows only, e.g. "Set 2 days ago by kim-hale". */
  meta?: string;
  /** Secret rows only: how runs get it. Every secret saved before the upgrade is `exposed`. */
  mode?: SecretMode;
  /** Secret rows only, set when `mode` is `gateway`. */
  gateway?: GatewaySpec | null;
}

export type { ExposedSecretPolicy };

/** The project secret-policy read, for the caller: `loading` and `error` keep Exposed disabled. */
export type SecretPolicyState = { policy: ExposedSecretPolicy; canAddExposed: boolean } | 'loading' | 'error';

/** A secret's mode and gateway, sent only when they change (and on create). */
export interface SecretSetting {
  mode: SecretMode;
  gateway?: GatewaySpec;
}

export interface EnvSaveError {
  /** `mode` comes from the problem pointer `/mode` (the org policy refused Exposed). */
  field?: { name?: string; value?: string; mode?: string };
  banner?: { title: string; detail?: string; requestId?: string };
  /** The entry was removed meanwhile. */
  gone?: boolean;
}

export type EnvSaveResult = Promise<EnvSaveError | null>;

export interface EnvEntryListProps {
  kind: 'variable' | 'secret';
  entries: EnvEntryRow[];
  total?: number;
  loading?: boolean;
  loadError?: { message: string; requestId?: string };
  onRetry?(): void;
  canWrite: boolean;
  pagination?: PaginationProps;
  /** Secrets also send `mode` and, for Gateway, `gateway`. */
  onCreate?(input: { name: string; value: string } & Partial<SecretSetting>): EnvSaveResult;
  /** A secret edit may leave `value` empty (not sent) when only a narrowing setting change is saved. */
  onUpdate?(name: string, value: string, setting?: SecretSetting): EnvSaveResult;
  onRemove?(name: string): EnvSaveResult;
  /** Secret lists only. Undefined counts as `loading`: Exposed is never enabled without the read. */
  secretPolicy?: SecretPolicyState;
  /** Seeds story states only. `draft` presets the secret form's mode fields, `value` its value. */
  initial?: {
    adding?: boolean;
    editing?: string;
    saving?: boolean;
    removing?: string;
    draft?: Partial<SecretModeDraft>;
    value?: string;
  };
}

const GONE = 'This entry no longer exists. Reload the list.';
const FORBIDDEN = 'Exposed secrets are turned off for this organization.';

/** Whether the Exposed card is pickable, and the reason under it when not. */
function exposedDisabledFor(
  policy: SecretPolicyState | undefined,
  saved: SecretMode | undefined,
): { reason?: string } | undefined {
  if (policy === undefined || policy === 'loading') return saved === 'exposed' ? undefined : {};
  if (policy === 'error')
    return saved === 'exposed' ? undefined : { reason: "Couldn't check whether exposed secrets are allowed." };
  if (policy.policy === 'forbidden') return { reason: FORBIDDEN };
  if (policy.canAddExposed || saved === 'exposed') return undefined;
  return policy.policy === 'owner_only' ? { reason: 'Only an organization owner can add an exposed secret.' } : {};
}

const isForbidden = (policy: SecretPolicyState | undefined) =>
  typeof policy === 'object' && policy.policy === 'forbidden';

const copy = {
  variable: {
    label: 'Environment variables',
    noun: 'variable',
    nouns: 'variables',
    add: 'Add variable',
    remove: 'Remove variable',
    empty: 'No environment variables yet. Add one to pass a setting to every run.',
    loading: 'Loading variables',
  },
  secret: {
    label: 'Secrets',
    noun: 'secret',
    nouns: 'secrets',
    add: 'Add secret',
    remove: 'Remove secret',
    empty: 'No secrets yet. Add one for the tokens and passwords your setup or agent needs.',
    loading: 'Loading secrets',
  },
} as const;

type FieldErrors = { name?: string; value?: string } & SecretModeErrors;

function validate(
  kind: EnvEntryListProps['kind'],
  mode: 'add' | 'edit',
  name: string,
  value: string,
  setting?: SecretSetting,
): FieldErrors | null {
  const schema =
    mode === 'add'
      ? kind === 'secret'
        ? CreateEnvSecretRequest
        : CreateEnvVarRequest
      : kind === 'secret'
        ? UpdateEnvSecretRequest
        : UpdateEnvVarRequest;
  const result = schema.safeParse(mode === 'add' ? { name, value, ...setting } : { value });
  if (result.success) return null;
  const errors: FieldErrors = {};
  for (const issue of result.error.issues) {
    const key = issue.path[0];
    if (key === 'name' || key === 'value') errors[key] ??= issue.message;
  }
  return errors;
}

function RequestId({ id }: { id: string }) {
  return <span className={styles.reqId}>Request ID {id}</span>;
}

/** Mounted only while open, so a typed secret starts empty on every open and is dropped on unmount. */
function EntryForm({
  kind,
  mode,
  entryName,
  saved,
  secretPolicy,
  initialValue,
  initialDraft,
  initialSaving,
  onSubmit,
  onCancel,
}: {
  kind: EnvEntryListProps['kind'];
  mode: 'add' | 'edit';
  entryName?: string;
  /** The saved secret being edited. */
  saved?: EnvEntryRow;
  secretPolicy?: SecretPolicyState;
  initialValue: string;
  initialDraft?: Partial<SecretModeDraft>;
  initialSaving?: boolean;
  onSubmit(name: string, value: string, setting?: SecretSetting): EnvSaveResult;
  onCancel(): void;
}) {
  const c = copy[kind];
  const savedMode = saved?.mode;
  // Under Forbidden a saved Exposed secret must move: no mode is preselected.
  const forbiddenExposed = mode === 'edit' && savedMode === 'exposed' && isForbidden(secretPolicy);
  const [name, setName] = useState('');
  const [value, setValue] = useState(initialValue);
  const [draft, setDraft] = useState<SecretModeDraft>(() => ({
    ...(mode === 'edit' ? draftOf(forbiddenExposed ? undefined : savedMode, saved?.gateway) : emptySecretModeDraft),
    ...initialDraft,
  }));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [banner, setBanner] = useState<EnvSaveError['banner']>();
  const [gone, setGone] = useState(false);
  const [pending, setPending] = useState(initialSaving ?? false);
  const inflight = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const focusInvalid = useRef(false);
  const fixedNameId = useId();
  const secret = kind === 'secret';
  const replace = secret && mode === 'edit';
  const setting: SecretSetting | undefined =
    secret && draft.mode
      ? { mode: draft.mode, ...(draft.mode === 'gateway' ? { gateway: gatewayOf(draft) } : {}) }
      : undefined;
  // Compared with what the untouched form would send, not the saved JSON: the API accepts shapes the form writes
  // differently (method order, an empty prefix, padded text), and those are not a change the person made.
  const untouched = saved?.gateway ? gatewayOf(draftOf(savedMode, saved.gateway)) : undefined;
  const settingChanged =
    replace &&
    (setting?.mode !== savedMode ||
      (setting?.mode === 'gateway' && JSON.stringify(setting.gateway) !== JSON.stringify(untouched)));
  const needsValue =
    replace &&
    settingChanged &&
    setting !== undefined &&
    savedMode !== undefined &&
    secretChangeNeedsValue(
      { mode: savedMode, gateway: saved?.gateway ?? null },
      { mode: setting.mode, gateway: setting.gateway ?? null },
    );
  // Nothing to save yet: no new value and the setting is as saved.
  const blockedBlank = replace && value === '' && !settingChanged;

  useEffect(() => {
    formRef.current?.querySelector('input')?.focus();
  }, []);

  // After a failed submit (not a server error), focus the first invalid field in form order.
  useEffect(() => {
    if (!focusInvalid.current) return;
    focusInvalid.current = false;
    // `data-invalid` marks the fixed Name of an edit, which has no input.
    const invalid = '[data-invalid="true"], input[aria-invalid="true"]';
    const selector = errors.mode ? `${invalid}, input[type="radio"]:not(:disabled)` : invalid;
    formRef.current?.querySelector<HTMLElement>(selector)?.focus();
  }, [errors]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (inflight.current || blockedBlank) return;
    const skipValue = replace && value === '' && !needsValue;
    const invalid = {
      ...(skipValue ? null : validate(kind, mode, name, value, setting)),
      ...(secret ? validateSecretMode(draft) : null),
      // A saved name is in the URL, not the request body, so the request schema cannot check it.
      ...(replace && draft.mode === 'gateway' && !GATEWAY_ENV_NAME.test(entryName ?? '')
        ? { name: GATEWAY_ENV_NAME_MESSAGE }
        : null),
      ...(needsValue && value === '' ? { value: 'Enter a value.' } : null),
    };
    setBanner(undefined);
    setGone(false);
    if (Object.keys(invalid).length > 0) {
      focusInvalid.current = true;
      setErrors(invalid);
      return;
    }
    setErrors({});
    inflight.current = true;
    setPending(true);
    let result: EnvSaveError | null;
    try {
      result = await onSubmit(name, value, replace && !settingChanged ? undefined : setting);
    } catch {
      result = { banner: { title: 'Something went wrong. Try again.' } };
    }
    if (result === null) return;
    inflight.current = false;
    setPending(false);
    // The value field is cleared after a failed save; the rest of the input is kept.
    if (secret) setValue('');
    setErrors(result.field ?? {});
    setBanner(result.banner);
    setGone(result.gone === true);
  };

  const groupLabel = mode === 'add' ? c.add : `Edit ${entryName}`;
  const valueLabel = replace ? 'New value' : 'Value';
  const valueHelp = needsValue ? NEW_DESTINATION_VALUE_HELP : secret ? 'At least 6 characters.' : undefined;
  const valueField = (
    <Field label={valueLabel} help={valueHelp} error={errors.value}>
      {({ id, describedBy, invalid }) =>
        secret ? (
          <PasswordInput
            id={id}
            className={styles.mono}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            revealLabel="Show value"
            hideLabel="Hide value"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        ) : (
          <TextInput
            id={id}
            mono
            aria-describedby={describedBy}
            aria-invalid={invalid}
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        )
      }
    </Field>
  );

  return (
    <div className={styles.form} role="group" aria-label={groupLabel} aria-busy={pending || undefined}>
      <form
        ref={formRef}
        className={styles.formInner}
        noValidate
        onSubmit={(e) => void submit(e)}
        onKeyDown={(e) => {
          if (e.key !== 'Escape' || pending) return;
          e.preventDefault();
          onCancel();
        }}
      >
        {banner && (
          <Banner tone="err" icon={<Icon name="warning" size={16} />} title={banner.title} live="assertive">
            {banner.detail}
            {banner.requestId && <RequestId id={banner.requestId} />}
          </Banner>
        )}
        {gone && (
          <Banner tone="err" icon={<Icon name="warning" size={16} />} live="assertive">
            {GONE}
          </Banner>
        )}
        <div className={styles.fields}>
          {mode === 'add' ? (
            <Field
              label="Name"
              help={secret && draft.mode === 'gateway' ? 'Capital letters, digits and _ for Gateway.' : undefined}
              error={errors.name}
            >
              {({ id, describedBy, invalid }) => (
                <TextInput
                  id={id}
                  mono
                  aria-describedby={describedBy}
                  aria-invalid={invalid}
                  autoComplete="off"
                  spellCheck={false}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              )}
            </Field>
          ) : (
            <div
              className={styles.fixedName}
              {...(errors.name && {
                role: 'group',
                tabIndex: -1,
                'data-invalid': true,
                'aria-labelledby': `${fixedNameId}-label`,
                'aria-describedby': `${fixedNameId}-error`,
              })}
            >
              <span id={`${fixedNameId}-label`} className={styles.fixedLabel}>
                Name
              </span>
              <span className={`${styles.name} mono`} title={entryName}>
                {entryName}
              </span>
              {errors.name && (
                <span id={`${fixedNameId}-error`} className={styles.error}>
                  {errors.name}
                </span>
              )}
            </div>
          )}
          {valueField}
        </div>
        {secret && (
          <SecretModeFields
            value={draft}
            onChange={setDraft}
            name={entryName ?? name}
            exposedDisabled={exposedDisabledFor(secretPolicy, mode === 'edit' ? savedMode : undefined)}
            help={forbiddenExposed ? `${FORBIDDEN} Pick Gateway or Setup only.` : undefined}
            errors={errors}
          />
        )}
        <div className={styles.actions}>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={pending || blockedBlank}>
            {pending ? 'Saving…' : mode === 'add' ? c.add : 'Save'}
          </Button>
        </div>
      </form>
    </div>
  );
}

/** A secret row's mode label, its first gateway host (+N, the full list in the title and sr text), and "Turned off" for an Exposed secret under Forbidden. */
function SecretModeLabel({ entry, forbidden }: { entry: EnvEntryRow; forbidden: boolean }) {
  const hosts = entry.mode === 'gateway' ? (entry.gateway?.hosts ?? []) : [];
  const more = hosts.length - 1;
  return (
    <>
      <LabelChip name={entry.mode ? SECRET_MODE_LABEL[entry.mode] : ''} />
      {hosts.length > 0 && (
        <span className={`${styles.hosts} mono`} title={hosts.join(', ')}>
          <span aria-hidden="true">
            {hosts[0]}
            {more > 0 && ` +${more}`}
          </span>
          <span className="sr-only">Hosts: {hosts.join(', ')}</span>
        </span>
      )}
      {forbidden && entry.mode === 'exposed' && (
        <InlineStatus tone="err" icon={<Icon name="warning" size={14} />}>
          Turned off
        </InlineStatus>
      )}
    </>
  );
}

type Mode = { type: 'none' } | { type: 'add' } | { type: 'edit'; name: string };
type FocusTarget = { type: 'add' } | { type: 'row'; name: string };

export function EnvEntryList({
  kind,
  entries,
  total,
  loading,
  loadError,
  onRetry,
  canWrite,
  pagination,
  onCreate,
  onUpdate,
  onRemove,
  secretPolicy,
  initial,
}: EnvEntryListProps) {
  const c = copy[kind];
  const [mode, setMode] = useState<Mode>(
    initial?.adding ? { type: 'add' } : initial?.editing ? { type: 'edit', name: initial.editing } : { type: 'none' },
  );
  const [removing, setRemoving] = useState<string | undefined>(initial?.removing);
  const [removePending, setRemovePending] = useState(initial?.removing !== undefined && initial.saving === true);
  // The entry whose save answered "gone": its form stays open after the refreshed list drops the row.
  const [goneName, setGoneName] = useState<string | undefined>();
  const [removeError, setRemoveError] = useState<EnvSaveError | null>(null);
  // A new object per request, so asking for the same target twice still runs the effect.
  const [focus, setFocus] = useState<FocusTarget | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const removeInflight = useRef(false);

  useEffect(() => {
    if (!focus) return;
    const root = rootRef.current;
    const target =
      focus.type === 'add'
        ? root?.querySelector<HTMLElement>('[data-env-add]')
        : [...(root?.querySelectorAll<HTMLElement>('[data-env-row-action]') ?? [])].find(
            (el) => el.dataset.envRowAction === focus.name,
          );
    // The entry may be gone (removed, or on another page now): the Add button is the fallback.
    (target ?? root?.querySelector<HTMLElement>('[data-env-add]'))?.focus();
  }, [focus]);

  const failed = loadError !== undefined;
  const showRows = !loading && !failed;
  const count = total ?? entries.length;
  const keepGone = mode.type === 'edit' && mode.name === goneName && !entries.some((e) => e.name === goneName);
  const rows: EnvEntryRow[] = keepGone && goneName !== undefined ? [...entries, { name: goneName }] : entries;
  const showPagination = pagination !== undefined && showRows && entries.length > 0;
  const adding = mode.type === 'add';

  const closeForm = (to: FocusTarget) => {
    setMode({ type: 'none' });
    setGoneName(undefined);
    setFocus({ ...to });
  };

  const confirmRemove = async () => {
    if (removing === undefined || removeInflight.current) return;
    removeInflight.current = true;
    setRemovePending(true);
    let result: EnvSaveError | null;
    try {
      result = (await onRemove?.(removing)) ?? null;
    } catch {
      result = { banner: { title: 'Something went wrong. Try again.' } };
    }
    removeInflight.current = false;
    setRemovePending(false);
    if (result === null) {
      setRemoving(undefined);
      setRemoveError(null);
      setFocus({ type: 'add' });
    } else {
      setRemoveError(result);
    }
  };

  const closeRemove = () => {
    if (removePending) return;
    setRemoving(undefined);
    setRemoveError(null);
  };

  return (
    <div ref={rootRef} className={styles.root}>
      <div className={styles.header}>
        {showRows && count > 0 && (
          <span className={styles.count}>
            {count} {count === 1 ? c.noun : c.nouns}
          </span>
        )}
        <span className={styles.grow} />
        {canWrite && showRows && (
          <Button
            size="sm"
            icon="plus"
            data-env-add=""
            aria-expanded={adding}
            onClick={() => {
              setGoneName(undefined);
              setMode({ type: 'add' });
            }}
          >
            {c.add}
          </Button>
        )}
      </div>

      {loading && (
        <div role="status" aria-busy="true" className={styles.loading}>
          <span className="sr-only">{c.loading}</span>
          <Skeleton variant="text" lines={3} />
        </div>
      )}

      {failed && (
        <Banner
          tone="err"
          icon={<Icon name="warning" size={16} />}
          live="assertive"
          actions={
            <Button size="sm" onClick={onRetry}>
              Retry
            </Button>
          }
        >
          {loadError.message}
          {loadError.requestId && <RequestId id={loadError.requestId} />}
        </Banner>
      )}

      {showRows && rows.length === 0 && !adding && <p className={styles.empty}>{c.empty}</p>}

      {showRows && rows.length > 0 && (
        <ul className={styles.list} aria-label={c.label}>
          {rows.map((entry) => {
            const editing = mode.type === 'edit' && mode.name === entry.name;
            return (
              <li key={entry.name} className={styles.row}>
                {editing ? (
                  <EntryForm
                    kind={kind}
                    mode="edit"
                    entryName={entry.name}
                    saved={entry}
                    secretPolicy={secretPolicy}
                    initialValue={kind === 'variable' ? (entry.value ?? '') : (initial?.value ?? '')}
                    initialDraft={initial?.draft}
                    initialSaving={initial?.saving}
                    onSubmit={async (_n, value, setting) => {
                      const result =
                        (await (setting ? onUpdate?.(entry.name, value, setting) : onUpdate?.(entry.name, value))) ??
                        null;
                      if (result?.gone) setGoneName(entry.name);
                      if (result === null) closeForm({ type: 'row', name: entry.name });
                      return result;
                    }}
                    onCancel={() => closeForm({ type: 'row', name: entry.name })}
                  />
                ) : (
                  <>
                    <span className={`${styles.name} mono`} title={entry.name}>
                      {entry.name}
                    </span>
                    {kind === 'variable' ? (
                      entry.value ? (
                        <span className={`${styles.value} mono`} title={entry.value}>
                          {entry.value}
                        </span>
                      ) : (
                        <span className={styles.faint}>Empty</span>
                      )
                    ) : (
                      <span className={styles.secretInfo}>
                        <Icon name="key" size={14} />
                        <span aria-hidden="true" className={styles.mask}>
                          ••••••••
                        </span>
                        <span className="sr-only">Value hidden</span>
                        {entry.mode && <SecretModeLabel entry={entry} forbidden={isForbidden(secretPolicy)} />}
                        {entry.meta && <span className={styles.faint}>{entry.meta}</span>}
                      </span>
                    )}
                    {canWrite && (
                      <span className={styles.rowActions}>
                        <Button
                          variant="ghost"
                          size="sm"
                          data-env-row-action={entry.name}
                          aria-label={`Edit ${entry.name}`}
                          onClick={() => {
                            setGoneName(undefined);
                            setMode({ type: 'edit', name: entry.name });
                          }}
                        >
                          Edit
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`Remove ${entry.name}`}
                          onClick={() => setRemoving(entry.name)}
                        >
                          Remove
                        </Button>
                      </span>
                    )}
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {canWrite && adding && (
        <EntryForm
          kind={kind}
          mode="add"
          secretPolicy={secretPolicy}
          initialValue={initial?.value ?? ''}
          initialDraft={initial?.draft}
          initialSaving={initial?.saving}
          onSubmit={async (name, value, setting) => {
            const result = (await onCreate?.({ name, value, ...setting })) ?? null;
            if (result === null) closeForm({ type: 'add' });
            return result;
          }}
          onCancel={() => closeForm({ type: 'add' })}
        />
      )}

      {showPagination && <Pagination {...pagination} />}

      <Dialog
        open={removing !== undefined}
        title={`Remove ${removing ?? ''}?`}
        onClose={closeRemove}
        footer={
          <>
            <Button variant="ghost" onClick={closeRemove} disabled={removePending}>
              Keep
            </Button>
            <Button variant="solid-danger" icon="trash" disabled={removePending} onClick={() => void confirmRemove()}>
              {c.remove}
            </Button>
          </>
        }
      >
        <p className={styles.confirmText}>Runs that start after this do not get it. Running runs keep it.</p>
        {removeError && (
          <Banner
            tone="err"
            icon={<Icon name="warning" size={16} />}
            title={removeError.banner?.title}
            live="assertive"
          >
            {removeError.gone ? GONE : removeError.banner?.detail}
            {removeError.banner?.requestId && <RequestId id={removeError.banner.requestId} />}
          </Banner>
        )}
      </Dialog>
    </div>
  );
}
