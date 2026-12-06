import { Banner, Button, Dialog, Icon } from '@/ds';
import styles from './RestoreDefaultDialog.module.css';

export interface RestoreDefaultDialogProps {
  open: boolean;
  state: 'idle' | 'restoring' | 'error';
  onConfirm: () => void;
  onCancel: () => void;
}

const noop = () => {};

/** Confirms replacing the custom system prompt with the built-in one. Text only, never HTML. */
export function RestoreDefaultDialog({ open, state, onConfirm, onCancel }: RestoreDefaultDialogProps) {
  const restoring = state === 'restoring';
  return (
    <Dialog
      open={open}
      title="Restore the default prompt?"
      onClose={restoring ? noop : onCancel}
      footer={
        <>
          <Button variant="ghost" disabled={restoring} onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" disabled={restoring} onClick={onConfirm}>
            {restoring ? 'Restoring…' : 'Restore default'}
          </Button>
        </>
      }
    >
      <div className={styles.body}>
        {state === 'error' && (
          <Banner
            tone="err"
            icon={<Icon name="warning" size={16} />}
            live="assertive"
            title="Could not restore. Nothing was applied."
          >
            Try again.
          </Banner>
        )}
        <p className={styles.text}>Your custom prompt is replaced by the built-in one. This applies to new runs.</p>
      </div>
    </Dialog>
  );
}
