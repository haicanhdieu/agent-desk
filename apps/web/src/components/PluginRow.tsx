import { Icon, InlineStatus, Toggle } from '@/ds';
import type { DataTableColumn } from '@/components/DataTable';
import { ProviderMark } from '@/components/ProviderMark';
import { PluginKind as PluginKindSchema } from '@agentdesk/contracts';
import type { PluginSettingView } from '../mocks/pluginFixtures';
import styles from './PluginRow.module.css';

export interface PluginRowProps {
  row: PluginSettingView;
  /** A write on this row is in flight: the switch is disabled and the row says "Working…". */
  busy?: boolean;
  /** No switch changes anything (the org page without the update permission). */
  readOnly?: boolean;
  /** The switch was flipped: the page enables at once, or opens the disable confirm. */
  onToggle: (row: PluginSettingView) => void;
}

export const pluginColumns: DataTableColumn[] = [
  { key: 'name', header: 'Name' },
  { key: 'kind', header: 'Kind' },
  { key: 'status', header: 'Status' },
  { key: 'switch', header: <span className="sr-only">Enable</span>, align: 'right' },
];

/** "Enabled", "Disabled", and the same with ", default" while no setting is saved at this level. */
export function pluginStatusText(row: Pick<PluginSettingView, 'enabled' | 'explicit'>): string {
  return `${row.enabled ? 'Enabled' : 'Disabled'}${row.explicit ? '' : ', default'}`;
}

/** One plugin of the Plugins tables. Names are text, never HTML. */
export function PluginRow({ row, busy, readOnly, onToggle }: PluginRowProps) {
  return (
    <tr aria-busy={busy || undefined}>
      <td data-label="Name">
        <span className={styles.name}>
          <ProviderMark kind={row.logo} label={row.displayName} size="md" />
          <span className={styles.nameText} title={row.displayName}>
            {row.displayName}
          </span>
        </span>
      </td>
      <td className={styles.cell} data-label="Kind">
        <span className={styles.kinds}>
          {PluginKindSchema.options
            .filter((kind) => row.kinds.includes(kind))
            .map((kind) => (
              <span key={kind} className={styles.kind}>
                {kind}
              </span>
            ))}
        </span>
      </td>
      <td className={styles.cell} data-label="Status">
        {row.enabled ? (
          <InlineStatus tone="ok" icon={<Icon name="check" size={12} />}>
            {pluginStatusText(row)}
          </InlineStatus>
        ) : (
          <InlineStatus tone="off" icon={<Icon name="pause" size={12} />}>
            {pluginStatusText(row)}
          </InlineStatus>
        )}
      </td>
      <td className={styles.actionsCell}>
        <span className={styles.switchLabel}>
          {busy && <span className={styles.working}>Working…</span>}
          <Toggle
            checked={row.enabled}
            disabled={busy || readOnly}
            aria-label={`Enable ${row.displayName}`}
            onChange={() => onToggle(row)}
          />
        </span>
      </td>
    </tr>
  );
}
