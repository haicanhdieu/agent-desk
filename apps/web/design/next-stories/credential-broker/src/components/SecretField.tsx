import { useId, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Button, Field, Icon, InlineStatus, PasswordInput, SegmentedControl, StatusIcon } from '@/ds';
import styles from './SecretField.module.css';

export type SecretFieldState = 'empty' | 'entering' | 'saved' | 'replacing';
export type CredentialType = 'oauth_token' | 'api_key' | 'auth_json';

export interface SecretFieldProps {
  state: SecretFieldState;
  credentialType: CredentialType;
  onCredentialTypeChange?(t: CredentialType): void;
  savedInfo?: { setAt: string; setBy: string; status?: { tone: 'ok' | 'err'; text: string } };
  onReplace?(): void;
  onCancel?(): void;
  onSubmit?(value: string): void;
  submitLabel?: string;
  /** Help under the token input while entering (the replace panel has its own). */
  entryHelp?: string;
  /** Accessible name of the reveal button while entering. Defaults to "Show token". */
  revealLabel?: string;
  /** Omit the submit button when the surrounding flow supplies the action. Enter still submits. */
  hideSubmit?: boolean;
  /** Message from a failed save or test; shown under the token input. */
  error?: string;
  /** Each keystroke, for flows whose own button submits (setup step 2). Never store or log the value. */
  onValueChange?(value: string): void;
  /** Texts for a replace panel opened by the surrounding flow (e.g. the API address changed). */
  replacing?: { title: string; note?: string; status?: string; help?: string };
  /**
   * The credential types this provider offers, with their names (from the capability table). Default: the Claude pair.
   * A `disabled` type stays in view in the replace panel, not pickable, with its `reason` under the control.
   */
  credentialTypes?: { type: CredentialType; label: string; disabled?: boolean; reason?: string }[];
  /** Label of the secret input, from the provider (for example "API key"). Default: "Token" / "New token". */
  valueLabel?: string;
  /** Accessible name of the credential type control in the replace panel. Default: "Credential type". */
  typeLabel?: string;
  /** Help under the new secret in the replace panel, when the surrounding flow has no `replacing.help`. */
  replaceHelp?: string;
  /** The surrounding flow says the credential is not complete yet: the submit button stays disabled. */
  submitDisabled?: boolean;
  /** The reader may not replace the credential: the saved row shows no Replace button. */
  hideReplace?: boolean;
  /** The field sits inside another form: it renders no form of its own. Enter submits the value when it has its own submit button; otherwise the surrounding form takes it. */
  nested?: boolean;
  /** The saved credential's type is one runs can't use here: the saved row shows "Runs can't use this". */
  savedRunsRefused?: boolean;
}

const typeName: Record<CredentialType, string> = {
  oauth_token: 'OAuth token',
  api_key: 'API key',
  auth_json: 'Auth file',
};

const typeOptions: { value: CredentialType; label: string }[] = [
  { value: 'oauth_token', label: typeName.oauth_token },
  { value: 'api_key', label: typeName.api_key },
];

/** Owns the typed secret; mounted only while entering so it always starts empty and is dropped on unmount. */
function SecretEntry({
  label,
  help,
  error,
  submitLabel,
  revealLabel,
  hideSubmit,
  onSubmit,
  onCancel,
  onValueChange,
  submitDisabled,
  nested,
}: {
  label: string;
  help?: string;
  error?: string;
  submitLabel: string;
  revealLabel?: string;
  hideSubmit?: boolean;
  onSubmit?(v: string): void;
  onCancel?(): void;
  onValueChange?(v: string): void;
  submitDisabled?: boolean;
  nested?: boolean;
}) {
  const [value, setValue] = useState('');
  const send = () => {
    if (value && !submitDisabled) onSubmit?.(value);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send();
  };
  // Inside another form, Enter runs this entry when it has its own submit button; otherwise it submits the outer form.
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Enter' || (e.target instanceof HTMLElement && e.target.tagName === 'BUTTON')) return;
    e.preventDefault();
    if (hideSubmit) e.currentTarget.closest('form')?.requestSubmit();
    else send();
  };
  const Wrapper = nested ? 'div' : 'form';
  return (
    <Wrapper className={styles.entry} {...(nested ? { onKeyDown } : { onSubmit: submit })}>
      <Field label={label} help={help} error={error}>
        {({ id, describedBy, invalid }) => (
          <PasswordInput
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            revealLabel={revealLabel ?? `Show ${label.toLowerCase()}`}
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              onValueChange?.(e.target.value);
            }}
          />
        )}
      </Field>
      {(!hideSubmit || onCancel) && (
        <div className={styles.actions}>
          {onCancel && (
            <Button variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          )}
          {!hideSubmit && (
            <Button
              type={nested ? 'button' : 'submit'}
              variant="primary"
              disabled={!value || submitDisabled}
              onClick={nested ? send : undefined}
            >
              {submitLabel}
            </Button>
          )}
        </div>
      )}
    </Wrapper>
  );
}

