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
  issuedLead: (provider: string, label: string) =>
    `Webhooks are set up by hand. Put these values in ${provider}, then paste the ${label.toLowerCase()} here.`,
  issuedSaved: (label: string) => `A ${label.toLowerCase()} is saved. Paste a new one to replace it.`,
} as const;

export interface WebhookConfigDialogProps {
  open: boolean;
  /** The provider's display name ("Example Provider"). */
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
  /** Managed webhook: creates it at the provider. */
  onCreate?: () => void;
  /** Managed webhook: removes the one with this id. */
  onRemove?: (webhookId: string) => void;
  /** The board has no automatic trigger, which removing its webhook does not change. */
  boardHasNoTrigger?: boolean;
  creating?: boolean;
  removing?: boolean;
  createError?: ManagedWebhookReason | 'unavailable';
  removeError?: boolean;
  /** The webhook was already gone at the provider when it was removed. */
  alreadyDeleted?: boolean;
  /** The provider's own text per reason (from its manifest); it replaces the generic text. */
  messages?: Partial<Record<ManagedWebhookReason, string>>;
  /** Managed webhook: where the person picks the board (the Sources screen), for the "no board" text. */
  boardHref?: string;
  /** For the last event time; the screen passes its clock (stories and tests pass a fixed one). */
  now?: Date;
}

/** The provider's value pattern; a pattern that is not a valid expression matches nothing. */
function matchesPattern(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern).test(value);
  } catch {
    return false;
  }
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
  if (!open) return null;
  const { config } = rest;
  if (config?.managed) return <ManagedWebhookBody {...rest} config={config} managed={config.managed} />;
  // A managed provider's status is not known yet (checking, or the check failed): never the manual form.
  if (config === undefined && rest.onCreate !== undefined) return <ManagedPendingBody {...rest} />;
  return <WebhookConfigBody {...rest} />;
}

type Managed = NonNullable<WebhookConfigurationDto['managed']>;

const managedCopy = {
  lead: (provider: string) => `Agent Desk creates and removes the ${provider} webhook for you.`,
  board: 'Board',
  noBoardValue: 'No board chosen',
  listensFor: (what: string) => `Listens for ${what}`,
  notCreated: 'Not created',
  active: (provider: string) => `Active on ${provider}`,
  create: 'Create webhook',
  creating: 'Creating…',
  removeFrom: (provider: string) => `Remove from ${provider}`,
  removeOld: (board: string) => `Remove the webhook on ${board}`,
  remove: 'Remove',
  removing: 'Removing…',
  leftover: (board: string) => `A webhook is still on ${board}.`,
  checking: (provider: string) => `Checking ${provider}…`,
  checkFailed: (provider: string) => `Could not check the webhook at ${provider}.`,
  pickBoard: { before: 'Pick a board on ', link: 'Sources', after: ' first.' },
  confirmCurrent: (provider: string, noTrigger: boolean) =>
    `Remove the webhook from ${provider}? The board ${noTrigger ? 'stays on No automatic trigger' : 'goes back to Polling'}.`,
  confirmOld: (board: string, provider: string) => `Remove the webhook on ${board} from ${provider}?`,
  removeError: 'Could not remove the webhook. Nothing was changed. Try again.',
  alreadyDeleted: (provider: string) => `This webhook was already deleted in ${provider}`,
  reasons: {
    webhook_board_missing: 'Pick a board on Sources first.',
    webhook_secret_missing: 'The signing secret is not set. Reconnect to set it, then create the webhook.',
    webhook_unreachable: (provider: string) =>
      `${provider} could not reach Agent Desk. Check the public URL and try again.`,
    reauth: 'The connection needs to be reconnected before a webhook can be created.',
    unavailable: (provider: string) => `${provider} did not answer. Try again.`,
  },
} as const;

