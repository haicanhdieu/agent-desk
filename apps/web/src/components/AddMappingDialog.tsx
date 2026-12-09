import { useState } from 'react';
import { Banner, Button, Dialog, Field, Icon, TextInput } from '@/ds';
import { MemberPicker, type MemberPickerProps } from './MemberPicker';
import { ProviderUserPicker, type ProviderUserPickerProps } from './ProviderUserPicker';
import styles from './AddMappingDialog.module.css';

/** The longest provider user id the API takes (BR-5). */
export const MAX_PROVIDER_USER_ID = 255;

const noop = () => undefined;

export interface AddMappingDialogProps {
  /** The provider's display name, as the copy says it ("GitHub"). */
  provider: string;
  orgName: string;
  /** Step 1, from the list: the connection's directory, server-searched, 50 at most. */
  providerUsers: Omit<ProviderUserPickerProps, 'provider' | 'invalid' | 'describedBy' | 'readOnly' | 'closed' | 'id'>;
  /** Step 2: the org's members. */
  members: Omit<MemberPickerProps, 'invalid' | 'describedBy' | 'orgName' | 'readOnly' | 'closed' | 'id'>;
  /** Step 1, by hand, where the provider allows it: a login or id typed, then looked up. */
  typed: {
    allowed: boolean;
    active: boolean;
    value: string;
    lookingUp: boolean;
    onChange: (value: string) => void;
    onActiveChange: (active: boolean) => void;
    onLookUp: () => void;
  };
  /** The provider refused the connection: nothing can be listed or saved until it is connected again. */
  reauthorization: { connectionsHref?: string } | null;
  /** The server's word for each field it refused (already worded for the person). */
  errors: Partial<Record<'providerUser' | 'user', string>>;
  /** The save failed as a whole; `requestId` is the support reference. */
  formError?: { requestId?: string };
  /** The save is in flight: the fields are read only and the dialog cannot be closed. */
  saving: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}

/**
 * "Map a <Provider> user": choose a provider user (from the connection's list, or typed), choose an Agent Desk
 * member, Save. Presentational: the route owns the lists, the lookup and the request.
 */
export function AddMappingDialog(p: AddMappingDialogProps) {
  const { provider, typed, saving, reauthorization } = p;
  const [attempted, setAttempted] = useState(false);
  const listFailed = p.providerUsers.state.kind === 'error';
  const locked = saving || reauthorization !== null;

  const providerChosen = typed.active ? typed.value.trim() !== '' : p.providerUsers.picked !== null;
  const tooLong = typed.active && typed.value.length > MAX_PROVIDER_USER_ID;
  const userChosen = p.members.picked !== null;

  const providerError =
    p.errors.providerUser ??
    (attempted && !providerChosen
      ? typed.active
        ? `Enter a ${provider} login or id.`
        : `Choose a ${provider} user.`
      : attempted && tooLong
        ? `Use at most ${MAX_PROVIDER_USER_ID} characters.`
        : undefined);
  const userError = p.errors.user ?? (attempted && !userChosen ? 'Choose an Agent Desk user.' : undefined);

  const submit = () => {
    // The parent flips `saving` synchronously on submit, which blocks a second click.
    if (locked) return;
    setAttempted(true);
    if (!providerChosen || tooLong || !userChosen) return;
    p.onSubmit();
  };

  return (
    <Dialog
      open
      title={`Map a ${provider} user`}
      onClose={saving ? noop : p.onCancel}
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={p.onCancel}>
            Cancel
          </Button>
          <Button variant="primary" disabled={locked} aria-busy={saving || undefined} onClick={submit}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <div className={styles.body}>
        {p.formError && (
          <Banner
            tone="err"
            icon={<Icon name="warning" size={16} />}
            live="assertive"
            title="Could not save the mapping"
          >
            {p.formError.requestId && (
              <span className={styles.request}>
                Request ID: <code className="mono">{p.formError.requestId}</code>
              </span>
            )}
          </Banner>
        )}
        {reauthorization && (
          <Banner
            tone="warn"
            icon={<Icon name="warning" size={16} />}
            live="polite"
            centered
            title={`${provider} no longer accepts this connection.`}
            actions={
              reauthorization.connectionsHref !== undefined ? (
                <Button href={reauthorization.connectionsHref}>Open Connections</Button>
              ) : undefined
            }
          >
            Reconnect it in Connections, then map users.
          </Banner>
        )}
        {typed.active ? (
          <Field
            label={`${provider} login or id`}
            help="Use the stable id, not the display name. The login is only a label."
            {...(providerError !== undefined ? { error: providerError } : {})}
          >
            {({ id, describedBy, invalid }) => (
              <>
                <div className={styles.lookup}>
                  <TextInput
                    mono
                    id={id}
                    value={typed.value}
                    autoComplete="off"
                    spellCheck={false}
                    readOnly={locked || typed.lookingUp}
                    aria-invalid={invalid ? true : undefined}
                    aria-describedby={describedBy}
                    onChange={(e) => typed.onChange(e.target.value)}
                  />
                  <Button
                    disabled={locked || typed.lookingUp || typed.value.trim() === ''}
                    aria-busy={typed.lookingUp || undefined}
                    onClick={typed.onLookUp}
                  >
                    {typed.lookingUp ? 'Looking up…' : 'Look up'}
                  </Button>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  className={styles.switch}
                  disabled={locked}
                  onClick={() => typed.onActiveChange(false)}
                >
                  Search the list instead
                </Button>
              </>
            )}
          </Field>
        ) : (
          <Field
            label={`${provider} user`}
            help="Use the stable id, not the display name. The login is only a label."
            {...(providerError !== undefined ? { error: providerError } : {})}
          >
            {({ id, describedBy, invalid }) => (
              <>
                {listFailed && p.providerUsers.state.kind === 'error' && (
                  <Banner
                    tone="err"
                    icon={<Icon name="warning" size={16} />}
                    live="assertive"
                    centered
                    title={`${provider} could not be reached. Try again.`}
                    actions={
                      <Button size="sm" onClick={p.providerUsers.state.onRetry}>
                        Retry
                      </Button>
                    }
                  />
                )}
                <ProviderUserPicker
                  {...p.providerUsers}
                  id={id}
                  provider={provider}
                  invalid={invalid}
                  describedBy={describedBy}
                  readOnly={locked}
                  closed={listFailed}
                />
                {typed.allowed && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className={styles.switch}
                    disabled={locked && !reauthorization}
                    onClick={() => typed.onActiveChange(true)}
                  >
                    Enter a login or id
                  </Button>
                )}
              </>
            )}
          </Field>
        )}
        <Field label="Agent Desk user" {...(userError !== undefined ? { error: userError } : {})}>
          {({ id, describedBy, invalid }) => (
            <MemberPicker
              {...p.members}
              id={id}
              orgName={p.orgName}
              invalid={invalid}
              describedBy={describedBy}
              readOnly={locked}
              copy={{ placeholder: 'Search by name or handle', noMatch: (q) => `No member matches "${q}".` }}
            />
          )}
        </Field>
      </div>
    </Dialog>
  );
}
