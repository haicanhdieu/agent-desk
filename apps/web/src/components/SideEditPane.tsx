import { AppLink, Banner, Button, Icon } from '@/ds';
import { disconnectCopy, repositoryBoardCopy as copy } from '@/mocks/connection';
import { SidePane } from '@/components/SidePane';
import { SidePicker, type SidePickerProps } from '@/components/SidePicker';
import { TriggerModeSetting, type TriggerModeSettingProps } from '@/components/TriggerModeSetting';
import styles from './SideBlock.module.css';

export interface SideEditPaneProps {
  side: 'code' | 'board';
  connectionsHref: string;
  picker: SidePickerProps;
  trigger: Omit<TriggerModeSettingProps, 'variant'>;
  /** Shown before Save: the shared-connection hint, or what happens to an old webhook. */
  notes?: string[];
  /** Save failed; what was picked is kept. */
  error?: string;
  /** The server refused: runs are in progress. */
  refusal?: { runsInProgress: number; runsHref: string };
  saving?: boolean;
  canSave: boolean;
  onSave(): void;
  onClose(): void;
  /** Absent when nothing is chosen yet. */
  onRemove?(): void;
}

/** The Edit pane of one side: connection, repository or board and trigger mode, with one Save. */
export function SideEditPane({
  side,
  connectionsHref,
  picker,
  trigger,
  notes = [],
  error,
  refusal,
  saving = false,
  canSave,
  onSave,
  onClose,
  onRemove,
}: SideEditPaneProps) {
  return (
    <SidePane
      title={copy[side].edit}
      onClose={onClose}
      footer={
        <div className={`${styles.row} ${styles.spread}`}>
          {onRemove ? (
            <Button variant="ghost" size="sm" disabled={saving} onClick={onRemove}>
              {copy.pane.remove}
            </Button>
          ) : (
            <span />
          )}
          <div className={styles.row}>
            <Button variant="ghost" disabled={saving} onClick={onClose}>
              {copy.pane.cancel}
            </Button>
            <Button variant="primary" disabled={!canSave || saving} aria-busy={saving || undefined} onClick={onSave}>
              {saving ? copy.pane.saving : copy[side].save}
            </Button>
          </div>
        </div>
      }
    >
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
      {error && (
        <Banner tone="err" icon={<Icon name="warning" size={16} />} live="assertive">
          {error}
        </Banner>
      )}
      <SidePicker {...picker} />
      <span className="muted">
        {copy.pane.notHere} <AppLink href={connectionsHref}>{copy.openConnections}</AppLink>
      </span>
      <TriggerModeSetting {...trigger} variant="choices" />
      {notes.map((note) => (
        <p key={note} className="muted">
          {note}
        </p>
      ))}
    </SidePane>
  );
}
