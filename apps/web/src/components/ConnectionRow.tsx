import type { ConnectionDto, ProjectConnectionItemDto, ProviderDto } from '@agentdesk/contracts';
import { Button, Icon, IconButton, InlineStatus, LabelChip, Popover } from '@/ds';
import { usedForLabel } from '@/mocks/connection';
import { CapabilityChips } from './CapabilityChips';
import { ProviderMark } from './ProviderMark';
import { unavailableMessage } from './ProjectNotices';
import { useRowMenu } from './useRowMenu';
import styles from './ConnectionRow.module.css';

export interface ConnectionRowProps {
  /** A project's connection (with what it is used for); a bare connection draws the capability chips instead. */
  connection: ConnectionDto | ProjectConnectionItemDto;
  /** The provider's catalog entry; null when its plugin is not installed on this deployment. */
  provider: ProviderDto | null;
  /** Whether the viewer may reconnect and disconnect it (the permission to manage connections). */
  canManage: boolean;
  onReconnect: (connection: ConnectionDto) => void;
  /** What the connection says about webhooks; defaults to `connection.webhook`. */
  webhook?: ConnectionDto['webhook'];
  /** Opens the connection's Provider users page. Given only to viewers who may read mappings; shown for a working connection. */
  onProviderUsers?: (connection: ConnectionDto) => void;
  /** Whether the viewer may open Provider users (the mapping permission); default true when `onProviderUsers` is given. */
  canMapUsers?: boolean;
  /** Opens the Configure webhook dialog. Shown with `canManage` (the permission to create connections). */
  onConfigureWebhook?: (connection: ConnectionDto) => void;
  /** Opens the Disconnect confirm. Shown with `canManage`. */
  onDisconnect?: (connection: ConnectionDto) => void;
  /** How many people are mapped on this connection; 0 says "No people mapped yet". Left out: nothing is said. */
  mappingCount?: number;
  /** The plugin is installed but disabled (platform or organization): the row says so and offers no Reconnect. */
  pluginDisabled?: boolean;
  /** The type chips beside the name in the mixed Connections list ("Repository", "Board"), as an agent row has "Agent". */
  typeLabels?: string[];
  /**
   * Made with a method runs can't use on this deployment (`ConnectionDto.method.runsRefused`): the status column adds
   * "Runs can't use this". A disabled plugin wins: no marker then.
   */
  runsRefused?: boolean;
}

const RUNS_REFUSED_REASON =
  "Runs can't use it here: it holds a personal token, and a run could act as its owner. Reconnect it another way, or ask your operator to set RUN_ALLOW_PERSON_TOKENS=true on the api and the worker.";

/** The line about webhooks of a connection: off when its provider cannot send them, or nothing. */
function webhookLine(webhook: ConnectionDto['webhook']): string | null {
  return webhook.available ? null : 'Webhooks off: this connection cannot receive them';
}

const HEALTH = {
  working: { tone: 'ok', text: 'Working', icon: 'check' },
  needs_reconnect: { tone: 'idle', text: 'Needs reconnect', icon: 'warning' },
  unavailable: { tone: 'off', text: 'Unavailable', icon: 'info' },
} as const;

/** The height of the longest row menu (four actions), so a row near the bottom of the screen opens it upward. */
const MENU_HEIGHT = 170;

/** The provider's id as a name when its plugin is gone: "trello" reads "Trello". */
const nameOf = (id: string) => `${id.charAt(0).toUpperCase()}${id.slice(1)}`;

/**
 * One connection of a project: the plugin, its account, what it is used for, its display values, how it was made and
 * who it acts as, its health, and (for a viewer who may manage connections) Reconnect and Disconnect. As a list item;
 * text only, never HTML.
 */
