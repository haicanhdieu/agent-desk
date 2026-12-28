import { useState } from 'react';
import { Banner, Button, Icon } from '@/ds';
import {
  CardSelect,
  NETWORK_PROFILE_LABELS,
  NETWORK_PROFILES,
  PackageManagerListDialog,
  RunnerNetworkFields,
  type NetworkDraft,
  type NetworkProfile,
  type PackageManagerGroup,
} from '../components';
import styles from './DeskRunners.module.css';

const PROFILE_DESCRIPTIONS: Record<NetworkProfile, string> = {
  setup: 'Runs the setup script and setup tests. Installs packages and tools.',
  agent: 'Runs the agent and its tools.',
};
const PROFILE_OPTIONS = NETWORK_PROFILES.map((value) => ({
  value,
  title: NETWORK_PROFILE_LABELS[value],
  description: PROFILE_DESCRIPTIONS[value],
}));

export interface DeskRunnerNetworkProps {
  /** The picked profile. */
  profile: NetworkProfile;
  onProfileChange?(profile: NetworkProfile): void;
  /** The saved setting of the picked profile. */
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

/** The Network access tab of one runner. Leaving the runner, the tab or the profile drops unsaved edits. */
export function DeskRunnerNetwork({
  profile,
  onProfileChange,
  value: saved,
  draft: startDraft,
  readOnly = false,
  saving = false,
  ruleError,
  saveError,
  packageManagers,
  onSave,
}: DeskRunnerNetworkProps) {
  const [form, setForm] = useState({
    profile,
    value: { ...saved, ...startDraft },
    edited: false,
    cancelled: false,
  });
  // Another profile starts from its saved values. The dropdown stays mounted, so it keeps the focus.
  if (form.profile !== profile) setForm({ profile, value: saved, edited: false, cancelled: false });
  const { value, edited, cancelled } = form;
  const [listOpen, setListOpen] = useState(false);
  const dirty =
    value.level !== saved.level || value.rules !== saved.rules || value.packageManagers !== saved.packageManagers;
  return (
    <>
      <div className={styles.general}>
        <CardSelect
          label="Profile"
          value={profile}
          options={PROFILE_OPTIONS}
          disabled={saving}
          onChange={(next) => onProfileChange?.(next)}
        />
        {readOnly && <p className={styles.usage}>You can see these but not change them.</p>}
        {saveError && !cancelled && (
          <Banner tone="err" icon={<Icon name="warning" size={16} />} title={saveError.title} live="assertive">
            {saveError.requestId && <span>Request ID: {saveError.requestId}</span>}
          </Banner>
        )}
        <RunnerNetworkFields
          key={profile}
          profile={profile}
          value={value}
          readOnly={readOnly}
          disabled={saving}
          ruleError={edited ? undefined : ruleError}
          onViewList={() => setListOpen(true)}
          onChange={(next) => setForm({ ...form, value: next, edited: true })}
        />
      </div>
      {!readOnly && (
        <div className={styles.footer}>
          <Button
            variant="ghost"
            disabled={!dirty || saving}
            onClick={() => setForm({ profile, value: saved, edited: true, cancelled: true })}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!dirty || saving}
            aria-busy={saving || undefined}
            onClick={() => {
              setForm({ ...form, edited: false, cancelled: false });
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
