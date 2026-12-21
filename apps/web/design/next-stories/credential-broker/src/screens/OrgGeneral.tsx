import { useEffect, useId, useRef } from 'react';
import { Banner, Button, Field, Icon, PrefixInput, RadioCard, Skeleton, TextInput, Toast, ToastRegion } from '@/ds';
import { PageHeader, SettingsSection, SlugChangeConfirm, type ExposedSecretPolicy } from '../components';
import styles from '@/screens/Screens.module.css';
import own from './OrgGeneral.module.css';

interface FieldProps {
  value: string;
  error?: string;
  onChange: (v: string) => void;
}

export interface OrgGeneralProps {
  state: { kind: 'forbidden' } | { kind: 'ready' };
  name: FieldProps;
  slug: FieldProps;
  /** True once the name or URL differs from what is saved. Save stays disabled until then. */
  dirty: boolean;
  saving: boolean;
  formError?: { title: string; requestId?: string };
  onSave: () => void;
  /** The URL-change warning, shown before the slug is saved. */
  slugConfirm?: { from: string; to: string; onConfirm: () => void; onCancel: () => void };
  /** The outcome of the last save, shown as a dismissible toast. */
  notice?: { tone: 'ok'; title: string; onDismiss: () => void };
  /** The Runner secrets section, with its own Save (not the org PATCH). */
  runnerSecrets?: RunnerSecretsSection;
}

/**
 * The org's exposed-secrets setting (`GET/PUT /api/orgs/:orgId/secret-policy`). Undefined: the reader holds no
 * `secret-policy:read` and the section is not shown.
 */
export type RunnerSecretsSection =
  | { kind: 'loading' }
  | { kind: 'error'; message: string; requestId?: string; onRetry: () => void }
  /** `secret-policy:read` only (org admin). */
  | { kind: 'read'; policy: ExposedSecretPolicy }
  /** `secret-policy:update` (org owner). */
  | {
      kind: 'edit';
      /** The picked value; Save stays disabled while it equals `saved`. */
      policy: ExposedSecretPolicy;
      saved: ExposedSecretPolicy;
      saving: boolean;
      /** Problem pointer `/policy`. */
      fieldError?: string;
      formError?: { title: string; requestId?: string };
      onChange: (policy: ExposedSecretPolicy) => void;
      onSave: () => void;
    };

const POLICY: Record<ExposedSecretPolicy, { title: string; description: string }> = {
  allowed: { title: 'Allowed', description: 'Anyone who can edit secrets can add one.' },
  owner_only: {
    title: 'Owner only',
    description: 'Only organization owners can add one or switch a secret to Exposed. Existing ones keep working.',
  },
  forbidden: { title: 'Forbidden', description: 'No run starts on a runner that has one.' },
};
const POLICIES: ExposedSecretPolicy[] = ['allowed', 'owner_only', 'forbidden'];

