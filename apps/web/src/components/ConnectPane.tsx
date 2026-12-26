import { useEffect, useId, useRef, useState } from 'react';
import type { ConnectFieldDto, ConnectMethodDto, ConnectRegistrationDto, ProviderDto } from '@agentdesk/contracts';
import { Banner, Button, Field, Icon, RadioCard, TextInput } from '@/ds';
import {
  fieldLink,
  registrationHref,
  connectFieldErrors,
  requiredFieldErrors,
  setupFieldErrors,
  type FieldLink,
  type SetupFile,
} from '@/features/connections/connect.form';
import { CopyValue } from '@/components/CopyValue';
import { ProviderMark } from '@/components/ProviderMark';
import { SidePane } from '@/components/SidePane';
import { ConnectorPicker } from './ConnectorPicker';
import styles from './ConnectPane.module.css';

/** What starts a redirect connect: the plugin, the method and the setup fields (a `secret-file` as its text). */
export interface ConnectStart {
  provider: ProviderDto['id'];
  method: string;
  setup: Record<string, string>;
}

export interface ConnectPaneProps {
  /** Add: starts on the plugin choices; Reconnect: starts on the saved method's fields, with no plugin choices. */
  mode: 'add' | 'reconnect';
  /** The installed plugins, as the plugin choices. */
  providers: ProviderDto[];
  /** The chosen plugin (`?add=<id>`, or the connection being reconnected); null shows the plugin choices. */
  provider: ProviderDto | null;
  /** The person picked a plugin on the plugin choices. */
  onPick: (id: ProviderDto['id']) => void;
  /** Back to the plugin choices (Add only; the pane shows Back only when this is given). */
  onBack?: () => void;
  /** The connect request is in flight: the fields are read only and the pane cannot be closed. */
  saving: boolean;
  /** The server's message for each field it refused, by field key. */
  fieldErrors: Record<string, string>;
  /** The request failed as a whole; `requestId` is the support reference, when the server sent one. */
  formError: { requestId: string | null } | null;
  /** A form method: the method id and what the person typed. */
  onSubmit: (method: string, fields: Record<string, string>) => void;
  /** A redirect method: the person goes to the provider, with the setup fields the method declares (none: `{}`). */
  onStart: (start: ConnectStart) => void;
  onClose: () => void;
  /** The connection being reconnected; the body starts over (empty fields, first step) when it changes. */
  connectionId?: string;
  /** The connection being reconnected has a managed webhook at the provider: a note says new credentials remove it. */
  webhookConfigured?: boolean;
  /** The field key the provider refused, so its message sits on that field. */
  refusedField?: string;
  /** Why the request failed as a whole: the provider refused, could not be reached, or something else. */
  error?: 'refused' | 'unavailable' | 'other';
  /** Stories only: text typed already. Secret fields never take a starting value. */
  initialFields?: Record<string, string>;
  /** The method the pane opens on (and, for a method with fields, the step with its fields): Reconnect passes the saved one. */
  initialMethod?: string;
}

interface PickedFile extends SetupFile {
  name: string;
}

const noop = () => undefined;
export const SECRET_HELP = 'Stored encrypted. It is never shown again.';
/** The fields a method asks for: a form method's fields, or a redirect method's setup fields. */
const fieldsOf = (method: ConnectMethodDto | undefined): ConnectFieldDto[] =>
  method === undefined ? [] : method.kind === 'form' ? method.fields : (method.setup ?? []);

const without = (record: Record<string, string>, key: string) =>
  Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

/** A field the person may leave empty says so, as everywhere else in the app. */
const fieldLabel = (field: ConnectFieldDto) => (field.optional === true ? `${field.label} (optional)` : field.label);

const isSecret = (field: ConnectFieldDto) => field.type === 'secret' || field.type === 'secret-file';

/**
 * The pane beside the Connections list, for Add and Reconnect. Add starts on the plugin choices; a chosen plugin asks
 * how when it has two or more ways, then takes the fields of a form method or the setup fields of a redirect method
 * (a redirect method with none goes straight to the provider). It holds the typed text only while open, and a secret
 * is cleared when a request fails, so no secret outlives the attempt. Close and Escape do nothing while saving.
 */
export function ConnectPane({
  mode,
  providers,
  provider,
  onPick,
  saving,
  onClose,
  connectionId,
  ...rest
}: ConnectPaneProps) {
  const close = saving ? noop : onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A dialog or menu above the pane took this Escape already: it must not close the pane too.
      if (e.key === 'Escape' && !e.defaultPrevented) close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [close]);
  if (provider === null) {
    return (
      <SidePane title="Add connection" onClose={close}>
        <ConnectorPicker providers={providers} onChange={onPick} autoFocus />
      </SidePane>
    );
  }
  // The body mounts per plugin and per connection, so every choice starts empty and on the first step.
  return (
    <ConnectPaneBody
      key={`${mode}-${provider.id}-${connectionId ?? ''}`}
      mode={mode}
      provider={provider}
      saving={saving}
      onClose={close}
      {...rest}
    />
  );
}