/** The managed body: every word that names a provider comes from `provider` and the plugin's own data. */
function ManagedWebhookBody({
  provider,
  config,
  managed,
  loading,
  loadError,
  onClose,
  onRetry,
  onCreate,
  onRemove,
  boardHasNoTrigger = false,
  creating,
  removing,
  createError,
  removeError,
  alreadyDeleted,
  messages,
  boardHref,
  now,
}: Omit<WebhookConfigDialogProps, 'open'> & { config: WebhookConfigurationDto; managed: Managed }) {
  const t = webhookDialogCopy;
  const m = managedCopy;
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const current = managed.webhooks.find((w) => w.current);
  const others = managed.webhooks.filter((w) => !w.current);
  const confirming = managed.webhooks.find((w) => w.id === confirmId);
  const busy = Boolean(creating || removing);
  const reasonText = (reason: ManagedWebhookReason | 'unavailable'): string => {
    if (reason === 'unavailable') return m.reasons.unavailable(provider);
    if (reason === 'webhook_unreachable') return messages?.[reason] ?? m.reasons.webhook_unreachable(provider);
    return messages?.[reason] ?? m.reasons[reason];
  };
  const noBoard = managed.board === null;
  // A failed remove leaves the webhook Active: drop the confirmation so its actions (Remove from, Close) come back.
  const [seenRemoveError, setSeenRemoveError] = useState(false);
  if (Boolean(removeError) !== seenRemoveError) {
    setSeenRemoveError(Boolean(removeError));
    if (removeError) setConfirmId(null);
  }

  return (
    <Dialog
      open
      title={t.title}
      onClose={busy ? noop : onClose}
      footer={
        confirming ? (
          <>
            <Button variant="ghost" autoFocus disabled={removing} onClick={() => setConfirmId(null)}>
              {t.cancel}
            </Button>
            <Button
              variant="solid-danger"
              disabled={removing}
              aria-busy={removing || undefined}
              onClick={() => onRemove?.(confirming.id)}
            >
              {removing ? m.removing : m.remove}
            </Button>
          </>
        ) : current ? (
          <>
            <Button variant="danger" disabled={busy} onClick={() => setConfirmId(current.id)}>
              {m.removeFrom(provider)}
            </Button>
            <Button variant="ghost" disabled={busy} onClick={onClose}>
              {t.close}
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" disabled={busy} onClick={onClose}>
              {t.cancel}
            </Button>
            <Button
              variant="primary"
              disabled={busy || noBoard || loading || loadError}
              aria-busy={creating || undefined}
              onClick={() => onCreate?.()}
            >
              {creating ? m.creating : m.create}
            </Button>
          </>
        )
      }
    >
      <div className={styles.body}>
        <p className={styles.lead}>{m.lead(provider)}</p>
        <div className={styles.values}>
          <p className={styles.note}>
            {m.board}: <span className={styles.boardName}>{managed.board?.name ?? m.noBoardValue}</span>
          </p>
          <CopyValue label={t.urlLabel} value={config.url} />
          <p className={styles.note}>{m.listensFor(managed.listensFor)}</p>
          <p className={styles.status}>{current ? m.active(provider) : m.notCreated}</p>
        </div>
        {noBoard && (
          <p className={styles.note}>
            {messages?.webhook_board_missing ??
              (boardHref === undefined ? (
                m.reasons.webhook_board_missing
              ) : (
                <>
                  {m.pickBoard.before}
                  <a className={styles.link} href={boardHref}>
                    {m.pickBoard.link}
                  </a>
                  {m.pickBoard.after}
                </>
              ))}
          </p>
        )}
        {!managed.secretSet && (
          <p className={styles.note}>{messages?.webhook_secret_missing ?? m.reasons.webhook_secret_missing}</p>
        )}
        {others.length > 0 && (
          <>
            <ul className={styles.rows}>
              {others.map((w) => (
                <li key={w.id} className={styles.row}>
                  <span className={styles.boardName}>{m.leftover(w.board.name)}</span>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy}
                    aria-label={m.removeOld(w.board.name)}
                    onClick={() => setConfirmId(w.id)}
                  >
                    {m.remove}
                  </Button>
                </li>
              ))}
            </ul>
          </>
        )}
        {confirming && (
          <Banner tone="warn" icon={<Icon name="warning" size={16} />}>
            {confirming.current
              ? m.confirmCurrent(provider, boardHasNoTrigger)
              : m.confirmOld(confirming.board.name, provider)}
          </Banner>
        )}
        {current && (
          <p className={styles.event}>
            {config.lastEventAt ? t.lastEvent(relativeTime(config.lastEventAt, now ?? new Date())) : t.noEvent}
          </p>
        )}
        {loading && (
          <div className={styles.busy} role="status" aria-busy="true" aria-label={m.checking(provider)}>
            <Skeleton variant="block" height={52} />
            <p className={styles.note}>{m.checking(provider)}</p>
          </div>
        )}
        {alreadyDeleted && (
          <Banner tone="off" icon={<Icon name="info" size={16} />} live="polite">
            {m.alreadyDeleted(provider)}
          </Banner>
        )}
        {removeError && (
          <Banner tone="err" icon={<Icon name="warning" size={16} />} live="assertive">
            {m.removeError}
          </Banner>
        )}
        {createError && (
          <Banner tone="err" icon={<Icon name="warning" size={16} />} live="assertive">
            {reasonText(createError)}
          </Banner>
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
            {m.checkFailed(provider)}
          </Banner>
        )}
      </div>
    </Dialog>
  );
}

