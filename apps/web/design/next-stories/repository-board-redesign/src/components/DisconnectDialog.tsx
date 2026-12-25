import { Banner, Button, Dialog, Icon } from '@/ds';
import { disconnectCopy, repositoryBoardCopy } from '../mocks/connection';
import styles from '@/components/ConnectPane.module.css';

export interface DisconnectDialogProps {
  open: boolean;
  /**
   * `disconnect`: remove a connection (Connections page). `clear`: clear one section (Repository and board).
   * `remove`: "Remove from project" in a side's Edit pane.
   */
  mode: 'disconnect' | 'clear' | 'remove';
  /** The provider's display name. */
  provider: string;
  /** The sections the connection serves; `disconnect` names them. */
  serves: { code: boolean; board: boolean };
  /** The section a `clear` or `remove` clears. */
  side?: 'code' | 'board';
  /** A section that will be cleared is in Webhook mode: the old webhook stays at the provider. */
  webhookNote: boolean;
  /** The read that tells whether a section is in Webhook mode: Disconnect waits for it, and stays off when it fails. */
  webhookCheck?: 'checking' | 'failed';
  /** The request is in flight: the dialog cannot be closed. */
  busy: boolean;
  /** The server refused with 409: runs are still in progress. */
  refusal?: { runsInProgress: number; runsHref: string };
  /** The provider's webhook is managed by Agent Desk: it is removed with the connection or section. */
  managedWebhook?: boolean;
  /** Which note set to show; `mode` still decides the dialog's title and actions. */
  variant?: 'disconnect' | 'clear';
  onConfirm: () => void;
  onCancel: () => void;
}

const noop = () => undefined;

/** Notes for a provider whose webhook Agent Desk manages (the provider is named by display name only). */
const managedNotes = {
  disconnect: (p: string) =>
    `Agent Desk also removes its webhook from ${p}. If ${p} cannot be reached, delete it there.`,
  clear: (p: string) => `The webhook stays at ${p}. Remove it with Configure webhook on Connections.`,
} as const;

/** The confirm of Disconnect (Connections) and of Clear (Repository and board). A refusal keeps it open. */
export function DisconnectDialog({
  open,
  mode,
  provider,
  serves,
  side,
  webhookNote,
  webhookCheck,
  managedWebhook,
  variant,
  busy,
  refusal,
  onConfirm,
  onCancel,
}: DisconnectDialogProps) {
  const removing = mode === 'remove';
  const clear = mode === 'clear';
  const noteClear = (variant ?? mode) === 'clear';
  const check = managedWebhook ? undefined : webhookCheck;
  const target = side ?? 'code';
  const title = removing
    ? repositoryBoardCopy.remove.title[target]
    : clear
      ? disconnectCopy.clearTitle[target]
      : disconnectCopy.disconnectTitle(provider);
  const confirm = removing ? repositoryBoardCopy.remove.confirm : clear ? 'Clear' : 'Disconnect';
  const busyLabel = removing ? repositoryBoardCopy.remove.busy : clear ? 'Clearing…' : 'Disconnecting…';
  return (
    <Dialog
      open={open}
      title={title}
      onClose={busy ? noop : onCancel}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={busy || check !== undefined}
            aria-busy={busy || undefined}
            onClick={onConfirm}
          >
            {busy ? busyLabel : confirm}
          </Button>
        </>
      }
    >
      <div className={styles.body}>
        {refusal && (
          <Banner
            tone="err"
            icon={<Icon name="warning" size={16} />}
            live="assertive"
            actions={
              <Button size="sm" href={refusal.runsHref}>
                {disconnectCopy.viewRuns}
              </Button>
            }
          >
            {disconnectCopy.refusal(refusal.runsInProgress)}
          </Banner>
        )}
        <p className={styles.text}>{removing
            ? repositoryBoardCopy.remove.body[target]
            : clear
              ? disconnectCopy.clearBody
              : disconnectCopy.body(serves)}
        </p>
        {check === 'checking' && <p className={styles.note}>{disconnectCopy.webhookChecking}</p>}
        {check === 'failed' && (
          <Banner tone="err" icon={<Icon name="warning" size={16} />} live="assertive">
            {disconnectCopy.webhookCheckFailed}
          </Banner>
        )}
        {managedWebhook ? (
          <p className={styles.note}>{noteClear ? managedNotes.clear(provider) : managedNotes.disconnect(provider)}</p>
        ) : (
          webhookNote && <p className={styles.note}>{disconnectCopy.webhookNote}</p>
        )}
      </div>
    </Dialog>
  );
}
