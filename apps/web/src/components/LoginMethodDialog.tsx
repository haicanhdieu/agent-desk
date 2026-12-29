import { useId, useState, type ReactNode } from 'react';
import { Banner, Button, Dialog, Field, Icon, Skeleton, TextInput } from '@/ds';
import { ConnectField } from '@/components/ConnectPane';
import { GuideDialog } from './GuideDialog';
import { GuideLink } from './GuideLink';
import { LoginPluginPicker } from '@/components/LoginPluginPicker';
import { SetupGuidance } from '@/components/SetupGuidance';
import { callbackUrlOf, type LoginMethodView, type LoginPluginView } from '@/features/platform/loginMethodViews';
import styles from './LoginMethodDialog.module.css';

/** A login plugin as the form takes it: with its setup guide, when it has one. */
export type GuidedLoginPluginView = LoginPluginView & { guide?: string };

export type LoginPluginsState =
  | { kind: 'loading' }
  | { kind: 'error'; onRetry: () => void; requestId?: string }
  | { kind: 'ready'; plugins: GuidedLoginPluginView[] };

/** What the form sends: secrets are only the keys the person typed or replaced. */
export interface LoginMethodSubmit {
  pluginId: string;
  slug: string;
  name: string;
  fields: Record<string, string>;
}

export interface LoginMethodDialogProps {
  plugins: LoginPluginsState;
  /** `add` picks a plugin first; `edit` opens the fields of the method, slug fixed. */
  mode: 'add' | 'edit';
  method?: LoginMethodView;
  /** `dialog` on the admin page; `embedded` inside the first-run setup panel (no modal, no Cancel). */
  variant?: 'dialog' | 'embedded';
  /** The request is in flight: fields are read only and the form cannot be closed. */
  saving: boolean;
  /** The server's message by field key (`name`, `slug` or a plugin field). */
  fieldErrors: Record<string, string>;
  /** The request failed as a whole; `requestId` is the support reference, when sent. */
  formError: { title: string; requestId: string | null } | null;
  onSubmit: (value: LoginMethodSubmit) => void;
  onClose: () => void;
  /** The primary button on the fields step. Defaults to the mode's words. */
  submitLabel?: string;
  /** Stories only: the plugin the form opens on (and, with `step`, the step). */
  initialPluginId?: string;
  initialStep?: 'pick' | 'fields';
  /** Stories only: text typed already. Secret fields never take a starting value. */
  initialValues?: { name?: string; slug?: string; fields?: Record<string, string> };
}

const noop = () => undefined;

/**
 * Adds or edits a login method: step 1 picks a plugin, step 2 shows its guidance and fields. The plugin's declared
 * fields drive the form, so no provider is named here. A stored secret is never shown; "Replace" opens an empty field.
 */
export function LoginMethodDialog(props: LoginMethodDialogProps) {
  // The body mounts per opening, so every opening starts on its first step with empty secrets.
  return <LoginMethodBody {...props} />;
}

