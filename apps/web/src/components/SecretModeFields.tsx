import { useId, useState } from 'react';
import {
  CreateEnvSecretRequest,
  GATEWAY_METHODS,
  secretChangeNeedsValue,
  type GatewayAttach,
  type GatewaySpec,
  type SecretMode,
} from '@agentdesk/contracts';
import { Checkbox, Field, LabelInput, RadioCard, Select, TextInput } from '@/ds';
import styles from './SecretModeFields.module.css';

export { GATEWAY_METHODS, secretChangeNeedsValue };
export type { GatewayAttach, GatewaySpec, SecretMode };

export const SECRET_MODE_LABEL: Record<SecretMode, string> = {
  gateway: 'Gateway',
  setup_only: 'Setup only',
  exposed: 'Exposed',
};

/** The ready-made ways a site takes the value, in list order. Only `custom` has free typing of a header. */
const CHOICES = [
  { value: 'bearer', label: 'Bearer token' },
  { value: 'apikey', label: 'API key header' },
  { value: 'basic', label: 'Basic auth' },
  { value: 'query', label: 'URL parameter' },
  { value: 'custom', label: 'Custom' },
] as const;

type Choice = (typeof CHOICES)[number]['value'];

const BEARER = { kind: 'header', name: 'Authorization', scheme: 'Bearer' } as const;
const API_KEY = { kind: 'header', name: 'X-API-Key' } as const;

/** What the form holds. Gateway sub-fields stay here when the person switches mode and back; only the picked mode's fields are sent. */
export interface SecretModeDraft {
  mode?: SecretMode;
  hosts: string[];
  choice: Choice;
  header: string;
  scheme: string;
  username: string;
  param: string;
  methods: string[];
}

export interface SecretModeErrors {
  mode?: string;
  hosts?: string;
  header?: string;
  scheme?: string;
  username?: string;
  param?: string;
}

export const emptySecretModeDraft: SecretModeDraft = {
  hosts: [],
  choice: 'bearer',
  header: '',
  scheme: '',
  username: '',
  param: 'api_key',
  methods: [],
};

/** The choice whose attach is exactly the saved one; header names and prefixes compare as the contract does. */
function choiceOf(a: GatewayAttach): Choice {
  if (a.kind !== 'header') return a.kind;
  if (a.name === BEARER.name && a.scheme === BEARER.scheme) return 'bearer';
  if (a.name === API_KEY.name && !a.scheme) return 'apikey';
  return 'custom';
}

export function draftOf(mode: SecretMode | undefined, gateway?: GatewaySpec | null): SecretModeDraft {
  if (!gateway) return { ...emptySecretModeDraft, mode };
  const a = gateway.attach;
  const choice = choiceOf(a);
  return {
    mode,
    hosts: [...gateway.hosts],
    choice,
    header: choice === 'custom' && a.kind === 'header' ? a.name : '',
    scheme: choice === 'custom' && a.kind === 'header' ? (a.scheme ?? '') : '',
    username: a.kind === 'basic' ? (a.username ?? '') : '',
    param: a.kind === 'query' ? a.name : emptySecretModeDraft.param,
    methods: [...(gateway.methods ?? [])],
  };
}

function attachOf(d: SecretModeDraft): GatewayAttach {
  switch (d.choice) {
    case 'bearer':
      return BEARER;
    case 'apikey':
      return API_KEY;
    case 'basic':
      return { kind: 'basic', ...(d.username.trim() ? { username: d.username.trim() } : {}) };
    case 'query':
      return { kind: 'query', name: d.param.trim() };
    case 'custom':
      return { kind: 'header', name: d.header.trim(), ...(d.scheme.trim() ? { scheme: d.scheme.trim() } : {}) };
  }
}

export function gatewayOf(d: SecretModeDraft): GatewaySpec {
  return {
    hosts: d.hosts,
    attach: attachOf(d),
    ...(d.methods.length > 0 ? { methods: GATEWAY_METHODS.filter((m) => d.methods.includes(m)) } : {}),
  };
}

/**
 * Field errors from the contracts request schema, so the form shows the exact messages the API would: the draft is
 * parsed as a create request (the value is not this form's) and each issue path is mapped to its field.
 */
