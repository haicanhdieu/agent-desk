import { useEffect, useRef, type ReactNode } from 'react';
import type { ProjectConnectionItemDto, ProviderDto } from '@agentdesk/contracts';
import { Banner, Button, Icon, Skeleton } from '@/ds';
import type { AgentRowView } from '@/mocks/types';
import { EmptyState } from '@/components/EmptyState';
import { RouteLoadError } from '@/components/RouteStates';
import { AgentRow } from './AgentRow';
import { ConnectionRow } from './ConnectionRow';
import { FilterChip, FilterChips } from './FilterChip';
import rowStyles from './ConnectionRow.module.css';
import styles from './ProjectPluginList.module.css';

/** The three kinds of connector a project has, in list order: agent first, then repository, then board. */
export const PLUGIN_KINDS = ['agent', 'repo', 'board'] as const;
export type PluginKind = (typeof PLUGIN_KINDS)[number];
export const KIND_LABEL: Record<PluginKind, string> = { agent: 'Agent', repo: 'Repository', board: 'Board' };

/** The kinds a connection serves, from its plugin's capabilities; a repository-and-board one has both. */
export function connectionKinds(c: ProjectConnectionItemDto): PluginKind[] {
  return [c.capabilities.code ? 'repo' : null, c.capabilities.board ? 'board' : null].filter(
    (k): k is PluginKind => k !== null,
  );
}

export interface ProjectPluginListProps {
  /** `error`: both sources failed. One failing source is `failed`: the rows that loaded still show. */
  state: 'loading' | 'ready' | 'error';
  /** The agent rows; left out when the viewer lacks `agent:read` (no agent rows, no Agent chip). */
  agents?: AgentRowView[] | undefined;
  /** The project's repository and board connections. */
  connections: ProjectConnectionItemDto[];
  /** The installed connector plugins: each connection finds its logo and name here. */
  providers: ProviderDto[];
  /** The kinds shown (`?kind=`). At least one is on. */
  kinds: ReadonlySet<PluginKind>;
  /** The viewer turns a kind on or off. The last kind that is on stays on. */
  onToggleKind: (kind: PluginKind) => void;
  /** One source failed to load: its rows are missing and the banner offers Retry. */
  failed?: 'agents' | 'connections' | undefined;
  /** Whether the viewer may add any kind: the empty state then offers Add connector. */
  canAdd: boolean;
  onAdd: () => void;
  /** Whether the viewer may edit, test and delete agents (`agent:update`). */
  canManageAgents: boolean;
  /** Whether the viewer may reconnect and disconnect connections (`connection:create`). */
  canManageConnections: boolean;
  canMapUsers: boolean;
  onEditAgent: (agent: AgentRowView) => void;
  onTestAgent: (agent: AgentRowView) => void;
  onSetDefaultAgent: (agent: AgentRowView) => void;
  onDeleteAgent: (agent: AgentRowView) => void;
  onReconnect: (id: string) => void;
  onDisconnect: (id: string) => void;
  onConfigureWebhook?: ((id: string) => void) | undefined;
  providerUsersHref: (id: string) => string;
  navigate?: ((href: string) => void) | undefined;
  onRetry: () => void;
  requestId?: string | undefined;
  mappingCounts?: Readonly<Record<string, number>> | undefined;
  /** Connector plugins turned off: their rows read Unavailable. */
  disabledProviders?: ReadonlySet<string> | undefined;
  /** Agents whose plugin is turned off: their rows read Unavailable and offer View only. */
  unavailableAgentIds?: ReadonlySet<string> | undefined;
  testingAgentId?: string | undefined;
  /** Stories only: render this connection's row menu open. */
  openMenuConnectionId?: string | undefined;
  /** A banner shown first in the scroll region, such as the project's setup warning. */
  banner?: ReactNode;
}

const SKELETON_ROWS = 3;

/**
 * The project's connectors in one list: the filter bar (Show: Agent, Repository, Board), then the rows in kind order
 * (agents, repositories, boards), each row with its type. Add connector is the page header's action; the empty state
 * repeats it for a viewer who may add. One source failing keeps the other's rows and adds a banner with Retry.
 * Names and labels render as text only.
 */
