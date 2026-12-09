import type { ConnectionDto, ProviderDto } from '@agentdesk/contracts';
import { Button, Icon, IconButton, InlineStatus, Popover } from '@/ds';
import { webhookReasonCopy } from '@/mocks/connection';
import { CapabilityChips } from './CapabilityChips';
import { ProviderMark } from './ProviderMark';
import { useRowMenu } from './useRowMenu';
import styles from './ConnectionRow.module.css';

export interface ConnectionRowProps {
  connection: ConnectionDto;
  /** The provider's catalog entry; null when its plugin is not installed on this deployment. */
  provider: ProviderDto | null;
  /** Whether the viewer may reconnect it (the permission to manage connections). */
  canManage: boolean;
  onReconnect: (connection: ConnectionDto) => void;
  /** What the connection says about webhooks; defaults to `connection.webhook`. */
  webhook?: ConnectionDto['webhook'];
  /** Opens the connection's Provider users page. Given only to viewers who may read mappings; shown for a working connection. */
  onProviderUsers?: (connection: ConnectionDto) => void;
}

/** The line about webhooks of a connection: off with the reason, sent by the app, or nothing (one hook per target). */
function webhookLine(webhook: ConnectionDto['webhook'], provider: string): string | null {
  if (!webhook.available) {
    const why = webhook.reason
      ? webhookReasonCopy(webhook.reason, 'repository', provider).reason
      : 'this connection cannot receive them';
    return `Webhooks off: ${why}`;
  }
  return webhook.delivery === 'app_level' ? 'Webhooks sent by the app' : null;
}

const HEALTH = {
  working: { tone: 'ok', text: 'Working', icon: 'check' },
  needs_reconnect: { tone: 'idle', text: 'Needs reconnect', icon: 'warning' },
  unavailable: { tone: 'off', text: 'Unavailable', icon: 'info' },
} as const;

/** The provider's id as a name when its plugin is gone: "trello" reads "Trello". */
const nameOf = (id: string) => `${id.charAt(0).toUpperCase()}${id.slice(1)}`;

/**
 * One connection of the organization: the tool, its account, what it is used for, how it was made and who it acts as,
 * its health, and (for a viewer who may manage connections) Reconnect. As a list item; text only, never HTML.
 */
export function ConnectionRow({
  connection,
  provider,
  canManage,
  onReconnect,
  webhook,
  onProviderUsers,
}: ConnectionRowProps) {
  const { menuAt, open, moreRef, toggleMenu, closeMenu } = useRowMenu();
  const name = provider?.displayName ?? nameOf(connection.provider);
  const health = HEALTH[connection.health];
  const canReconnect = canManage && provider !== null && connection.health !== 'unavailable';
  const canProviderUsers = onProviderUsers !== undefined && connection.health === 'working';
  const hasMenu = canReconnect || canProviderUsers;
  const label = `Actions for ${name} connection`;
  const madeWith = [connection.method?.label, connection.actingAs && `as ${connection.actingAs}`].filter(Boolean);
  const hookLine = connection.health === 'working' ? webhookLine(webhook ?? connection.webhook, name) : null;

  return (
    <li className={styles.row} aria-label={`${name} connection`}>
      <ProviderMark provider={provider ?? { id: connection.provider, displayName: name, logo: null }} size="md" />
      <div className={styles.body}>
        <div className={styles.titleLine}>
          <b className={styles.name}>{name}</b>
          <span className={styles.account} data-label="Account">
            {connection.accountName}
          </span>
          <span data-label="Tools">
            <CapabilityChips capabilities={connection.capabilities} providerName={name} />
          </span>
        </div>
        {madeWith.length > 0 && (
          <span className={styles.method} data-label="Made with">
            {madeWith.join(', ')}
          </span>
        )}
        {connection.health === 'needs_reconnect' && (
          <span className={styles.detailWarn}>
            {name} no longer accepts this connection. Reconnect it to keep runs starting.
          </span>
        )}
        {connection.health === 'unavailable' && (
          <span className={styles.detail}>
            {name} is not installed on this deployment. Its projects keep their history; runs cannot start until an
            operator adds it back.
          </span>
        )}
        {connection.health === 'working' && connection.connectedBy !== null && (
          <span className={styles.detail}>Connected by {connection.connectedBy}</span>
        )}
        {hookLine && <span className={styles.detail}>{hookLine}</span>}
      </div>
      <span className={styles.status} data-label="Status">
        <InlineStatus tone={health.tone} icon={<Icon name={health.icon} size={12} />}>
          {health.text}
        </InlineStatus>
      </span>
      {canReconnect && connection.health === 'needs_reconnect' && (
        <Button onClick={() => onReconnect(connection)}>Reconnect</Button>
      )}
      {hasMenu && (
        <span ref={moreRef} className={styles.menu}>
          <IconButton icon="more" aria-label={label} aria-haspopup="dialog" aria-expanded={open} onClick={toggleMenu} />
          <Popover
            open={open}
            label={label}
            onClose={closeMenu}
            style={{ position: 'fixed', top: menuAt?.top, right: menuAt?.right, padding: 6, gap: 2 }}
          >
            {canProviderUsers && (
              <Button
                variant="ghost"
                size="sm"
                className={styles.menuAction}
                onClick={() => {
                  closeMenu();
                  onProviderUsers(connection);
                }}
              >
                Provider users
              </Button>
            )}
            {canReconnect && (
              <Button
                variant="ghost"
                size="sm"
                className={styles.menuAction}
                onClick={() => {
                  closeMenu();
                  onReconnect(connection);
                }}
              >
                Reconnect
              </Button>
            )}
          </Popover>
        </span>
      )}
    </li>
  );
}
