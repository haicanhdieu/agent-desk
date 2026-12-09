import { useEffect, useRef, type ReactNode } from 'react';
import type { ConnectionDto, ProviderDto } from '@agentdesk/contracts';
import { Button, Skeleton } from '@/ds';
import { ConnectionRow } from '@/components/ConnectionRow';
import { EmptyState } from '@/components/EmptyState';
import { PageHeader } from '@/components/PageHeader';
import { ProviderCard } from '@/components/ProviderCard';
import { RouteLoadError } from '@/components/RouteStates';
import cardStyles from '@/components/ProviderCard.module.css';
import rowStyles from '@/components/ConnectionRow.module.css';
import styles from './Screens.module.css';

export interface OrgConnectionsProps {
  state: 'loading' | 'error' | 'forbidden' | 'ready';
  /** The providers installed on this deployment, in the order the Available tools list them. */
  providers: ProviderDto[];
  connections: ConnectionDto[];
  /** Whether the viewer may connect and reconnect tools; without it the page only shows them. */
  canConnect: boolean;
  /** The support reference of a failed load. */
  requestId?: string | undefined;
  onRetry: () => void;
  onConnect: (provider: ProviderDto) => void;
  onReconnect: (connection: ConnectionDto) => void;
  /** Opens a working connection's Provider users page; given only to viewers who may read mappings. */
  onProviderUsers?: ((connection: ConnectionDto) => void) | undefined;
  /** The provider whose connect is in flight (its button is busy). */
  connectingProviderId?: string | undefined;
  /** The no-access page's way out; omitted, the page has no button. */
  projectsHref?: string | undefined;
  /** Stories only: render this connection's row menu open. */
  openMenuConnectionId?: string | undefined;
  /** The layer over the page: the connect dialog. */
  children?: ReactNode;
}

/**
 * Settings, Connections: the tools the organization is connected to, then the tools it can connect. Presentational:
 * the route owns the data, the permission and the connect flow.
 */
export function OrgConnections({
  state,
  providers,
  connections,
  canConnect,
  requestId,
  onRetry,
  onConnect,
  onReconnect,
  onProviderUsers,
  connectingProviderId,
  projectsHref,
  openMenuConnectionId,
  children,
}: OrgConnectionsProps) {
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

  if (state === 'forbidden') {
    return (
      <main id="main" className={styles.emptyNotice}>
        <div className={styles.emptyNoticeCol}>
          <h1>You don&apos;t have access</h1>
          <p className="muted">Ask an owner of this organization to give you access.</p>
          {projectsHref !== undefined && (
            <div className={styles.welcomeActions}>
              <Button variant="primary" href={projectsHref}>
                Go to projects
              </Button>
            </div>
          )}
        </div>
      </main>
    );
  }

  return (
    <>
      <main className={styles.shellMain} id="main">
        <PageHeader
          title="Connections"
          meta={
            <span className="muted">
              Tools this organization works with.
              <span className={rowStyles.phoneHide}> A project picks one repository and one board from them.</span>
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
                  title="No tools connected yet"
                  body="Connect a tool below. Projects pick their repository and board from the tools you connect."
                />
              ) : (
                <ul ref={listRef} className={rowStyles.list}>
                  {connections.map((c) => (
                    <ConnectionRow
                      key={c.id}
                      connection={c}
                      provider={providers.find((p) => p.id === c.provider) ?? null}
                      canManage={canConnect}
                      onReconnect={onReconnect}
                      {...(onProviderUsers !== undefined && { onProviderUsers })}
                    />
                  ))}
                </ul>
              )}
            </section>
            <section className={rowStyles.section} aria-labelledby="connections-available">
              <h2 id="connections-available" className={rowStyles.sectionTitle}>
                Available tools
              </h2>
              <ul className={cardStyles.grid}>
                {providers.map((p) => (
                  <ProviderCard
                    key={p.id}
                    provider={p}
                    canConnect={canConnect}
                    connecting={connectingProviderId === p.id}
                    onConnect={onConnect}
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
