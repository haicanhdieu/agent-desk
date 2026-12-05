import { useEffect, useRef, useState } from 'react';
import type { ConnectFieldDto, ProviderDto } from '@agentdesk/contracts';
import { Banner, Button, Dialog, Field, Icon, RadioCard, TextInput } from '@/ds';
import styles from './ConnectDialog.module.css';

export interface ConnectDialogProps {
  provider: ProviderDto;
  open: boolean;
  /** The connect request is in flight: the fields are read only and the dialog cannot be closed. */
  saving: boolean;
  /** The server's message for each field it refused, by field key. */
  fieldErrors: Record<string, string>;
  /** The request failed as a whole; `requestId` is the support reference, when the server sent one. */
  formError: { requestId: string | null } | null;
  /** A form method: the method id and what the person typed. */
  onSubmit: (method: string, fields: Record<string, string>) => void;
  /** A redirect method: the person goes to the provider; only the method id is sent. */
  onRedirect: (method: string) => void;
  onClose: () => void;
  /** Stories only: text typed already. Secret fields never take a starting value. */
  initialFields?: Record<string, string>;
  /** Stories only: the method the dialog opens on (and, for a form method, the step with its fields). */
  initialMethod?: string;
}

const noop = () => undefined;
const SECRET_HELP = 'Stored encrypted. It is never shown again.';

/**
 * Connects a tool: asks how when the provider has two or more ways, then takes the fields of a form method (a redirect
 * method goes straight to the provider). It holds the typed text only while open, and a secret is cleared when a request
 * fails, so no secret outlives the attempt.
 */
export function ConnectDialog({ open, ...rest }: ConnectDialogProps) {
  // The body mounts per opening, so every opening starts empty and on the first step.
  return open ? <ConnectDialogBody {...rest} /> : null;
}

function ConnectDialogBody({
  provider,
  saving,
  fieldErrors,
  formError,
  onSubmit,
  onRedirect,
  onClose,
  initialFields,
  initialMethod,
}: Omit<ConnectDialogProps, 'open'>) {
  const methods = provider.connect;
  const [methodId, setMethodId] = useState(initialMethod ?? methods[0]?.id ?? '');
  const startOnFields =
    initialMethod !== undefined
      ? methods.find((m) => m.id === initialMethod)?.kind === 'form'
      : methods.length === 1 && methods[0]?.kind === 'form';
  const [step, setStep] = useState<'choose' | 'fields'>(startOnFields ? 'fields' : 'choose');
  const method = methods.find((m) => m.id === methodId);
  const [values, setValues] = useState<Record<string, string>>(() => {
    const secrets = methods.flatMap((m) => (m.kind === 'form' ? m.fields : [])).filter((f) => f.type === 'secret');
    return Object.fromEntries(
      Object.entries(initialFields ?? {}).filter(([key]) => !secrets.some((f) => f.key === key)),
    );
  });
  const form = useRef<HTMLFormElement>(null);

  // A failed request clears what is secret; the text stays so it need not be typed again.
  const errorKey = formError === null ? null : (formError.requestId ?? '');
  const [seenErrorKey, setSeenErrorKey] = useState<string | null>(null);
  if (errorKey !== seenErrorKey) {
    setSeenErrorKey(errorKey);
    if (errorKey !== null && method?.kind === 'form') {
      const secrets = method.fields.filter((f) => f.type === 'secret').map((f) => f.key);
      setValues(Object.fromEntries(Object.entries(values).filter(([key]) => !secrets.includes(key))));
    }
  }

  useEffect(() => {
    if (step === 'fields') form.current?.querySelector<HTMLInputElement>('input')?.focus();
  }, [step]);

  const fields = method?.kind === 'form' ? method.fields : [];
  const submit = () => {
    if (saving || method === undefined) return;
    if (step === 'choose') {
      if (method.kind === 'redirect') onRedirect(method.id);
      else setStep('fields');
      return;
    }
    onSubmit(method.id, Object.fromEntries(fields.map((f) => [f.key, values[f.key] ?? ''])));
  };

  return (
    <Dialog
      open
      title={`Connect ${provider.displayName}`}
      onClose={saving ? noop : onClose}
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={saving} aria-busy={saving || undefined} onClick={submit}>
            {saving ? 'Connecting…' : step === 'choose' ? 'Continue' : 'Connect'}
          </Button>
        </>
      }
    >
      <form
        ref={form}
        noValidate
        className={styles.body}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {formError && (
          <Banner
            tone="err"
            icon={<Icon name="warning" size={16} />}
            live="assertive"
            title={`Could not connect to ${provider.displayName}`}
          >
            Check the details and try again.
            {formError.requestId !== null && <span className={styles.request}> Request ID: {formError.requestId}</span>}
          </Banner>
        )}
        {step === 'choose' ? (
          <Field label="How should Agent Desk connect?" labelAs="span">
            {({ labelId }) => (
              <div role="radiogroup" aria-labelledby={labelId} className={styles.choices}>
                {methods.map((m) => (
                  <RadioCard
                    key={m.id}
                    type="radio"
                    name="connect-method"
                    checked={m.id === methodId}
                    onChange={() => setMethodId(m.id)}
                    title={m.label}
                    description={m.description}
                  />
                ))}
              </div>
            )}
          </Field>
        ) : (
          fields.map((f) => (
            <ConnectField
              key={f.key}
              field={f}
              value={values[f.key] ?? ''}
              error={fieldErrors[f.key]}
              readOnly={saving}
              onChange={(v) => setValues((cur) => ({ ...cur, [f.key]: v }))}
            />
          ))
        )}
      </form>
    </Dialog>
  );
}

function ConnectField({
  field,
  value,
  error,
  readOnly,
  onChange,
}: {
  field: ConnectFieldDto;
  value: string;
  error: string | undefined;
  readOnly: boolean;
  onChange: (v: string) => void;
}) {
  const secret = field.type === 'secret';
  return (
    <Field label={field.label} {...(secret && { help: SECRET_HELP })} {...(error !== undefined && { error })}>
      {({ id, describedBy, invalid }) => (
        <TextInput
          id={id}
          type={secret ? 'password' : 'text'}
          inputMode={field.type === 'url' ? 'url' : undefined}
          autoComplete={secret ? 'new-password' : 'off'}
          spellCheck={false}
          placeholder={field.example ?? ''}
          value={value}
          readOnly={readOnly}
          aria-describedby={describedBy}
          aria-invalid={invalid}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </Field>
  );
}