export function ConnectionRow({
  connection,
  provider,
  canManage,
  onReconnect,
  webhook,
  onProviderUsers,
  canMapUsers = true,
  onConfigureWebhook,
  onDisconnect,
  mappingCount,
  pluginDisabled,
  typeLabels,
  runsRefused,
}: ConnectionRowProps) {
  const { menuAt, open, moreRef, toggleMenu, closeMenu } = useRowMenu(MENU_HEIGHT);
  const name = provider?.displayName ?? nameOf(connection.provider);
  const health = pluginDisabled ? HEALTH.unavailable : HEALTH[connection.health];
  const canReconnect = canManage && provider !== null && connection.health !== 'unavailable' && !pluginDisabled;
  const canProviderUsers =
    onProviderUsers !== undefined && canMapUsers && connection.health === 'working' && !pluginDisabled;
  const canDisconnect = canManage && onDisconnect !== undefined;
  // A connection that cannot take webhooks (no setup declared, or the deployment is not ready) has nothing to configure.
  const canConfigureWebhook = canManage && onConfigureWebhook !== undefined && connection.webhook.available;
  const hasMenu = canReconnect || canProviderUsers || canConfigureWebhook || canDisconnect;
  const label = `Actions for ${name} connection`;
  const madeWith = [connection.method?.label, connection.actingAs && `as ${connection.actingAs}`].filter(Boolean);
  const hookLine =
    connection.health === 'working' && !pluginDisabled ? webhookLine(webhook ?? connection.webhook) : null;
  const usedBy = 'usedBy' in connection ? connection.usedBy : undefined;

  return (
    <li className={styles.row} aria-label={`${name} connection`}>
      <ProviderMark provider={provider ?? { id: connection.provider, displayName: name, logo: null }} size="md" />
      <div className={styles.body}>
        <div className={styles.titleLine}>
          <b className={styles.name}>{name}</b>
          {typeLabels?.map((t) => (
            <LabelChip key={t} name={t} />
          ))}
          <span className={styles.account} data-label="Account">
            {connection.accountName}
          </span>
          {usedBy ? (
            <span data-label="Used for">
              <span className={styles.phoneHide}>Used for: </span>
              {usedForLabel(usedBy)}
            </span>
          ) : (
            <span data-label="Tools">
              <CapabilityChips capabilities={connection.capabilities} providerName={name} />
            </span>
          )}
        </div>
        {madeWith.length > 0 && (
          <span className={styles.method} data-label="Made with">
            {madeWith.join(', ')}
          </span>
        )}
        {connection.displayValues.map((v) => (
          <span key={v.label} className={styles.detail}>
            {`${v.label}: ${v.value}`}
          </span>
        ))}
        {!pluginDisabled && connection.health === 'needs_reconnect' && (
          <span className={styles.detailWarn}>
            {name} no longer accepts this connection. Reconnect it to keep runs starting.
          </span>
        )}
        {pluginDisabled && provider !== null && (
          <span className={styles.detail}>{name} is turned off. Existing settings are kept.</span>
        )}
        {/* A plugin that is gone from the deployment is not "turned off": the list marks it disabled, the row says it is not installed. */}
        {provider === null && (pluginDisabled || connection.health === 'unavailable') && (
          <span className={styles.detail}>{unavailableMessage(name)}</span>
        )}
        {provider !== null && !pluginDisabled && connection.health === 'unavailable' && (
          <span className={styles.detail}>{`${name} did not answer. Agent Desk will check again.`}</span>
        )}
        {connection.health === 'working' && !pluginDisabled && connection.connectedBy !== null && (
          <span className={styles.detail}>Connected by {connection.connectedBy}</span>
        )}
        {mappingCount === 0 && <span className={styles.detail}>No people mapped yet</span>}
        {hookLine && <span className={styles.detail}>{hookLine}</span>}
      </div>
      <span className={styles.status} data-label="Status">
        <InlineStatus tone={health.tone} icon={<Icon name={health.icon} size={12} />}>
          {health.text}
        </InlineStatus>
        {runsRefused && !pluginDisabled && (
          <span title={RUNS_REFUSED_REASON}>
            <InlineStatus tone="err" icon={<Icon name="warning" size={12} />}>
              Runs can&apos;t use this
            </InlineStatus>
            <span className="sr-only">{RUNS_REFUSED_REASON}</span>
          </span>
        )}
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
            style={{
              position: 'fixed',
              top: menuAt?.top,
              bottom: menuAt?.bottom,
              right: menuAt?.right,
              padding: 6,
              gap: 2,
            }}
          >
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
            {canConfigureWebhook && (
              <Button
                variant="ghost"
                size="sm"
                className={styles.menuAction}
                onClick={() => {
                  closeMenu();
                  onConfigureWebhook(connection);
                }}
              >
                Configure webhook
              </Button>
            )}
            {canDisconnect && (
              <Button
                variant="ghost"
                size="sm"
                className={styles.menuAction}
                onClick={() => {
                  closeMenu();
                  onDisconnect(connection);
                }}
              >
                Disconnect
              </Button>
            )}
          </Popover>
        </span>
      )}
    </li>
  );
}
