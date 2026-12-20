import { useState } from 'react';
import { Banner, Button, Dialog, Field, Icon, TextInput } from '@/ds';
import { RUNNER_NAME_MAX, RUNNERS_MAX_PER_PROJECT } from '@agentdesk/contracts';
import styles from './RunnerDialog.module.css';

/** Kept under their old names for the callers of this component; the values come from the contract. */
export { RUNNER_NAME_MAX };
export const RUNNERS_MAX = RUNNERS_MAX_PER_PROJECT;

export interface RunnerDialogProps {
  /** `new`: a blank runner; `duplicate`: a copy of `sourceName`. */
  mode: 'new' | 'duplicate';
  /** The runner being copied (duplicate). */
  sourceName?: string;
  /** The name the field starts with; a duplicate defaults to "<source> copy". */
  initialName?: string;
  /** The create request is in flight. */
  saving?: boolean;
  /** The name was refused (taken, too long); the typed name stays. */
  nameError?: string;
  /** The project already has the most runners: no submit button. */
  limitReached?: boolean;
  /** A refused request that belongs to no field: the problem title and the request id. */
  error?: { title: string; requestId?: string };
  onCancel(): void;
  onSubmit(name: string): void;
}

/** The name problem the form can see before it asks the API. */
function nameProblem(name: string): string | undefined {
  const trimmed = name.trim();
  if (trimmed === '') return 'Give the runner a name.';
  if (trimmed.length > RUNNER_NAME_MAX) return `Use ${RUNNER_NAME_MAX} characters or fewer.`;
  return undefined;
}

/** New runner and Duplicate: asks for the name only. Always open: mount it while it is wanted. */
export function RunnerDialog({
  mode,
  sourceName = '',
  initialName,
  saving = false,
  nameError,
  limitReached = false,
  error,
  onCancel,
  onSubmit,
}: RunnerDialogProps) {
  const duplicate = mode === 'duplicate';
  const [name, setName] = useState(initialName ?? (duplicate ? `${sourceName} copy` : ''));
  const [tried, setTried] = useState(false);
  const problem = tried ? nameProblem(name) : undefined;
  const submit = () => {
    setTried(true);
    if (nameProblem(name) === undefined) onSubmit(name.trim());
  };
  return (
    <Dialog
      open
      title={<span className={styles.title}>{duplicate ? `Duplicate ${sourceName}` : 'New runner'}</span>}
      onClose={saving ? () => undefined : onCancel}
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={onCancel}>
            Cancel
          </Button>
          {!limitReached && (
            <Button variant="primary" disabled={saving} aria-busy={saving || undefined} onClick={submit}>
              {duplicate ? 'Duplicate runner' : 'Create runner'}
            </Button>
          )}
        </>
      }
    >
      <div className={styles.body}>
        {limitReached ? (
          <Banner tone="warn" icon={<Icon name="warning" size={16} />} live="polite">
            This project has {RUNNERS_MAX} runners, the most it can have. Delete one to add another.
          </Banner>
        ) : (
          <>
            {duplicate && (
              <p className={styles.text}>
                Copies its size, variables, secrets and setup script (as version 1). Secret values are copied on the
                server and never shown.
              </p>
            )}
            <Field
              label="Name"
              help="Shown under Where on each spawner and on every run it starts."
              error={nameError ?? problem}
            >
              {({ id, describedBy, invalid }) => (
                <TextInput
                  id={id}
                  aria-describedby={describedBy}
                  aria-invalid={invalid}
                  value={name}
                  disabled={saving}
                  onChange={(e) => setName(e.target.value)}
                />
              )}
            </Field>
          </>
        )}
        {error && (
          <Banner tone="err" icon={<Icon name="warning" size={16} />} live="assertive" title={error.title}>
            {error.requestId && <span>Request ID: {error.requestId}</span>}
          </Banner>
        )}
      </div>
    </Dialog>
  );
}