export function validateSecretMode(d: SecretModeDraft): SecretModeErrors | null {
  const errors: SecretModeErrors = {};
  if (!d.mode) errors.mode = 'Pick how runs get this secret.';
  else {
    const gateway = d.mode === 'gateway' ? gatewayOf(d) : undefined;
    const parsed = CreateEnvSecretRequest.safeParse({
      name: 'FIELD_CHECK',
      value: 'field-check-value',
      mode: d.mode,
      ...(gateway ? { gateway } : {}),
    });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const [root, key, sub] = issue.path;
        if (root !== 'gateway') continue;
        if (key === 'hosts') errors.hosts ??= issue.message;
        else if (key === 'attach' && sub === 'name') {
          if (d.choice === 'query') errors.param ??= issue.message;
          else errors.header ??= issue.message;
        } else if (key === 'attach' && sub === 'scheme') errors.scheme ??= issue.message;
        else if (key === 'attach' && sub === 'username') errors.username ??= issue.message;
      }
    }
  }
  return Object.keys(errors).length > 0 ? errors : null;
}

const DESCRIPTION: Record<SecretMode, string> = {
  gateway: 'The agent sees a placeholder. Agent Desk adds the real value to HTTPS requests to the hosts you list.',
  setup_only: 'Only the setup script gets it, and it is gone before the agent starts. Files the script writes stay.',
  exposed:
    'The setup script and the agent read the real value. Use it only for what cannot go through the gateway, such as a database password or an SSH key.',
};

const MODES: SecretMode[] = ['gateway', 'setup_only', 'exposed'];

/**
 * A full URL becomes its host and written port; anything else is kept for the contract to judge. Not `new URL`, which
 * drops a written :443 and rewrites some host names.
 */
function siteOf(entry: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#]*@)?([^/?#]+)/i.exec(entry)?.[1] ?? entry;
}

/** What the request must look like for the real value to be added. It names the secret, never its value. */
function scriptSends(d: SecretModeDraft, name: string): string {
  const attach = attachOf(d);
  const placeholder = `$${name.trim() || 'NAME'}`;
  switch (attach.kind) {
    case 'header':
      return `${attach.name || '<header name>'}: ${attach.scheme ? `${attach.scheme} ` : ''}${placeholder}`;
    case 'basic':
      return `${attach.username ? `user ${attach.username}, ` : ''}password ${placeholder}`;
    case 'query':
      return `https://${d.hosts[0] ?? '<first site>'}/…?${attach.name || '<parameter>'}=${placeholder}`;
  }
}

export interface SecretModeFieldsProps {
  value: SecretModeDraft;
  onChange(value: SecretModeDraft): void;
  /** The secret's name, for the "Your script sends" line. `$NAME` stands in while it is empty. */
  name?: string;
  /** Exposed is not pickable. `reason` shows under it; without one (policy read loading) it is disabled with no reason. */
  exposedDisabled?: { reason?: string };
  /** Under the legend, e.g. when an Exposed secret must move under Forbidden. */
  help?: string;
  errors?: SecretModeErrors;
}