export function ProjectPluginList({
  state,
  agents,
  connections,
  providers,
  kinds,
  onToggleKind,
  failed,
  canAdd,
  onAdd,
  canManageAgents,
  canManageConnections,
  canMapUsers,
  onEditAgent,
  onTestAgent,
  onSetDefaultAgent,
  onDeleteAgent,
  onReconnect,
  onDisconnect,
  onConfigureWebhook,
  providerUsersHref,
  navigate = (href) => window.location.assign(href),
  onRetry,
  requestId,
  mappingCounts,
  disabledProviders,
  unavailableAgentIds,
  testingAgentId,
  openMenuConnectionId,
  banner,
}: ProjectPluginListProps) {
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

  // A viewer without agent:read has no Agent chip and no agent rows.
  const readable = PLUGIN_KINDS.filter((k) => k !== 'agent' || agents !== undefined);
  const onCount = readable.filter((k) => kinds.has(k)).length;
  const shownAgents = kinds.has('agent') ? (agents ?? []) : [];
  const shownConnections = connections
    // A connection whose plugin is gone has no kinds: it shows as Unavailable whenever Repository or Board is on.
    .filter((c) => {
      const own = connectionKinds(c);
      return own.length === 0 ? kinds.has('repo') || kinds.has('board') : own.some((k) => kinds.has(k));
    })
    // A multi-kind row sits by its first kind; repo rows before board rows, today's order inside a kind.
    .map((c, i) => ({ c, i, rank: PLUGIN_KINDS.indexOf(connectionKinds(c)[0] ?? 'board') }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map(({ c }) => c);
  const none = shownAgents.length === 0 && shownConnections.length === 0;
  const onlyKind = onCount === 1 ? readable.find((k) => kinds.has(k)) : undefined;
  const filtered = readable.some((k) => !kinds.has(k));

  return (
    // No heading here: the page header owns the title.
    <section className={styles.list}>
      <header className={styles.head}>
        <p className={styles.text}>
          Agents, repositories and boards this project is connected to.
          <span className={rowStyles.phoneHide}> Pick the repository and board from them on Repository and board.</span>
        </p>
        <p className={styles.hint} id="kind-filter-hint">
          Show: select one or more kinds
        </p>
        <FilterChips aria-label="Show, select one or more kinds">
          {readable.map((k) => (
            <FilterChip
              key={k}
              label={KIND_LABEL[k]}
              on={kinds.has(k)}
              // A check on each chip that is on, so several together read as a multi-select.
              icon={kinds.has(k) ? <Icon name="check" size={14} /> : undefined}
              // The last kind that is on cannot be turned off: the list is never blank because of the filter.
              onClick={() => {
                if (kinds.has(k) && onCount === 1) return;
                onToggleKind(k);
              }}
            />
          ))}
        </FilterChips>
      </header>
      <div className={styles.scroll} role="region" aria-label="Connectors list" tabIndex={0}>
        {banner}
        {state === 'ready' && failed !== undefined && (
          <Banner
            tone="err"
            icon={<Icon name="warning" size={16} />}
            live="assertive"
            actions={
              <Button size="sm" onClick={onRetry}>
                Retry
              </Button>
            }
          >
            {failed === 'agents' ? 'Agents could not be loaded.' : 'Repositories and boards could not be loaded.'}
            {requestId !== undefined && ` Request ID ${requestId}.`}
          </Banner>
        )}
        {state === 'loading' && (
          <div role="status" aria-label="Loading connectors" aria-busy="true">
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
        {state === 'ready' && none && failed === undefined && (
          <EmptyState
            title={
              filtered
                ? onlyKind !== undefined
                  ? `No ${KIND_LABEL[onlyKind].toLowerCase()} connectors yet`
                  : 'No connectors of these kinds yet'
                : 'No connectors yet'
            }
            headingLevel={2}
            body="Add a connector. Then pick this project's repository and board."
            action={
              canAdd ? (
                <Button variant="primary" icon="plus" onClick={onAdd}>
                  Add connector
                </Button>
              ) : undefined
            }
          />
        )}
        {state === 'ready' && !none && (
          <ul ref={listRef} className={rowStyles.list}>
            {shownAgents.map((a) => (
              <AgentRow
                key={a.id}
                agent={a}
                typeLabel={KIND_LABEL.agent}
                readOnly={!canManageAgents}
                unavailable={unavailableAgentIds?.has(a.id) === true}
                testing={testingAgentId === a.id}
                onlyAgent={(agents ?? []).length === 1}
                onEdit={onEditAgent}
                onTest={onTestAgent}
                onSetDefault={onSetDefaultAgent}
                onDelete={onDeleteAgent}
              />
            ))}
            {shownConnections.map((c) => (
              <ConnectionRow
                key={c.id}
                connection={c}
                provider={providers.find((p) => p.id === c.provider) ?? null}
                canManage={canManageConnections}
                canMapUsers={canMapUsers}
                pluginDisabled={disabledProviders?.has(c.provider) === true}
                typeLabels={connectionKinds(c).map((k) => KIND_LABEL[k])}
                onReconnect={(row) => onReconnect(row.id)}
                onDisconnect={(row) => onDisconnect(row.id)}
                {...(onConfigureWebhook && { onConfigureWebhook: (row) => onConfigureWebhook(row.id) })}
                onProviderUsers={(row) => navigate(providerUsersHref(row.id))}
                {...(mappingCounts?.[c.id] !== undefined && { mappingCount: mappingCounts[c.id] })}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