function LoginMethodBody({
  plugins,
  mode,
  method,
  variant = 'dialog',
  saving,
  fieldErrors,
  formError,
  onSubmit,
  onClose,
  submitLabel,
  initialPluginId,
  initialStep,
  initialValues,
}: LoginMethodDialogProps) {
  const edit = mode === 'edit';
  const list = plugins.kind === 'ready' ? plugins.plugins : [];
  const [pluginId, setPluginId] = useState<string | null>(method?.pluginId ?? initialPluginId ?? null);
  const [step, setStep] = useState<'pick' | 'fields'>(initialStep ?? (edit ? 'fields' : 'pick'));
  const plugin = list.find((p) => p.id === pluginId);
  const [name, setName] = useState(initialValues?.name ?? method?.name ?? '');
  const [slug, setSlug] = useState(initialValues?.slug ?? method?.slug ?? pluginId ?? '');
  const [values, setValues] = useState<Record<string, string>>({
    ...(method?.config ?? {}),
    ...(initialValues?.fields ?? {}),
  });
  const [replacing, setReplacing] = useState<string[]>([]);
  const [localErrors, setLocalErrors] = useState<Record<string, string>>({});
  const [pickError, setPickError] = useState<string | undefined>();
  const [guideOpen, setGuideOpen] = useState(false);
  const titleId = useId();

  const choose = (id: string) => {
    setPluginId(id);
    setSlug(id);
    setPickError(undefined);
  };
  const clearError = (key: string) =>
    setLocalErrors((cur) => Object.fromEntries(Object.entries(cur).filter(([k]) => k !== key)));

  const submit = () => {
    if (saving) return;
    if (step === 'pick') {
      if (pluginId === null) setPickError('Pick a login plugin.');
      else setStep('fields');
      return;
    }
    if (plugin === undefined) return;
    const errors: Record<string, string> = {};
    if (name.trim() === '') errors['name'] = 'Name is required.';
    if (slug.trim() === '') errors['slug'] = 'Slug is required.';
    const sent: Record<string, string> = {};
    for (const f of plugin.fields) {
      const secret = f.type === 'secret' || f.type === 'secret-file';
      const stored = edit && secret && method?.secretsSet.includes(f.key) === true && !replacing.includes(f.key);
      if (stored) continue;
      const value = (values[f.key] ?? '').trim();
      if (value === '' && f.optional !== true) errors[f.key] = `${f.label} is required.`;
      else sent[f.key] = value;
    }
    if (Object.keys(errors).length > 0) {
      setLocalErrors(errors);
      return;
    }
    onSubmit({ pluginId: plugin.id, slug: slug.trim(), name: name.trim(), fields: sent });
  };

  const primary = step === 'pick' ? 'Continue' : (submitLabel ?? (edit ? 'Save changes' : 'Add login method'));
  const busyText = edit ? 'Saving…' : 'Adding…';
  const errorOf = (key: string) => localErrors[key] ?? fieldErrors[key];

  const banner = formError && (
    <Banner tone="err" icon={<Icon name="warning" size={16} />} live="assertive" title={formError.title}>
      {formError.requestId !== null && <span className={styles.request}>Request ID: {formError.requestId}</span>}
    </Banner>
  );

  const pickBody = (() => {
    if (plugins.kind === 'loading') {
      return (
        <div aria-busy="true" role="status" aria-label="Loading login plugins">
          <span aria-hidden="true">
            <Skeleton variant="block" height={44} width="100%" />
          </span>
        </div>
      );
    }
    if (plugins.kind === 'error') {
      return (
        <Banner
          tone="err"
          live="assertive"
          icon={<Icon name="warning" size={16} />}
          title="Could not load login plugins"
          actions={
            <Button size="sm" onClick={plugins.onRetry}>
              Retry
            </Button>
          }
        >
          {plugins.requestId !== undefined && <span className={styles.request}>Request ID: {plugins.requestId}</span>}
        </Banner>
      );
    }
    if (list.length === 0) return <p className={styles.empty}>No login plugins are available.</p>;
    return (
      <LoginPluginPicker
        legend="Login plugin"
        options={list.map((p) => ({ id: p.id, label: p.displayName, logo: p.logo }))}
        value={pluginId}
        onChange={choose}
        autoFocus
        {...(pickError !== undefined && { error: pickError })}
      />
    );
  })();

  const fieldsBody: ReactNode =
    plugin === undefined ? null : (
      <>
        {plugin.guide !== undefined && <GuideLink name={plugin.displayName} onOpen={() => setGuideOpen(true)} />}
        <SetupGuidance
          steps={plugin.guidance.steps}
          callbackUrl={method?.callbackUrl ?? callbackUrlOf(plugin.callbackUrl, slug.trim() || plugin.id)}
          docsUrl={plugin.guidance.docsUrl}
          docsLabel={plugin.guidance.docsLabel}
        />
        <Field
          label="Name"
          help="Shown on the sign-in button."
          {...(errorOf('name') !== undefined && { error: errorOf('name') as string })}
        >
          {({ id, describedBy, invalid }) => (
            <TextInput
              id={id}
              value={name}
              readOnly={saving}
              placeholder={plugin.displayName}
              aria-describedby={describedBy}
              aria-invalid={invalid}
              onChange={(e) => {
                setName(e.target.value);
                clearError('name');
              }}
            />
          )}
        </Field>
        <Field
          label="Slug"
          help={
            edit
              ? 'Set when the method was created. It cannot change.'
              : 'Ends the callback URL. It cannot change later.'
          }
          {...(errorOf('slug') !== undefined && { error: errorOf('slug') as string })}
        >
          {({ id, describedBy, invalid }) => (
            <TextInput
              id={id}
              mono
              value={slug}
              readOnly={saving || edit}
              spellCheck={false}
              aria-describedby={describedBy}
              aria-invalid={invalid}
              onChange={(e) => {
                setSlug(e.target.value);
                clearError('slug');
              }}
            />
          )}
        </Field>
        {plugin.fields.map((f) => {
          const secret = f.type === 'secret' || f.type === 'secret-file';
          const stored = edit && secret && method?.secretsSet.includes(f.key) === true && !replacing.includes(f.key);
          const error = errorOf(f.key);
          if (stored) {
            return (
              <Field key={f.key} label={f.label} labelAs="span" help="Stored encrypted. Leave it to keep it.">
                {() => (
                  <span className={styles.stored}>
                    <span className={styles.storedText}>Stored</span>
                    <Button
                      size="sm"
                      disabled={saving}
                      aria-label={`Replace ${f.label}`}
                      onClick={() => setReplacing((cur) => [...cur, f.key])}
                    >
                      Replace
                    </Button>
                  </span>
                )}
              </Field>
            );
          }
          return (
            <ConnectField
              key={f.key}
              field={f}
              value={values[f.key] ?? ''}
              link={undefined}
              error={error}
              readOnly={saving}
              onChange={(v) => {
                setValues((cur) => ({ ...cur, [f.key]: v }));
                clearError(f.key);
              }}
            />
          );
        })}
      </>
    );

  const title = edit ? 'Edit login method' : variant === 'embedded' ? 'Set up login method' : 'Add login method';
  const form = (
    <form
      noValidate
      className={styles.body}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {banner}
      {step === 'pick' ? pickBody : fieldsBody}
    </form>
  );
  const buttons = (
    <>
      {step === 'fields' && !edit && (
        <Button variant="ghost" disabled={saving} onClick={() => setStep('pick')}>
          Back
        </Button>
      )}
      {variant === 'dialog' && (
        <Button variant="ghost" disabled={saving} onClick={onClose}>
          Cancel
        </Button>
      )}
      <Button
        variant="primary"
        disabled={saving || (step === 'pick' && plugins.kind !== 'ready')}
        aria-busy={saving || undefined}
        onClick={submit}
      >
        {saving ? busyText : primary}
      </Button>
    </>
  );

  // A sibling of the form's own dialog, never inside it. The guide's redirect URL takes the slug on screen.
  const guideDialog = guideOpen && plugin?.guide !== undefined && (
    <GuideDialog
      name={plugin.displayName}
      guide={plugin.guide.replaceAll('<slug>', () => slug.trim() || plugin.id)}
      onClose={() => setGuideOpen(false)}
    />
  );

  if (variant === 'embedded') {
    return (
      <>
        <section className={styles.embedded} aria-labelledby={titleId}>
          <h2 id={titleId} className={styles.embeddedTitle}>
            {title}
          </h2>
          {form}
          <div className={styles.embeddedFooter}>{buttons}</div>
        </section>
        {guideDialog}
      </>
    );
  }
  return (
    <>
      {/* While the guide is open, Escape is the guide's: it must not close this dialog and lose what was typed. */}
      <Dialog open title={title} width={540} onClose={saving || guideOpen ? noop : onClose} footer={buttons}>
        {form}
      </Dialog>
      {guideDialog}
    </>
  );
}
