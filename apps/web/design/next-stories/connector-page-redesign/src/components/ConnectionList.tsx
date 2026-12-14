import { useEffect, useRef } from 'react';
import type { ProjectConnectionItemDto, ProviderDto } from '@agentdesk/contracts';
import { Button, Skeleton } from '@/ds';
import { EmptyState } from '@/components/EmptyState';
import { RouteLoadError } from '@/components/RouteStates';
import { ConnectionRow } from './ConnectionRow';
import rowStyles from './ConnectionRow.module.css';
import styles from './ConnectionList.module.css';

export interface ConnectionListProps {
  state: 'loading' | 'ready' | 'error';
  /** This project's connections, each with what it is used for. */
  connections: ProjectConnectionItemDto[];
  /** The installed plugins: each row finds its plugin's logo and name here. */
  providers: ProviderDto[];
  /** Whether the viewer may add, reconnect and disconnect (`connection:create` on this project). */
  canManage: boolean;
  /** Whether the viewer may open Provider users (`connection-user-mapping:read` on this project). */
  canMapUsers: boolean;
  onAdd: () => void;
  onReconnect: (id: string) => void;
  onDisconnect: (id: string) => void;
  /** Opens the webhook configuration dialog; the row menu shows Configure webhook only when it is given. */
  onConfigureWebhook?: ((id: string) => void) | undefined;
  /** Where a working connection's Provider users page is. */
  providerUsersHref: (id: string) => string;
  /** Follows an address; defaults to a full page load. The route passes the router's navigate. */
  navigate?: ((href: string) => void) | undefined;
  onRetry: () => void;
  /** The support reference of a failed load. */
  requestId?: string | undefined;
  /** How many people are mapped on each connection, by id; a connection with 0 says "No people mapped yet". */
  mappingCounts?: Readonly<Record<string, number>> | undefined;
  /** Stories only: render this connection's row menu open. */
  openMenuConnectionId?: string | undefined;
}

const SKELETON_ROWS = 3;

/**
 * The project's connections, as the Agents list is drawn: a head with the line about the page and Add connection on one
 * row, right aligned, then the rows or their loading, empty and error state. A viewer without `connection:create` sees no Add connection and no
 * row actions. No pagination: the connections API returns the whole list.
 */
export function ConnectionList({
  state,
  connections,
  providers,
  canManage,
  canMapUsers,
  onAdd,
  onReconnect,
  onDisconnect,
  onConfigureWebhook,
  providerUsersHref,
  navigate = (href) => window.location.assign(href),
  onRetry,
  requestId,
  mappingCounts,
  openMenuConnectionId,
}: ConnectionListProps) {
  const listRef = useRef<HTMLUListElement>(null);
  const opened = useRef(false);
  const menuFor = state === 'ready' ? openMenuConnectionId : undefined;
  useEffect(() => {
    if (menuFor === undefined || opened.current) return;
    const connection = connections.find((c) => c.id === menuFor);
    if (!connection) return;
    const name = providers.find((p) => p.id === connection.provider)?.displayName;
    const button = [...(listRef.current?.querySelectorAll('button') ?? [])].find(
      (b) => b.getAttribute('aria-label') === `Actions for ${name} connection`,
    );
    if (!button) return;
    opened.current = true;
    button.click();
  }, [menuFor, connections, providers]);

  const add = (
    <Button variant="primary" icon="plus" onClick={onAdd}>
      Add connection
    </Button>
  );
  return (
    // No heading here: the page header owns the title.
    <section className={styles.list}>
      <header className={styles.head}>
        <p className={styles.text}>
          Plugins this project is connected to.
          <span className={rowStyles.phoneHide}> Pick the repository and board from them on Repository and board.</span>
        </p>
        {canManage && state === 'ready' && add}
      </header>
      <div className={styles.scroll} role="region" aria-label="Connections list" tabIndex={0}>
        {state === 'loading' && (
          <div role="status" aria-label="Loading connections" aria-busy="true">
            <ul className={styles.skeletonRows}>
              {Array.from({ length: SKELETON_ROWS }, (_, i) => (
                <li key={i} className={styles.skeletonRow}>
                  <Skeleton variant="block" width={32} height={32} />
                  <Skeleton variant="text" lines={2} width="60%" />
                </li>
              ))}
            </ul>
          </div>
        )}
        {state === 'error' && <RouteLoadError title="Internal server error" requestId={requestId} onRetry={onRetry} />}
        {state === 'ready' &&
          (connections.length === 0 ? (
            <EmptyState
              title="No plugins connected yet"
              headingLevel={2}
              body="Add a connection. Then pick this project's repository and board."
              action={canManage ? add : undefined}
            />
          ) : (
            <ul ref={listRef} className={rowStyles.list}>
              {connections.map((c) => (
                <ConnectionRow
                  key={c.id}
                  connection={c}
                  provider={providers.find((p) => p.id === c.provider) ?? null}
                  canManage={canManage}
                  canMapUsers={canMapUsers}
                  onReconnect={(row) => onReconnect(row.id)}
                  onDisconnect={(row) => onDisconnect(row.id)}
                  {...(onConfigureWebhook && { onConfigureWebhook: (row) => onConfigureWebhook(row.id) })}
                  // The row menu hands back a callback, not a link: the page follows the address it is given.
                  onProviderUsers={(row) => navigate(providerUsersHref(row.id))}
                  {...(mappingCounts?.[c.id] !== undefined && { mappingCount: mappingCounts[c.id] })}
                />
              ))}
            </ul>
          ))}
      </div>
    </section>
  );
}