function ConnectPaneBody({
  mode,
  provider,
  onBack,
  saving,
  fieldErrors,
  formError,
  onSubmit,
  onStart,
  onClose,
  webhookConfigured,
  refusedField,
  error,
  initialFields,
  initialMethod,
}: Omit<ConnectPaneProps, 'providers' | 'provider' | 'onPick'> & { provider: ProviderDto }) {
  const methods = provider.connect;
  const [methodId, setMethodId] = useState(initialMethod ?? methods[0]?.id ?? '');
  const startOnFields =
    initialMethod !== undefined
      ? fieldsOf(methods.find((m) => m.id === initialMethod)).length > 0
      : methods.length === 1 && fieldsOf(methods[0]).length > 0;
  const [step, setStep] = useState<'choose' | 'fields'>(startOnFields ? 'fields' : 'choose');
  const method = methods.find((m) => m.id === methodId);
  const [values, setValues] = useState<Record<string, string>>(() => {
    const secrets = methods.flatMap(fieldsOf).filter(isSecret);
    return Object.fromEntries(
      Object.entries(initialFields ?? {}).filter(([key]) => !secrets.some((f) => f.key === key)),
    );
  });
  const [files, setFiles] = useState<Record<string, PickedFile | undefined>>({});
  // Bumped whenever a file is dropped, so the native file inputs forget what they held.
  const [fileEpoch, setFileEpoch] = useState(0);
  const [localErrors, setLocalErrors] = useState<Record<string, string>>({});
  const form = useRef<HTMLFormElement>(null);

  const fields = fieldsOf(method);
  const dropSecrets = () => {
    const secrets = fields.filter(isSecret).map((f) => f.key);
    setValues((cur) => Object.fromEntries(Object.entries(cur).filter(([key]) => !secrets.includes(key))));
    setFiles({});
    setFileEpoch((n) => n + 1);
  };

  // A failed request clears what is secret; the text stays so it need not be typed again.
  const attemptKey =
    formError === null && error === undefined && Object.keys(fieldErrors).length === 0
      ? null
      : JSON.stringify([formError, fieldErrors, error, refusedField]);
  const [seenAttemptKey, setSeenAttemptKey] = useState<string | null>(null);
  if (attemptKey !== seenAttemptKey) {
    setSeenAttemptKey(attemptKey);
    if (attemptKey !== null) dropSecrets();
  }

  useEffect(() => {
    // The first field (Reconnect, or after the method choice) or the first way to connect.
    form.current?.querySelector<HTMLInputElement>('input')?.focus();
  }, [step]);

  const redirect = method?.kind === 'redirect';
  const hasFields = fields.length > 0;
  const setField = (key: string, value: string) => {
    setValues((cur) => ({ ...cur, [key]: value }));
    setLocalErrors((cur) => without(cur, key));
  };
  const pickFile = async (key: string, file: File | undefined) => {
    setLocalErrors((cur) => without(cur, key));
    if (file === undefined) {
      setFiles((cur) => ({ ...cur, [key]: undefined }));
      return;
    }
    try {
      const text = await file.text();
      setFiles((cur) => ({ ...cur, [key]: { name: file.name, size: file.size, text } }));
    } catch {
      setFiles((cur) => ({ ...cur, [key]: undefined }));
      setFileEpoch((n) => n + 1);
    }
  };

  const submit = () => {
    if (saving || method === undefined) return;
    if (step === 'choose') {
      if (hasFields) setStep('fields');
      else if (method.kind === 'redirect') onStart({ provider: provider.id, method: method.id, setup: {} });
      return;
    }
    if (method.kind === 'redirect') {
      const errors = setupFieldErrors(method, values, files);
      if (Object.keys(errors).length > 0) {
        setLocalErrors(errors);
        // A refused file is dropped, so the person picks the right one; the text fields stay.
        setFiles((cur) => Object.fromEntries(Object.entries(cur).filter(([key]) => errors[key] === undefined)));
        setFileEpoch((n) => n + 1);
        return;
      }
      onStart({
        provider: provider.id,
        method: method.id,
        setup: Object.fromEntries(
          fields.map((f) => [f.key, f.type === 'secret-file' ? (files[f.key]?.text ?? '') : (values[f.key] ?? '')]),
        ),
      });
      return;
    }
    // A typed value that is not valid (a URL without its scheme) is named beside the empty required fields; an empty
    // field shows the message its manifest declares, else the field's own.
    const required = requiredFieldErrors(method, values);
    const declared = method.kind === 'form' ? method.fields : [];
    const own = connectFieldErrors(provider, { method: method.id, fields: values });
    const missing: Record<string, string> = {};
    for (const [key, message] of Object.entries(own)) {
      if ((values[key] ?? '').trim() !== '' || key in required) missing[key] = message;
    }
    for (const [key, message] of Object.entries(required)) {
      if (declared.find((f) => f.key === key)?.messages?.required !== undefined) missing[key] = message;
    }
    if (Object.keys(missing).length > 0) {
      setLocalErrors(missing);
      return;
    }
    onSubmit(method.id, Object.fromEntries(fields.map((f) => [f.key, values[f.key] ?? ''])));
  };

  const origin = method?.kind === 'form' ? method.origin : undefined;
  const registration = method?.kind === 'redirect' ? method.registration : undefined;
  const refused = method?.kind === 'form' ? method.messages?.refused : undefined;
  const banner =
    error === 'unavailable'
      ? {
          title: `Could not connect to ${provider.displayName}`,
          body: `${provider.displayName} did not answer. Try again in a moment.`,
        }
      : error === 'refused'
        ? (refused ?? {
            title: `Could not connect to ${provider.displayName}`,
            body: `${provider.displayName} refused the details. Check them and try again.`,
          })
        : formError
          ? { title: `Could not connect to ${provider.displayName}`, body: 'Check the details and try again.' }
          : null;
  // A field the server (or the provider) refused shows the manifest's words for it, else the server's.
  const serverError = (f: ConnectFieldDto): string | undefined =>
    fieldErrors[f.key] !== undefined
      ? (f.messages?.invalid ?? fieldErrors[f.key])
      : refusedField === f.key
        ? (f.messages?.invalid ?? `Check ${f.label}.`)
        : undefined;

  const primary = step === 'choose' ? 'Continue' : redirect ? `Continue to ${provider.displayName}` : 'Connect';
  const busy = redirect ? `Continuing to ${provider.displayName}…` : 'Connecting…';

  return (
    <SidePane
      title={<PaneTitle mode={mode} provider={provider} />}
      onClose={onClose}
      footer={
        <div className={styles.footer}>
          {onBack && mode === 'add' ? (
            <Button variant="ghost" icon="chevron-left" disabled={saving} onClick={onBack}>
              Back to the choices
            </Button>
          ) : (
            <Button variant="ghost" disabled={saving} onClick={onClose}>
              Cancel
            </Button>
          )}
          <Button variant="primary" disabled={saving} aria-busy={saving || undefined} onClick={submit}>
            {saving ? busy : primary}
          </Button>
        </div>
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
        {banner && (
          <Banner tone="err" icon={<Icon name="warning" size={16} />} live="assertive" title={banner.title}>
            {banner.body}
            {formError?.requestId != null && <span className={styles.request}> Request ID: {formError.requestId}</span>}
          </Banner>
        )}
        {webhookConfigured && (
          <p className={styles.note}>
            New credentials remove the webhook and set the board to Polling. Create it again with Configure webhook. If
            the old credentials no longer work, delete the old webhook at {provider.displayName}.
          </p>
        )}
        {step === 'fields' && origin && (
          <div className={styles.origin}>
            <CopyValue label={origin.label} value={origin.value ?? window.location.origin} />
            <p className={styles.note}>{origin.help}</p>
          </div>
        )}
        {step === 'fields' && registration && <AppRegistration registration={registration} readOnly={saving} />}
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
          fields.map((f) =>
            f.type === 'secret-file' ? (
              <ConnectFileField
                key={`${f.key}-${fileEpoch}`}
                field={f}
                file={files[f.key]}
                link={fieldLink(f, fields, values)}
                error={localErrors[f.key] ?? serverError(f)}
                readOnly={saving}
                onPick={(file) => void pickFile(f.key, file)}
              />
            ) : (
              <ConnectField
                key={f.key}
                field={f}
                value={values[f.key] ?? ''}
                link={fieldLink(f, fields, values)}
                error={localErrors[f.key] ?? serverError(f)}
                readOnly={saving}
                onChange={(v) => setField(f.key, v)}
              />
            ),
          )
        )}
        {step === 'fields' && method?.note !== undefined && <p className={styles.note}>{method.note}</p>}
      </form>
    </SidePane>
  );
}