/** The mode cards of a runner secret ("How runs get it") and, for Gateway, its sites, how the site takes it and methods. */
export function SecretModeFields({
  value,
  onChange,
  name = '',
  exposedDisabled,
  help,
  errors = {},
}: SecretModeFieldsProps) {
  const set = (patch: Partial<SecretModeDraft>) => onChange({ ...value, ...patch });
  const id = useId();
  // Decided once, from what was saved: ticking or unticking never opens or closes the section.
  const [methodsOpen] = useState(() => value.methods.length > 0);
  const helpId = `${id}-help`;
  const errorId = `${id}-error`;
  const describedBy = [help ? helpId : '', errors.mode ? errorId : ''].filter(Boolean).join(' ') || undefined;
  return (
    <div className={styles.root}>
      <fieldset className={styles.group} aria-describedby={describedBy}>
        <legend className={styles.legend}>How runs get it</legend>
        {help && (
          <p id={helpId} className={styles.help}>
            {help}
          </p>
        )}
        <div className={styles.cards}>
          {MODES.map((mode) => {
            const disabled = mode === 'exposed' && exposedDisabled !== undefined;
            const reason = disabled ? exposedDisabled?.reason : undefined;
            return (
              <RadioCard
                key={mode}
                type="radio"
                name="secret-mode"
                checked={value.mode === mode}
                disabled={disabled}
                onChange={() => set({ mode })}
                title={SECRET_MODE_LABEL[mode]}
                description={reason ? `${DESCRIPTION[mode]} ${reason}` : DESCRIPTION[mode]}
              />
            );
          })}
        </div>
        {errors.mode && (
          <span id={errorId} className={styles.error}>
            {errors.mode}
          </span>
        )}
      </fieldset>

      {value.mode === 'gateway' && (
        <div className={styles.gateway}>
          <Field
            label="Sites that need it"
            help="Paste a URL or type a host name, then press Enter. Up to 10."
            error={errors.hosts}
          >
            {({ id, describedBy, invalid }) => (
              <LabelInput
                id={id}
                aria-describedby={describedBy}
                aria-invalid={invalid}
                labels={value.hosts}
                addOnBlur
                onAdd={(entry) => set({ hosts: [...value.hosts, siteOf(entry)] })}
                onRemove={(host) => {
                  const last = value.hosts.lastIndexOf(host);
                  set({ hosts: value.hosts.filter((_, i) => i !== last) });
                }}
              />
            )}
          </Field>
          <div className={styles.slot}>
            <Field label="How the site takes it">
              {({ id }) => (
                <Select
                  id={id}
                  value={value.choice}
                  onChange={(e) => {
                    const picked = CHOICES.find((c) => c.value === e.target.value);
                    if (picked) set({ choice: picked.value });
                  }}
                >
                  {CHOICES.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            {value.choice === 'basic' && (
              <Field label="User name (optional)" error={errors.username}>
                {({ id, describedBy, invalid }) => (
                  <TextInput
                    id={id}
                    mono
                    aria-describedby={describedBy}
                    aria-invalid={invalid}
                    autoComplete="off"
                    spellCheck={false}
                    value={value.username}
                    onChange={(e) => set({ username: e.target.value })}
                  />
                )}
              </Field>
            )}
            {value.choice === 'query' && (
              <Field label="Parameter name" error={errors.param}>
                {({ id, describedBy, invalid }) => (
                  <TextInput
                    id={id}
                    mono
                    aria-describedby={describedBy}
                    aria-invalid={invalid}
                    autoComplete="off"
                    spellCheck={false}
                    value={value.param}
                    onChange={(e) => set({ param: e.target.value })}
                  />
                )}
              </Field>
            )}
          </div>
          {value.choice === 'custom' && (
            <div className={styles.slot}>
              <Field label="Header name" error={errors.header}>
                {({ id, describedBy, invalid }) => (
                  <TextInput
                    id={id}
                    mono
                    aria-describedby={describedBy}
                    aria-invalid={invalid}
                    autoComplete="off"
                    spellCheck={false}
                    value={value.header}
                    onChange={(e) => set({ header: e.target.value })}
                  />
                )}
              </Field>
              <Field label="Prefix (optional)" help="For example Bearer." error={errors.scheme}>
                {({ id, describedBy, invalid }) => (
                  <TextInput
                    id={id}
                    mono
                    aria-describedby={describedBy}
                    aria-invalid={invalid}
                    autoComplete="off"
                    spellCheck={false}
                    value={value.scheme}
                    onChange={(e) => set({ scheme: e.target.value })}
                  />
                )}
              </Field>
            </div>
          )}
          <p className={styles.sends} aria-live="polite" aria-atomic="true">
            <span className={styles.sendsLabel}>Your script sends</span>{' '}
            <code className="mono">{scriptSends(value, name)}</code>
          </p>
          <details open={methodsOpen}>
            <summary className={styles.summary}>
              Limit to some methods
              {/* A closed section must still say that the secret is limited. */}
              {value.methods.length > 0 && <span> ({gatewayOf(value).methods?.join(', ')})</span>}
            </summary>
            <fieldset className={styles.group}>
              <legend className="sr-only">Methods</legend>
              <p className={styles.help}>Leave all unticked to add the value for every method.</p>
              <div className={styles.methods}>
                {GATEWAY_METHODS.map((m) => (
                  <Checkbox
                    key={m}
                    label={m}
                    checked={value.methods.includes(m)}
                    onChange={(on) =>
                      set({ methods: on ? [...value.methods, m] : value.methods.filter((x) => x !== m) })
                    }
                  />
                ))}
              </div>
            </fieldset>
          </details>
        </div>
      )}
    </div>
  );
}