function RunnerSecrets({ section }: { section: RunnerSecretsSection }) {
  const id = useId();
  if (section.kind === 'loading') {
    return (
      <SettingsSection title="Runner secrets">
        <div role="status" aria-busy="true" className={own.loading}>
          <span className="sr-only">Loading the runner secrets setting</span>
          <Skeleton variant="text" lines={2} />
        </div>
      </SettingsSection>
    );
  }
  if (section.kind === 'error') {
    return (
      <SettingsSection title="Runner secrets">
        <Banner
          tone="err"
          icon={<Icon name="warning" size={16} />}
          live="assertive"
          actions={
            <Button size="sm" onClick={section.onRetry}>
              Retry
            </Button>
          }
        >
          {section.message}
          {section.requestId && <span className={styles.requestId}> Request ID: {section.requestId}</span>}
        </Banner>
      </SettingsSection>
    );
  }
  if (section.kind === 'read') {
    return (
      <SettingsSection title="Runner secrets">
        <div className={own.group}>
          <h3 className={own.legend}>Exposed secrets</h3>
          <p className={own.readValue}>{POLICY[section.policy].title}</p>
          <p className={own.readDesc}>{POLICY[section.policy].description}</p>
          <p className={own.help}>Only an organization owner can change this.</p>
        </div>
      </SettingsSection>
    );
  }
  const errorId = `${id}-error`;
  const helpId = `${id}-help`;
  const forbiddenPicked = section.policy === 'forbidden';
  return (
    <form
      noValidate
      aria-busy={section.saving || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        if (section.policy !== section.saved && !section.saving) section.onSave();
      }}
    >
      <SettingsSection title="Runner secrets">
        {section.formError && (
          <Banner tone="err" icon={<Icon name="warning" size={16} />} title={section.formError.title} live="assertive">
            {section.formError.requestId && (
              <span className={styles.requestId}>Request ID: {section.formError.requestId}</span>
            )}
          </Banner>
        )}
        <fieldset
          className={own.group}
          aria-describedby={
            [forbiddenPicked ? helpId : '', section.fieldError ? errorId : ''].filter(Boolean).join(' ') || undefined
          }
        >
          <legend className={own.legend}>Exposed secrets</legend>
          {POLICIES.map((p) => (
            <RadioCard
              key={p}
              type="radio"
              name="exposed-secrets"
              checked={section.policy === p}
              disabled={section.saving}
              onChange={() => section.onChange(p)}
              title={POLICY[p].title}
              description={POLICY[p].description}
            />
          ))}
          {forbiddenPicked && (
            <p id={helpId} className={own.help}>
              Runs on a runner that still has an exposed secret fail to start, naming the secret.
            </p>
          )}
          {section.fieldError && (
            <span id={errorId} className={own.error}>
              {section.fieldError}
            </span>
          )}
        </fieldset>
        <div className={styles.generalActions}>
          <Button
            type="submit"
            variant="primary"
            disabled={section.policy === section.saved || section.saving}
            aria-busy={section.saving || undefined}
          >
            {section.saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </SettingsSection>
    </form>
  );
}

/** The org's General page: name and URL in one Organization section. Every value is text, never HTML. */
export function OrgGeneral({
  state,
  name,
  slug,
  dirty,
  saving,
  formError,
  onSave,
  slugConfirm,
  notice,
  runnerSecrets,
}: OrgGeneralProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const prefixId = useId();
  const nameError = name.error;
  const slugError = slug.error;
  useEffect(() => {
    if (nameError || slugError) formRef.current?.querySelector<HTMLInputElement>('input[aria-invalid="true"]')?.focus();
  }, [nameError, slugError]);

  const errorBanner = formError && (
    <Banner tone="err" icon={<Icon name="warning" size={18} />} title={formError.title} live="assertive" centered>
      {formError.requestId && <span className={styles.requestId}>Request ID: {formError.requestId}</span>}
    </Banner>
  );

  if (state.kind === 'forbidden') {
    return (
      <main id="main" className={styles.emptyNotice}>
        <div className={styles.emptyNoticeCol}>
          <h1>You don&apos;t have access</h1>
          <p className="muted">Ask an owner of this organization to give you access.</p>
        </div>
      </main>
    );
  }

  return (
    <>
      <main id="main" className={styles.shellMain}>
        <PageHeader title="General" banner={errorBanner} />
        <form
          ref={formRef}
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (dirty && !saving) onSave();
          }}
        >
          <SettingsSection title="Organization">
            <Field label="Name" error={name.error}>
              {({ id, describedBy, invalid }) => (
                <TextInput
                  id={id}
                  autoComplete="off"
                  value={name.value}
                  aria-describedby={describedBy}
                  aria-invalid={invalid}
                  onChange={(e) => name.onChange(e.target.value)}
                />
              )}
            </Field>
            <Field label="URL" help={'Links that use the old URL will show "not found".'} error={slug.error}>
              {({ id, describedBy, invalid }) => (
                <PrefixInput
                  prefix="/o/"
                  prefixId={prefixId}
                  id={id}
                  autoComplete="off"
                  value={slug.value}
                  aria-describedby={[prefixId, describedBy].filter(Boolean).join(' ')}
                  aria-invalid={invalid}
                  onChange={(e) => slug.onChange(e.target.value)}
                />
              )}
            </Field>
            <div className={styles.generalActions}>
              <Button type="submit" variant="primary" disabled={!dirty || saving} aria-busy={saving || undefined}>
                {saving ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </SettingsSection>
        </form>
        {runnerSecrets && <RunnerSecrets section={runnerSecrets} />}
      </main>
      {slugConfirm && <SlugChangeConfirm {...slugConfirm} closing="Share the new link with your members." />}
      {notice && (
        <ToastRegion>
          <Toast tone="ok" role="status" title={notice.title} onDismiss={notice.onDismiss} />
        </ToastRegion>
      )}
    </>
  );
}
