import { Banner, Button, Dialog, Icon } from '@/ds';
import styles from './DeleteRunnerDialog.module.css';

interface DeleteRunnerDialogBase {
  name: string;
  onKeep: () => void;
  onDelete: () => void;
}

export type DeleteRunnerDialogProps = DeleteRunnerDialogBase &
  (
    | { state: 'confirm' | 'deleting' }
    /** The default runner: refused before any request. */
    | { state: 'blockedDefault' }
    /**
     * Spawners pick it: refused before any request. `names` are the first spawner names (up to 5) when the rules list
     * is loaded and readable; without them the dialog gives the count only.
     */
    | { state: 'blockedSpawners'; spawners: { count: number; names?: string[] } }
    /** A run still uses it (not final, paused, or a kept session that can be reopened). */
    | { state: 'blockedRuns' }
    /** A 409 at delete time (a spawner picked it or a run started since the list loaded): the API's own words. */
    | { state: 'blockedServer'; reason: { title: string; detail: string } }
    /** `error`: the problem title and the request id. */
    | { state: 'error'; error: { title: string; requestId?: string } }
  );

const SHOWN_NAMES = 5;

/** "a, b, c, d, e and 2 more", or "a, b and c" when every name is shown. */
function spawnerList(names: string[], count: number): string {
  const shown = names.slice(0, SHOWN_NAMES);
  const more = count - shown.length;
  if (more > 0) return `${shown.join(', ')} and ${more} more`;
  if (shown.length <= 1) return shown.join('');
  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

/** Confirm deleting one runner, or say why it cannot be deleted. Always open: mount it while it is wanted. Text only. */
export function DeleteRunnerDialog(props: DeleteRunnerDialogProps) {
  const { state, name, onKeep, onDelete } = props;
  const deleting = state === 'deleting';
  const blocked = state.startsWith('blocked');
  const warn = (title: string, text: string) => (
    <Banner tone="warn" icon={<Icon name="warning" size={16} />} title={title}>
      {text}
    </Banner>
  );
  return (
    <Dialog
      open
      title={<span className={styles.dialogName}>{`Delete the runner ${name}?`}</span>}
      onClose={deleting ? () => undefined : onKeep}
      footer={
        blocked ? (
          <Button onClick={onKeep}>Close</Button>
        ) : (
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
              {deleting ? 'Deleting…' : 'Delete runner'}
            </Button>
          </>
        )
      }
    >
      <div className={styles.dialogBody}>
        <p className={styles.dialogText}>
          Its variables, secrets and setup script go with it. Runs it started keep its name.
        </p>
        {props.state === 'blockedDefault' &&
          warn(`${name} is the default runner`, 'Make another runner the default first, then delete this one.')}
        {props.state === 'blockedSpawners' &&
          warn(
            props.spawners.count === 1
              ? 'A spawner uses this runner'
              : `${props.spawners.count} spawners use this runner`,
            props.spawners.names && props.spawners.names.length > 0
              ? `Move ${spawnerList(props.spawners.names, props.spawners.count)} to another runner under Where, then delete this one.`
              : `Move ${props.spawners.count === 1 ? 'it' : 'them'} to another runner under Where, then delete this one.`,
          )}
        {props.state === 'blockedRuns' &&
          warn(`${name} has runs still going`, 'Wait for them to finish, or stop them, then delete this runner.')}
        {props.state === 'blockedServer' && warn(props.reason.title, props.reason.detail)}
        {props.state === 'error' && (
          <Banner tone="err" icon={<Icon name="warning" size={16} />} live="assertive" title={props.error.title}>
            {props.error.requestId && <span>Request ID: {props.error.requestId}</span>}
          </Banner>
        )}
      </div>
    </Dialog>
  );
}
