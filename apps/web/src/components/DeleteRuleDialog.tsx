import { Banner, Button, Dialog, Icon } from '@/ds';
import styles from './DeleteRuleDialog.module.css';

export type DeleteRuleDialogProps = {
  /** The spawner's name as the list shows it (a command spawner with no name shows its command). */
  name: string;
  onKeep: () => void;
  onDelete: () => void;
} & (
  | { state: 'confirm' | 'deleting' }
  /** `error`: the problem title and the request id. */
  | { state: 'error'; error: { title: string; requestId?: string } }
);

/** Confirm deleting one spawner. Its runs stay. Always open: mount it while it is wanted; focus returns to the opener. */
export function DeleteRuleDialog(props: DeleteRuleDialogProps) {
  const { state, name, onKeep, onDelete } = props;
  const deleting = state === 'deleting';
  return (
    <Dialog
      open
      title={<span className={styles.dialogName}>{`Delete the spawner ${name}?`}</span>}
      onClose={deleting ? () => undefined : onKeep}
      footer={
        <>
          <Button variant="ghost" disabled={deleting} onClick={onKeep}>
            Keep it
          </Button>
          <Button
            variant="solid-danger"
            icon="trash"
            disabled={deleting}
            aria-busy={deleting || undefined}
            onClick={onDelete}
          >
            {deleting ? 'Deleting…' : 'Delete spawner'}
          </Button>
        </>
      }
    >
      <div className={styles.dialogBody}>
        <p className={styles.dialogText}>Runs it started stay on the Runs page.</p>
        {props.state === 'error' && (
          <Banner tone="err" icon={<Icon name="warning" size={16} />} live="assertive" title={props.error.title}>
            {props.error.requestId && <span>Request ID: {props.error.requestId}</span>}
          </Banner>
        )}
      </div>
    </Dialog>
  );
}