export function SecretField({
  state,
  credentialType,
  onCredentialTypeChange,
  savedInfo,
  onReplace,
  onCancel,
  onSubmit,
  submitLabel,
  entryHelp,
  revealLabel,
  hideSubmit,
  error,
  onValueChange,
  replacing: replacingTexts,
  credentialTypes,
  valueLabel,
  typeLabel,
  replaceHelp,
  submitDisabled,
  hideReplace,
  nested,
  savedRunsRefused,
}: SecretFieldProps) {
  const reasonId = useId();
  const reason = credentialTypes?.find((t) => t.disabled && t.reason)?.reason;
  const options =
    credentialTypes?.map((t) => ({
      value: t.type,
      label: t.label,
      ...(t.disabled ? { disabled: true, 'aria-describedby': reasonId } : {}),
    })) ?? typeOptions;
  const savedName = options.find((o) => o.value === credentialType)?.label ?? typeName[credentialType];
  if (state === 'empty' || state === 'entering') {
    return (
      <SecretEntry
        label={valueLabel ?? 'Token'}
        help={entryHelp}
        error={error}
        revealLabel={revealLabel}
        hideSubmit={hideSubmit}
        submitLabel={submitLabel ?? 'Save and test'}
        submitDisabled={submitDisabled}
        nested={nested}
        onSubmit={onSubmit}
        onValueChange={onValueChange}
      />
    );
  }

  const replacing = state === 'replacing';
  const status = replacingTexts?.status ? undefined : savedInfo?.status;
  return (
    <div className={styles.wrap}>
      <div className={styles.saved}>
        <Icon name="key" size={18} />
        <div className={styles.info}>
          <b>{savedName}</b>
          <span>{savedInfo ? `Set ${savedInfo.setAt} by ${savedInfo.setBy}. ` : ''}Hidden for good after saving.</span>
        </div>
        {replacing && replacingTexts?.status && <span className={styles.replacedNote}>{replacingTexts.status}</span>}
        {status && (
          <InlineStatus
            tone={status.tone}
            icon={<StatusIcon status={status.tone === 'ok' ? 'succeeded' : 'failed'} size={12} />}
          >
            {status.text}
          </InlineStatus>
        )}
        {savedRunsRefused && (
          <InlineStatus tone="err" icon={<Icon name="warning" size={12} />}>
            Runs can&apos;t use this
          </InlineStatus>
        )}
        {!hideReplace && (
          <Button size="sm" aria-expanded={replacing} onClick={onReplace}>
            Replace
          </Button>
        )}
      </div>
      {replacing && (
        <div className={styles.panel}>
          <b>{replacingTexts?.title ?? 'Replace credential'}</b>
          {replacingTexts?.note && (
            <p className={styles.note}>
              <span className={styles.noteIcon}>
                <Icon name="info" size={13} />
              </span>
              <span>{replacingTexts.note}</span>
            </p>
          )}
          {options.length > 1 && (
            <SegmentedControl
              aria-label={typeLabel ?? 'Credential type'}
              value={credentialType}
              options={options}
              onChange={(t) => onCredentialTypeChange?.(t)}
            />
          )}
          {options.length > 1 && reason && (
            <p id={reasonId} className={styles.note}>
              <span className={styles.noteIcon}>
                <Icon name="info" size={13} />
              </span>
              <span>{reason}</span>
            </p>
          )}
          <SecretEntry
            label={valueLabel ?? 'New token'}
            error={error}
            help={
              replacingTexts?.help ??
              replaceHelp ??
              'We test the new token with one small call before saving. The old token is overwritten; runs already in progress keep the one they started with.'
            }
            submitLabel={submitLabel ?? 'Test and replace'}
            submitDisabled={submitDisabled}
            nested={nested}
            onSubmit={onSubmit}
            onCancel={onCancel}
            onValueChange={onValueChange}
          />
        </div>
      )}
    </div>
  );
}