/** The managed flow before its status is known: a skeleton while checking, or the failed check with Try again. */
function ManagedPendingBody({
  provider,
  loading,
  loadError,
  onClose,
  onRetry,
}: Pick<WebhookConfigDialogProps, 'provider' | 'loading' | 'loadError' | 'onClose' | 'onRetry'>) {
  const t = webhookDialogCopy;
  const m = managedCopy;
  return (
    <Dialog
      open
      title={t.title}
      onClose={onClose}
      footer={
        <Button variant="ghost" onClick={onClose}>
          {t.close}
        </Button>
      }
    >
      <div className={styles.body}>
        {loading && (
          <div className={styles.busy} role="status" aria-busy="true" aria-label={m.checking(provider)}>
            <Skeleton variant="block" height={52} />
            <p className={styles.note}>{m.checking(provider)}</p>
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
            {m.checkFailed(provider)}
          </Banner>
        )}
      </div>
    </Dialog>
  );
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
  const [refused, setRefused] = useState(false);
  const { state, copy } = useCopy(secret);
  const usesSecret = config?.usesSecret ?? true;
  const issued = usesSecret ? config?.issuedSecret : undefined;

  const change = (next: string) => {
    setSecret(next);
    setRefused(false);
  };
  const submit = () => {
    if (saving || config === undefined) return;
    if (!usesSecret) {
      // The API ignores this value for a provider without a secret; it only satisfies the 16 to 256 body rule.
      // It is never shown, stored or logged.
      onSave(generateSecret().slice(0, 32));
      return;
    }
    // A pasted value loses the spaces around it; a typed secret is taken as it is.
    const value = issued ? secret.trim() : secret;
    const misshaped = issued?.pattern !== undefined && !matchesPattern(issued.pattern, value);
    if (value.length < SECRET_MIN || value.length > SECRET_MAX || misshaped) {
      setRefused(true);
      return;
    }
    onSave(value);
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
        {config !== undefined && (
          <p className={styles.lead}>{issued ? t.issuedLead(provider, issued.label) : t.lead(provider)}</p>
        )}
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
        {config !== undefined && (
          <>
            <h3 className={styles.heading}>{t.putThese(provider)}</h3>
            <div className={styles.values}>
              <CopyValue label={t.urlLabel} value={config.url} />
              {/* The API lists the Webhook URL first in `values`; it is already shown above from `url`. */}
              {config.values
                .filter((v) => !(v.label === t.urlLabel && v.value === config.url))
                .map((v) => (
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
              <Field
                label={issued?.label ?? t.secretLabel}
                help={issued?.help ?? t.secretHelp(provider)}
                {...(refused && { error: issued?.invalid ?? t.lengthError })}
              >
                {({ id, describedBy, invalid }) => {
                  const input = (
                    <TextInput
                      id={id}
                      type={issued ? 'password' : 'text'}
                      autoComplete={issued ? 'new-password' : 'off'}
                      spellCheck={false}
                      value={secret}
                      readOnly={saving}
                      aria-describedby={describedBy}
                      aria-invalid={invalid}
                      onChange={(e) => change(e.target.value)}
                    />
                  );
                  // A provider-issued secret is pasted: there is nothing to generate or to copy out.
                  if (issued) return input;
                  return (
                    <>
                      <div className={styles.secretLine}>
                        {input}
                        <Button disabled={saving} onClick={() => change(generateSecret())}>
                          {t.generate}
                        </Button>
                        <Button disabled={secret === ''} onClick={() => void copy()}>
                          {t.copySecret}
                        </Button>
                      </div>
                      <CopyStatus state={state} />
                    </>
                  );
                }}
              </Field>
            )}
            {usesSecret && config.configured && (
              <p className={styles.note}>{issued ? t.issuedSaved(issued.label) : t.saved}</p>
            )}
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
