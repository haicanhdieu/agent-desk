import { useState } from 'react';
import { PluginKind as PluginKindSchema } from '@agentdesk/contracts';
import { Banner, Button, Dialog, Icon } from '@/ds';
import { DataTable } from '@/components/DataTable';
import { EmptyState } from '@/components/EmptyState';
import { FilterChip, FilterChips } from '@/components/FilterChip';
import type { PluginKind, PluginSettingView } from '../mocks/pluginFixtures';
import { PluginRow, pluginColumns } from './PluginRow';
import styles from './PluginManagement.module.css';

export type PluginScope = 'platform' | 'org';

export interface PluginDisableConfirm {
  row: PluginSettingView;
  /** The disable request is in flight: the buttons are disabled and the dialog cannot close. */
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export interface PluginManagementProps {
  scope: PluginScope;
  rows: PluginSettingView[];
  /** The id of the row whose write is in flight. */
  busyId?: string;
  /** The org page without the update permission. */
  readOnly?: boolean;
  onToggle: (row: PluginSettingView) => void;
  /** A failed write, shown above the tables; the row keeps its old state. */
  notice?: { title: string; requestId?: string };
  disableConfirm?: PluginDisableConfirm;
}

const NOTE = {
  platform: 'Turning a plugin off makes it unavailable to every organization.',
  org: 'Turning a plugin off makes it unavailable to every project in this organization.',
} as const;

const noop = () => {};

const PLUGIN_KINDS: readonly PluginKind[] = PluginKindSchema.options;

/** The body both Plugins pages share: the scope's notes, one plugin table with its kind filter chips and the disable confirm. */
export function PluginManagement({
  scope,
  rows,
  busyId,
  readOnly,
  onToggle,
  notice,
  disableConfirm,
}: PluginManagementProps) {
  const [selected, setSelected] = useState<PluginKind[]>([]);
  const kinds = PLUGIN_KINDS.filter((k) => rows.some((r) => r.kinds.includes(k)));
  // A kind whose last row is gone has no chip to unselect it, so it no longer filters.
  const active = selected.filter((k) => kinds.includes(k));
  const shown = active.length === 0 ? rows : rows.filter((r) => r.kinds.some((k) => active.includes(k)));
  const toggleKind = (kind: PluginKind) =>
    setSelected((now) => (now.includes(kind) ? now.filter((k) => k !== kind) : [...now, kind]));
  return (
    <div className={styles.body}>
      <p className={styles.note}>{NOTE[scope]}</p>
      {scope === 'org' && <p className={styles.note}>Only plugins enabled by the platform are listed.</p>}
      {notice && (
        <Banner tone="err" live="assertive" icon={<Icon name="warning" size={18} />} title={notice.title}>
          {notice.requestId !== undefined && <span>Request ID: {notice.requestId}</span>}
        </Banner>
      )}
      {rows.length === 0 ? (
        <EmptyState
          headingLevel={2}
          title={scope === 'platform' ? 'No plugins installed' : 'No plugins are enabled for this platform yet'}
        />
      ) : (
        <>
          <FilterChips aria-label="Filter by kind">
            {kinds.map((kind) => (
              <FilterChip key={kind} label={kind} on={selected.includes(kind)} onClick={() => toggleKind(kind)} />
            ))}
          </FilterChips>
          <DataTable columns={pluginColumns}>
            {shown.map((r) => (
              <PluginRow key={r.id} row={r} busy={busyId === r.id} readOnly={readOnly} onToggle={onToggle} />
            ))}
          </DataTable>
        </>
      )}
      {disableConfirm && (
        <Dialog
          open
          title={`Disable ${disableConfirm.row.displayName}?`}
          width={480}
          onClose={disableConfirm.busy ? noop : disableConfirm.onCancel}
          footer={
            <>
              <Button variant="ghost" disabled={disableConfirm.busy} onClick={disableConfirm.onCancel}>
                Cancel
              </Button>
              <Button
                variant="solid-danger"
                disabled={disableConfirm.busy}
                aria-busy={disableConfirm.busy}
                onClick={disableConfirm.onConfirm}
              >
                {disableConfirm.busy ? 'Disabling…' : 'Disable'}
              </Button>
            </>
          }
        >
          <p className="muted">
            {NOTE[scope]} New runs that use it will fail. Runs already going keep working and past runs stay readable.
            Paused runs can still be resumed.
          </p>
        </Dialog>
      )}
    </div>
  );
}
