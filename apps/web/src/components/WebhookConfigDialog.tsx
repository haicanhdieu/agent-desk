import { useState } from 'react';
import type { ManagedWebhookReason, WebhookConfigurationDto } from '@agentdesk/contracts';
import { Banner, Button, Dialog, Field, Icon, Skeleton, TextInput } from '@/ds';
import { relativeTime } from '@/features/relativeTime';
import { CopyStatus, CopyValue, useCopy } from './CopyValue';
import styles from './WebhookConfigDialog.module.css';

export const SECRET_MIN = 16;
export const SECRET_MAX = 256;

export const webhookDialogCopy = {
  title: 'Configure webhook',
  lead: (provider: string) =>
    `Webhooks are set up by hand. Put these values in ${provider}, then save your secret here.`,
  putThese: (provider: string) => `Put these in ${provider}`,
  urlLabel: 'Webhook URL',
  secretLabel: 'Webhook secret',
  secretHelp: (provider: string) => `Use the same secret in ${provider}. Type your own or generate one.`,
  generate: 'Generate',
  copySecret: 'Copy secret',
  saved: 'A secret is saved. Enter or generate a new one to replace it.',
  save: 'Save',
  saving: 'Saving…',
  cancel: 'Cancel',
  close: 'Close',
  loading: 'Loading the webhook configuration',
  loadError: 'Could not load the webhook configuration.',
  retry: 'Try again',
  saveError: 'Could not save the webhook configuration. Try again.',
  lengthError: `The secret must be ${SECRET_MIN} to ${SECRET_MAX} characters.`,
  lastEvent: (when: string) => `Last event: ${when}`,
  noEvent: 'No event received yet',
  placeholders: 'Replace <your key> and <your token> with your own; never paste them into Agent Desk.',
} as const;

export interface WebhookConfigDialogProps {
  open: boolean;
  /** The provider's display name ("GitHub"). */
  provider: string;
  /** The values to put in the provider and whether a secret is saved; undefined while loading or when it failed. */
  config: WebhookConfigurationDto | undefined;
  loading: boolean;
  loadError: boolean;
  /** The save is in flight: the secret is read only and the dialog cannot be closed. */
  saving: boolean;
  /** The save failed: shown in the dialog, and what was typed is kept. */
  saveError: boolean;
  /** Saves the secret (16 to 256 characters). */
  onSave(secret: string): void;
  onClose(): void;
  onRetry(): void;
  /** Managed webhook: creates it at the provider. Unused by the body until the managed body lands. */
  onCreate?: () => void;
  /** Managed webhook: removes the one with this id. */
  onRemove?: (webhookId: string) => void;
  creating?: boolean;
  removing?: boolean;
  createError?: ManagedWebhookReason | 'unavailable';
  removeError?: boolean;
  /** The webhook was already gone at the provider when it was removed. */
  alreadyDeleted?: boolean;
  /** For the last event time; the screen passes its clock (stories and tests pass a fixed one). */
  now?: Date;
}

/** A random secret made in the browser: 24 random bytes as 48 hex characters. */
function generateSecret(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const noop = () => undefined;

/**
 * Configure webhook: the read-only values to put in the provider (each with a copy button), the steps for a provider
 * that has no secret, and the secret to type or generate. The body mounts per opening, so a typed secret never
 * outlives the dialog; a saved secret is never shown.
 */
export function WebhookConfigDialog({ open, ...rest }: WebhookConfigDialogProps) {
  return open ? <WebhookConfigBody {...rest} /> : null;
}

function WebhookConfigBody({
  provider,
  config,
  loading,
  loadError,
  saving,
  saveError,
  onSave,
  onClose,
  onRetry,
  now,
}: Omit<WebhookConfigDialogProps, 'open'>) {
  const t = webhookDialogCopy;
  const [secret, setSecret] = useState('');
  const [tooShort, setTooShort] = useState(false);
  const { state, copy } = useCopy(secret);
  const usesSecret = config?.usesSecret ?? true;

  const change = (next: string) => {
    setSecret(next);
    setTooShort(false);
  };
  const submit = () => {
    if (saving || config === undefined) return;
    if (!usesSecret) {
      // The API ignores this value for a provider without a secret; it only satisfies the 16 to 256 body rule.
      // It is never shown, stored or logged.
      onSave(generateSecret().slice(0, 32));
      return;
    }
    if (secret.length < SECRET_MIN || secret.length > SECRET_MAX) {
      setTooShort(true);
      return;
    }
    onSave(secret);
  };

  return (
    <Dialog
      open
      title={t.title}
      onClose={saving ? noop : onClose}
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            {t.cancel}
          </Button>
          <Button
            variant="primary"
            disabled={saving || config === undefined}
            aria-busy={saving || undefined}
            onClick={submit}
          >
            {saving ? t.saving : t.save}
          </Button>
        </>
      }
    >
      <form
        noValidate
        className={styles.body}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <p className={styles.lead}>{t.lead(provider)}</p>
        {loading && (
          <div className={styles.busy} role="status" aria-busy="true" aria-label={t.loading}>
            <Skeleton variant="block" height={52} />
            <Skeleton variant="block" height={52} />
            <Skeleton variant="block" height={36} />
          </div>
        )}
        {loadError && (
          <Banner
            tone="err"
            icon={<Icon name="warning" size={16} />}
            live="assertive"
            actions={
              <Button size="sm" onClick={onRetry}>
                {t.retry}
              </Button>
            }
          >
            {t.loadError}
          </Banner>
        )}
        {/* Placeholder until the managed body replaces it. */}
        {config?.managed && <p className={styles.note}>Managed webhook: not implemented.</p>}
        {config !== undefined && !config.managed && (
          <>
            <h3 className={styles.heading}>{t.putThese(provider)}</h3>
            <div className={styles.values}>
              <CopyValue label={t.urlLabel} value={config.url} />
              {config.values.map((v) => (
                <CopyValue key={v.label} label={v.label} value={v.value} />
              ))}
            </div>
            {config.steps.length > 0 && (
              <>
                <ol className={styles.steps}>
                  {config.steps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
                {config.steps.some((step) => step.includes('<your')) && <p className={styles.note}>{t.placeholders}</p>}
              </>
            )}
            {usesSecret && (
              <Field label={t.secretLabel} help={t.secretHelp(provider)} {...(tooShort && { error: t.lengthError })}>
                {({ id, describedBy, invalid }) => (
                  <>
                    <div className={styles.secretLine}>
                      <TextInput
                        id={id}
                        type="text"
                        autoComplete="off"
                        spellCheck={false}
                        value={secret}
                        readOnly={saving}
                        aria-describedby={describedBy}
                        aria-invalid={invalid}
                        onChange={(e) => change(e.target.value)}
                      />
                      <Button disabled={saving} onClick={() => change(generateSecret())}>
                        {t.generate}
                      </Button>
                      <Button disabled={secret === ''} onClick={() => void copy()}>
                        {t.copySecret}
                      </Button>
                    </div>
                    <CopyStatus state={state} />
                  </>
                )}
              </Field>
            )}
            {usesSecret && config.configured && <p className={styles.note}>{t.saved}</p>}
            <p className={styles.event}>
              {config.lastEventAt ? t.lastEvent(relativeTime(config.lastEventAt, now ?? new Date())) : t.noEvent}
            </p>
          </>
        )}
        {saveError && (
          <Banner tone="err" icon={<Icon name="warning" size={16} />} live="assertive">
            {t.saveError}
          </Banner>
        )}
      </form>
    </Dialog>
  );
}