/**
 * Registering the app first: a button that opens the provider's form with the desk's address filled in (for the
 * organization the person types, when they type one), and that address to copy into an app that already exists. The
 * organization only builds the link, so it is never sent with the setup fields.
 */
function AppRegistration({ registration, readOnly }: { registration: ConnectRegistrationDto; readOnly: boolean }) {
  const [owner, setOwner] = useState('');
  const { create, owner: forOwner, returnAddress } = registration;
  return (
    <div className={styles.registration}>
      {forOwner && (
        <Field label={`${forOwner.label} (optional)`} help={forOwner.help}>
          {({ id, describedBy }) => (
            <TextInput
              id={id}
              autoComplete="off"
              spellCheck={false}
              value={owner}
              readOnly={readOnly}
              aria-describedby={describedBy}
              onChange={(e) => setOwner(e.target.value)}
              // Enter here would send the form below, which is not filled in yet.
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.preventDefault();
              }}
            />
          )}
        </Field>
      )}
      <div className={styles.origin}>
        <Button
          className={styles.create}
          iconRight="external"
          href={registrationHref(registration, owner)}
          target="_blank"
          rel="noopener noreferrer"
        >
          {create.label}
        </Button>
        <p className={styles.note}>{create.help}</p>
      </div>
      <div className={styles.origin}>
        <CopyValue label={returnAddress.label} value={returnAddress.value} />
        <p className={styles.note}>{returnAddress.help}</p>
      </div>
    </div>
  );
}

