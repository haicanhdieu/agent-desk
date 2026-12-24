import { useId } from 'react';
import {
  CreateEnvSecretRequest,
  GATEWAY_METHODS,
  secretChangeNeedsValue,
  type GatewayAttach,
  type GatewaySpec,
  type SecretMode,
} from '@agentdesk/contracts';
import { Checkbox, Field, LabelInput, RadioCard, SegmentedControl, TextInput } from '@/ds';
import styles from './SecretModeFields.module.css';

export { GATEWAY_METHODS, secretChangeNeedsValue };
export type { GatewayAttach, GatewaySpec, SecretMode };

export const SECRET_MODE_LABEL: Record<SecretMode, string> = {
  gateway: 'Gateway',
  setup_only: 'Setup only',
  exposed: 'Exposed',
};

/** What the form holds. Gateway sub-fields stay here when the person switches mode and back; only the picked mode's fields are sent. */
export interface SecretModeDraft {
  mode?: SecretMode;
  hosts: string[];
  attachKind: GatewayAttach['kind'];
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
  attachKind: 'header',
  header: 'Authorization',
  scheme: 'Bearer',
  username: '',
  param: '',
  methods: [],
};

export function draftOf(mode: SecretMode | undefined, gateway?: GatewaySpec | null): SecretModeDraft {
  if (!gateway) return { ...emptySecretModeDraft, mode };
  const a = gateway.attach;
  return {
    mode,
    hosts: [...gateway.hosts],
    attachKind: a.kind,
    header: a.kind === 'header' ? a.name : emptySecretModeDraft.header,
    scheme: a.kind === 'header' ? (a.scheme ?? '') : emptySecretModeDraft.scheme,
    username: a.kind === 'basic' ? (a.username ?? '') : '',
    param: a.kind === 'query' ? a.name : '',
    methods: [...(gateway.methods ?? [])],
  };
}

export function gatewayOf(d: SecretModeDraft): GatewaySpec {
  const attach: GatewayAttach =
    d.attachKind === 'header'
      ? { kind: 'header', name: d.header.trim(), ...(d.scheme.trim() ? { scheme: d.scheme.trim() } : {}) }
      : d.attachKind === 'basic'
        ? { kind: 'basic', ...(d.username.trim() ? { username: d.username.trim() } : {}) }
        : { kind: 'query', name: d.param.trim() };
  return {
    hosts: d.hosts,
    attach,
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
          if (d.attachKind === 'query') errors.param ??= issue.message;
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

export interface SecretModeFieldsProps {
  value: SecretModeDraft;
  onChange(value: SecretModeDraft): void;
  /** Exposed is not pickable. `reason` shows under it; without one (policy read loading) it is disabled with no reason. */
  exposedDisabled?: { reason?: string };
  /** Under the legend, e.g. when an Exposed secret must move under Forbidden. */
  help?: string;
  errors?: SecretModeErrors;
}

/** The mode cards of a runner secret ("How runs get it") and, for Gateway, its hosts, attach shape and methods. */
export function SecretModeFields({ value, onChange, exposedDisabled, help, errors = {} }: SecretModeFieldsProps) {
  const set = (patch: Partial<SecretModeDraft>) => onChange({ ...value, ...patch });
  const id = useId();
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
            label="Hosts"
            help="1 to 10 host names, for example registry.npmjs.org. Press Enter after each."
            error={errors.hosts}
          >
            {({ id, describedBy, invalid }) => (
              <LabelInput
                id={id}
                aria-describedby={describedBy}
                aria-invalid={invalid}
                labels={value.hosts}
                onAdd={(host) => set({ hosts: [...value.hosts, host] })}
                onRemove={(host) => set({ hosts: value.hosts.filter((h) => h !== host) })}
              />
            )}
          </Field>
          <Field label="Send it as" labelAs="span">
            {({ labelId }) => (
              <SegmentedControl
                aria-labelledby={labelId}
                value={value.attachKind}
                options={[
                  { value: 'header', label: 'Header' },
                  { value: 'basic', label: 'Basic' },
                  { value: 'query', label: 'Query' },
                ]}
                onChange={(attachKind) => set({ attachKind })}
              />
            )}
          </Field>
          <div className={styles.slot}>
            {value.attachKind === 'header' && (
              <>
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
              </>
            )}
            {value.attachKind === 'basic' && (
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
            {value.attachKind === 'query' && (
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
          <fieldset className={styles.group}>
            <legend className={styles.legend}>Methods</legend>
            <p className={styles.help}>Leave all unticked to add the value for every method.</p>
            <div className={styles.methods}>
              {GATEWAY_METHODS.map((m) => (
                <Checkbox
                  key={m}
                  label={m}
                  checked={value.methods.includes(m)}
                  onChange={(on) => set({ methods: on ? [...value.methods, m] : value.methods.filter((x) => x !== m) })}
                />
              ))}
            </div>
          </fieldset>
        </div>
      )}
    </div>
  );
}
