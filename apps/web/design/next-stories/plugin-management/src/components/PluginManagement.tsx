import { Banner, Button, Dialog, Icon } from '@/ds';
import { DataTable } from '@/components/DataTable';
import { EmptyState } from '@/components/EmptyState';
import type { PluginSettingView } from '../mocks/pluginFixtures';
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

/** The body both Plugins pages share: the scope's notes, the Agents and Connectors tables and the disable confirm. */
export function PluginManagement({
  scope,
  rows,
  busyId,
  readOnly,
  onToggle,
  notice,
  disableConfirm,
}: PluginManagementProps) {
  const agents = rows.filter((r) => r.kind === 'agent');
  const connectors = rows.filter((r) => r.kind === 'connector');
  const section = (title: string, items: PluginSettingView[]) =>
    items.length === 0 ? null : (
      <section className={styles.section} aria-label={title}>
        <h2>{title}</h2>
        <DataTable columns={pluginColumns}>
          {items.map((r) => (
            <PluginRow key={r.id} row={r} busy={busyId === r.id} readOnly={readOnly} onToggle={onToggle} />
          ))}
        </DataTable>
      </section>
    );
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
          {section('Agents', agents)}
          {section('Connectors', connectors)}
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
