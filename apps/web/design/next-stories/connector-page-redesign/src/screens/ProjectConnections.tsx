import { useEffect, useRef, type ReactNode } from 'react';
import type { ProjectConnectionItemDto, ProviderDto } from '@agentdesk/contracts';
import { Skeleton } from '@/ds';
import { ConnectionRow } from '../components/ConnectionRow';
import { EmptyState } from '@/components/EmptyState';
import { PageHeader } from '@/components/PageHeader';
import { ProviderCard } from '@/components/ProviderCard';
import { RouteLoadError } from '@/components/RouteStates';
import cardStyles from '@/components/ProviderCard.module.css';
import rowStyles from '../components/ConnectionRow.module.css';
import styles from './Screens.module.css';

export interface ProjectConnectionsProps {
  state: 'loading' | 'error' | 'ready';
  /** This project's connections, each with what it is used for. */
  connections: ProjectConnectionItemDto[];
  /** The providers installed on this deployment, in the order Available plugins lists them. */
  providers: ProviderDto[];
  /** Whether the viewer may connect, reconnect and disconnect (`connection:create` on this project). */
  canManage: boolean;
  /** Whether the viewer may open Provider users (`connection-user-mapping:read` on this project). */
  canMapUsers: boolean;
  /** The provider whose connect is in flight (its button is busy). */
  connecting?: string | undefined;
  onConnect: (provider: string) => void;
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
  /** The layer over the page: the connect or disconnect dialog. */
  children?: ReactNode;
}

/**
 * The project's Connections page: the plugins the project is connected to, then the plugins it can connect.
 * Presentational: the route owns the data, the permission and the connect flow. A user without access never sees this
 * screen (the route shows its no-access view).
 */
export function ProjectConnections({
  state,
  connections,
  providers,
  canManage,
  canMapUsers,
  connecting,
  onConnect,
  onReconnect,
  onDisconnect,
  onConfigureWebhook,
  providerUsersHref,
  navigate = (href) => window.location.assign(href),
  onRetry,
  requestId,
  mappingCounts,
  openMenuConnectionId,
  children,
}: ProjectConnectionsProps) {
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

  return (
    <>
      <main className={styles.shellMain} id="main">
        <PageHeader
          title="Connections"
          meta={
            <span className="muted">
              Plugins this project is connected to.
              <span className={rowStyles.phoneHide}>
                {' '}
                Pick the repository and board from them on Repository and board.
              </span>
            </span>
          }
        />
        {state === 'loading' && (
          <div className={rowStyles.section} aria-busy="true" role="status" aria-label="Loading">
            <span aria-hidden="true">
              <Skeleton variant="block" height={22} width={120} />
            </span>
            <span className={rowStyles.list} aria-hidden="true">
              <Skeleton variant="block" height={72} width="100%" />
              <Skeleton variant="block" height={72} width="100%" />
            </span>
            <span aria-hidden="true">
              <Skeleton variant="block" height={22} width={160} />
            </span>
            <span className={cardStyles.grid} aria-hidden="true">
              <Skeleton variant="block" height={96} width="100%" />
              <Skeleton variant="block" height={96} width="100%" />
              <Skeleton variant="block" height={96} width="100%" />
            </span>
          </div>
        )}
        {state === 'error' && <RouteLoadError title="Internal server error" requestId={requestId} onRetry={onRetry} />}
        {state === 'ready' && (
          <>
            <section className={rowStyles.section} aria-labelledby="connections-connected">
              <h2 id="connections-connected" className={rowStyles.sectionTitle}>
                Connected
              </h2>
              {connections.length === 0 ? (
                <EmptyState
                  title="No plugins connected yet"
                  body="Connect a plugin below. Then pick this project's repository and board."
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
              )}
            </section>
            <section className={rowStyles.section} aria-labelledby="connections-available">
              <h2 id="connections-available" className={rowStyles.sectionTitle}>
                Available plugins
              </h2>
              <ul className={cardStyles.grid}>
                {providers.map((p) => (
                  <ProviderCard
                    key={p.id}
                    provider={p}
                    canConnect={canManage}
                    connecting={connecting === p.id}
                    onConnect={(provider) => onConnect(provider.id)}
                  />
                ))}
              </ul>
            </section>
          </>
        )}
      </main>
      {children}
    </>
  );
}