/**
 * The pane title once a plugin is chosen: "Add connection" or "Reconnect", then the plugin's logo (its initials without
 * one) and its display name, so the person always sees which plugin they are setting up. Text from `ProviderDto` only.
 */
function PaneTitle({ mode, provider }: { mode: 'add' | 'reconnect'; provider: ProviderDto }) {
  return (
    <span className={styles.paneTitle}>
      {mode === 'add' && (
        <>
          <span>Add connection</span>
          <span aria-hidden="true" className={styles.sep}>
            ·
          </span>
        </>
      )}
      {mode === 'reconnect' && <span>Reconnect</span>}
      <ProviderMark provider={provider} size="sm" />
      <span className={styles.paneName}>{provider.displayName}</span>
    </span>
  );
}

export function ConnectField({
  field,
  value,
  link,
  error,
  readOnly,
  onChange,
}: {
  field: ConnectFieldDto;
  value: string;
  link: FieldLink | undefined;
  error: string | undefined;
  readOnly: boolean;
  onChange: (v: string) => void;
}) {
  const secret = field.type === 'secret';
  const help = [field.help, secret ? SECRET_HELP : undefined].filter((t) => t !== undefined).join(' ');
  const hasHelp = help !== '' || link !== undefined || (field.moreLinks?.length ?? 0) > 0;
  return (
    <Field
      label={fieldLabel(field)}
      {...(hasHelp && {
        help: (
          <>
            {help}
            <FieldLinks lead={help !== ''} link={link} more={field.moreLinks} />
          </>
        ),
      })}
      {...(error !== undefined && { error })}
    >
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

/** The links under a field's help: the primary one (or its hint), then the more links, each in a new tab. */
function FieldLinks({
  lead,
  link,
  more,
}: {
  lead: boolean;
  link: FieldLink | undefined;
  more: ConnectFieldDto['moreLinks'];
}) {
  return (
    <>
      {link?.kind === 'link' && <FieldAnchor lead={lead} label={link.label} href={link.href} />}
      {link?.kind === 'hint' && `${lead ? ' ' : ''}${link.text}`}
      {more?.map((l) => (
        <FieldAnchor key={`${l.label} ${l.url}`} lead label={l.label} href={l.url} />
      ))}
    </>
  );
}

function FieldAnchor({ lead, label, href }: { lead: boolean; label: string; href: string }) {
  return (
    <>
      {lead && ' '}
      <a className={styles.link} href={href} target="_blank" rel="noopener noreferrer">
        {label}
      </a>
    </>
  );
}

/** A `secret-file` field: one file pick, read in the browser; only the file name is ever shown. */
function ConnectFileField({
  field,
  file,
  link,
  error,
  readOnly,
  onPick,
}: {
  field: ConnectFieldDto;
  file: PickedFile | undefined;
  link: FieldLink | undefined;
  error: string | undefined;
  readOnly: boolean;
  onPick: (file: File | undefined) => void;
}) {
  const nameId = useId();
  return (
    <Field
      label={fieldLabel(field)}
      help={
        <>
          {field.help !== undefined ? `${field.help} ${SECRET_HELP}` : SECRET_HELP}
          <FieldLinks lead link={link} more={field.moreLinks} />
        </>
      }
      {...(error !== undefined && { error })}
    >
      {({ id, describedBy, invalid }) => (
        <>
          <input
            id={id}
            type="file"
            className={styles.file}
            accept={field.accept}
            disabled={readOnly}
            aria-describedby={[describedBy, file ? nameId : undefined].filter(Boolean).join(' ') || undefined}
            aria-invalid={invalid}
            onChange={(e) => onPick(e.target.files?.[0])}
          />
          {file && (
            <span id={nameId} className={styles.fileName}>
              {file.name}
            </span>
          )}
        </>
      )}
    </Field>
  );
}
