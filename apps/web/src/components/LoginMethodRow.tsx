import { Button, Icon, InlineStatus } from '@/ds';
import type { LoginMethodView, LoginPluginView } from '@/features/platform/loginMethodViews';
import type { DataTableColumn } from './DataTable';
import { ProviderMark } from './ProviderMark';
import styles from './LoginMethodRow.module.css';

export interface LoginMethodRowProps {
  row: LoginMethodView;
  /** The plugin's name for the "Type" column. */
  pluginName: LoginPluginView['displayName'];
  /** A row action is in flight: its buttons are disabled and the toggle reads its progress. */
  busy?: boolean;
  onEdit: (row: LoginMethodView) => void;
  onToggle: (row: LoginMethodView) => void;
  onRemove: (row: LoginMethodView) => void;
}

export const loginMethodColumns: DataTableColumn[] = [
  { key: 'name', header: 'Name' },
  { key: 'type', header: 'Type' },
  { key: 'status', header: 'Status' },
  { key: 'updated', header: 'Updated' },
  { key: 'actions', header: <span className="sr-only">Actions</span>, align: 'right' },
];

/** One row of the login methods table. Names are admin-entered text, never HTML. */
export function LoginMethodRow({ row, pluginName, busy, onEdit, onToggle, onRemove }: LoginMethodRowProps) {
  return (
    <tr aria-busy={busy || undefined}>
      <td data-label="Name">
        <span className={styles.name}>
          <ProviderMark kind={row.pluginId} label={pluginName} size="md" />
          <span className={styles.nameText} title={row.name}>
            {row.name}
          </span>
        </span>
      </td>
      <td className={styles.cell} data-label="Type">
        {pluginName}
      </td>
      <td className={styles.cell} data-label="Status">
        {row.enabled ? (
          <InlineStatus tone="ok" icon={<Icon name="check" size={12} />}>
            Enabled
          </InlineStatus>
        ) : (
          <InlineStatus tone="off" icon={<Icon name="pause" size={12} />}>
            Disabled
          </InlineStatus>
        )}
      </td>
      <td className={styles.cell} data-label="Updated">
        <span title={row.updatedAt.title}>{row.updatedAt.label}</span>
        {row.updatedBy === null && <span className={styles.off}> by first-run setup</span>}
      </td>
      <td className={styles.actionsCell}>
        <span className={styles.actions}>
          <Button size="sm" disabled={busy} aria-label={`Edit ${row.name}`} onClick={() => onEdit(row)}>
            Edit
          </Button>
          <Button
            size="sm"
            disabled={busy}
            aria-busy={busy || undefined}
            aria-label={`${row.enabled ? 'Disable' : 'Enable'} ${row.name}`}
            onClick={() => onToggle(row)}
          >
            {busy ? 'Working…' : row.enabled ? 'Disable' : 'Enable'}
          </Button>
          <Button
            variant="danger"
            size="sm"
            disabled={busy}
            aria-label={`Remove ${row.name}`}
            onClick={() => onRemove(row)}
          >
            Remove
          </Button>
        </span>
      </td>
    </tr>
  );
}
