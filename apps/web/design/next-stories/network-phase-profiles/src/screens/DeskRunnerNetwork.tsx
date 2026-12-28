import { useState } from 'react';
import { Banner, Button, Icon } from '@/ds';
import {
  PackageManagerListDialog,
  RunnerNetworkFields,
  type NetworkDraft,
  type PackageManagerGroup,
} from '../components';
import styles from './DeskRunners.module.css';

export interface DeskRunnerNetworkProps {
  /** The saved setting. */
  value: NetworkDraft;
  /** Story-only and after a refused save: the form starts from these values instead of the saved ones. */
  draft?: Partial<NetworkDraft>;
  /** No `setup:update`: read-only, no footer. */
  readOnly?: boolean;
  saving?: boolean;
  /** The refused rule line (`/allowedRules`); cleared by an edit. */
  ruleError?: string;
  /** A refused save that belongs to no field; hidden by Cancel. */
  saveError?: { title: string; requestId?: string };
  packageManagers: PackageManagerGroup[];
  onSave?(value: NetworkDraft): void;
}

/** The Network access tab of one runner. Keyed by the runner: leaving it drops unsaved edits. */
export function DeskRunnerNetwork({
  value: saved,
  draft: startDraft,
  readOnly = false,
  saving = false,
  ruleError,
  saveError,
  packageManagers,
  onSave,
}: DeskRunnerNetworkProps) {
  const [value, setValue] = useState<NetworkDraft>({ ...saved, ...startDraft });
  const [edited, setEdited] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const dirty =
    value.level !== saved.level || value.rules !== saved.rules || value.packageManagers !== saved.packageManagers;
  return (
    <>
      <div className={styles.general}>
        {readOnly && <p className={styles.usage}>You can see these but not change them.</p>}
        {saveError && !cancelled && (
          <Banner tone="err" icon={<Icon name="warning" size={16} />} title={saveError.title} live="assertive">
            {saveError.requestId && <span>Request ID: {saveError.requestId}</span>}
          </Banner>
        )}
        <RunnerNetworkFields
          value={value}
          readOnly={readOnly}
          disabled={saving}
          ruleError={edited ? undefined : ruleError}
          onViewList={() => setListOpen(true)}
          onChange={(next) => {
            setEdited(true);
            setValue(next);
          }}
        />
      </div>
      {!readOnly && (
        <div className={styles.footer}>
          <Button
            variant="ghost"
            disabled={!dirty || saving}
            onClick={() => {
              setEdited(true);
              setCancelled(true);
              setValue(saved);
            }}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!dirty || saving}
            aria-busy={saving || undefined}
            onClick={() => {
              setEdited(false);
              setCancelled(false);
              onSave?.(value);
            }}
          >
            Save changes
          </Button>
        </div>
      )}
      {listOpen && <PackageManagerListDialog groups={packageManagers} onClose={() => setListOpen(false)} />}
    </>
  );
}
