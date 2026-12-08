import { Button } from '@/ds';
import type { DataTableColumn } from './DataTable';
import { ProviderMark } from './ProviderMark';
import styles from './ProviderUserMappingRow.module.css';

/** One mapping: a provider user, by the stable id the server keys it on, and the Agent Desk person it stands for. */
export interface ProviderUserMappingRowView {
  id: string;
  providerUserId: string;
  /** The provider login at mapping time: a label, never the key. */
  login: string;
  userName: string;
  /** Under the name, when the screen has one (the email, or else the handle). */
  userEmail: string | null;
}

export interface ProviderUserMappingRowProps {
  row: ProviderUserMappingRowView;
  /** The provider's logo key and display name. */
  providerKind: string;
  providerName: string;
  /** Without `connection-user-mapping:delete` there is no Remove. Hiding is cosmetic; the API authorises. */
  canDelete: boolean;
  /** The removal is in flight. */
  busy?: boolean;
  onRemove: (row: ProviderUserMappingRowView) => void;
}

/** The table columns for a provider; the first header names it ("GitHub user"). */
export const providerUserColumns = (providerName: string): DataTableColumn[] => [
  { key: 'provider', header: `${providerName} user` },
  { key: 'user', header: 'Agent Desk user' },
  { key: 'actions', header: <span className="sr-only">Actions</span>, align: 'right', width: 110 },
];

/** A row of the Provider users table; a card on a phone (DataTable cards). Names and logins are text, never HTML. */
export function ProviderUserMappingRow({
  row,
  providerKind,
  providerName,
  canDelete,
  busy = false,
  onRemove,
}: ProviderUserMappingRowProps) {
  return (
    <tr>
      <td data-label={`${providerName} user`}>
        <span className={styles.who}>
          <ProviderMark size="sm" kind={providerKind} label={providerName} />
          <span className={styles.stack}>
            <span className={styles.login}>@{row.login}</span>
            <span className={styles.id}>id {row.providerUserId}</span>
          </span>
        </span>
      </td>
      <td data-label="Agent Desk user">
        <span className={styles.stack}>
          <span className={styles.name} title={row.userName}>
            {row.userName}
          </span>
          {row.userEmail && <span className={styles.email}>{row.userEmail}</span>}
        </span>
      </td>
      <td className={styles.actions}>
        {canDelete && (
          <Button
            size="sm"
            disabled={busy}
            aria-busy={busy || undefined}
            aria-label={`Remove the mapping for @${row.login}`}
            onClick={() => !busy && onRemove(row)}
          >
            {busy ? 'Removing…' : 'Remove'}
          </Button>
        )}
      </td>
    </tr>
  );
}
