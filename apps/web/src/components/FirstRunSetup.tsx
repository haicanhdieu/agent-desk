import { useState } from 'react';
import { Banner, Button, Field, Icon, TextInput } from '@/ds';
import { LoginMethodDialog, type LoginMethodDialogProps } from '@/components/LoginMethodDialog';
import { ProviderMark } from '@/components/ProviderMark';
import type { SignInOffer } from '@/features/auth/signInOffers';
import styles from './FirstRunSetup.module.css';

export type FirstRunView =
  /** Step 1: the one-time setup code. */
  | { kind: 'code'; checking?: boolean; wrong?: boolean; onSubmit: (code: string) => void }
  /** Steps 2 and 3: the plugin picker, then the fields, in the page-embedded form. */
  | { kind: 'form'; form: Omit<LoginMethodDialogProps, 'mode' | 'variant' | 'onClose'> }
  /** The API answered 404: a method exists, or another operator won the race. */
  | { kind: 'closed' }
  /** The first method is created. */
  | { kind: 'done'; method: SignInOffer; onSignIn: (id: string) => void };

export interface FirstRunSetupProps {
  view: FirstRunView;
}

const noop = () => undefined;

/**
 * The panel on `/sign-in` while no login method row exists. The code lives in this component's state only: it is never
 * put in a URL, storage or a query key, and it is dropped when the code step is left.
 */
export function FirstRunSetup({ view }: FirstRunSetupProps) {
  if (view.kind === 'code') return <CodeStep {...view} />;
  if (view.kind === 'form') return <LoginMethodDialog {...view.form} mode="add" variant="embedded" onClose={noop} />;
  if (view.kind === 'closed') {
    return (
      <Banner tone="warn" live="assertive" icon={<Icon name="warning" size={18} />} title="Setup is closed.">
        Sign in, or ask a platform admin.
      </Banner>
    );
  }
  return (
    <div className={styles.panel}>
      <Banner tone="ok" live="polite" icon={<Icon name="check" size={18} />} title="Sign-in is ready">
        Sign in with an invited or platform admin email.
      </Banner>
      <Button variant="primary" size="lg" onClick={() => view.onSignIn(view.method.id)}>
        <ProviderMark kind={view.method.logo} label={view.method.name} size="sm" />
        Sign in with {view.method.name}
      </Button>
    </div>
  );
}

const SETUP_CODE_HELP =
  "On Kubernetes run: kubectl -n agentdesk get secret platform-login-setup-code -o jsonpath='{.data.value}' | base64 -d. " +
  'On the local stack run: node -p "require(\'./.agentdesk/fake/secrets/platform-login-setup-code.json\').value". It works once.';

function CodeStep({ checking, wrong, onSubmit }: Extract<FirstRunView, { kind: 'code' }>) {
  const [code, setCode] = useState('');
  const submit = () => {
    if (checking) return;
    onSubmit(code.trim());
  };
  return (
    <form
      noValidate
      className={styles.panel}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Field label="Setup code" help={SETUP_CODE_HELP} {...(wrong && { error: 'That setup code is not right.' })}>
        {({ id, describedBy, invalid }) => (
          <TextInput
            id={id}
            type="password"
            mono
            autoComplete="off"
            spellCheck={false}
            value={code}
            readOnly={checking}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            onChange={(e) => setCode(e.target.value)}
          />
        )}
      </Field>
      <div className={styles.row}>
        <Button variant="primary" disabled={checking} aria-busy={checking || undefined} onClick={submit}>
          {checking ? 'Checking…' : 'Continue'}
        </Button>
      </div>
    </form>
  );
}
