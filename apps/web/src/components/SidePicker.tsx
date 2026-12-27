import { useState } from 'react';
import type { ProjectConnectionItemDto, ProviderDto } from '@agentdesk/contracts';
import { Banner, Field, Icon, SearchInput, Select, Skeleton } from '@/ds';
import { repositoryBoardCopy, sidePickerCopy } from '@/mocks/connection';
import styles from './ConnectPane.module.css';
import { CardSelect } from './CardSelect';
import { needsReconnectMessage, unavailableMessage } from './ProjectNotices';

export interface SidePickerProps {
  /** `code` is the Repository section, `board` the Board section. */
  side: 'code' | 'board';
  /** The project's connections; only those whose plugin has this side's type are offered. */
  connections: readonly ProjectConnectionItemDto[];
  providers: readonly ProviderDto[];
  /** The current choice. `path` is null or empty until one is picked. */
  value: { connectionId: string | null; path: string | null };
  /** The selected connection's repositories or boards. */
  items: { state: 'idle' | 'loading' | 'error' | 'ready'; list: readonly { path: string; label: string }[] };
  /** The saved choice with its name, for when the list no longer has it. */
  savedPick?: { path: string; label: string };
  onConnectionChange: (connectionId: string) => void;
  onPathChange: (path: string) => void;
  /** The name of the connection select. */
  connectionLabel?: string;
}

/** A list of this length or more (more than 8 items) gets a search box. */
const SEARCH_FROM = 9;

const nameOf = (id: string, providers: readonly ProviderDto[]) =>
  providers.find((p) => p.id === id)?.displayName ?? `${id.charAt(0).toUpperCase()}${id.slice(1)}`;

/**
 * "Connected plugin" select, then the repository or board dropdown of the chosen connection. A plugin change empties the
 * path, so Save stays off until one is picked from the new list. Names are drawn as text, never as markup.
 */
export function SidePicker({
  side,
  connections,
  providers,
  value,
  items,
  savedPick,
  onConnectionChange,
  onPathChange,
  connectionLabel = 'Connected plugin',
}: SidePickerProps) {
  const [query, setQuery] = useState('');
  const copy = sidePickerCopy[side];
  const offered = connections.filter((c) => c.capabilities[side]);
  const connection = offered.find((c) => c.id === value.connectionId);
  const name = connection ? nameOf(connection.provider, providers) : '';
  const working = connection?.health === 'working';
  const searchable = items.list.length >= SEARCH_FROM;
  const wanted = query.trim().toLowerCase();
  const shown = searchable && wanted ? items.list.filter((i) => i.label.toLowerCase().includes(wanted)) : items.list;
  const card = (item: { path: string; label: string }) => ({
    value: item.path,
    title: <span className="mono">{item.label}</span>,
  });
  // The closed control keeps naming the pick while a search hides it, or when the list no longer has it.
  const unlisted = savedPick?.path === value.path ? savedPick : undefined;
  const picked = value.path
    ? card(items.list.find((i) => i.path === value.path) ?? unlisted ?? { path: value.path, label: value.path })
    : undefined;
  return (
    <div className={styles.body}>
      <Field label={connectionLabel}>
        {({ id, describedBy }) => (
          <Select
            id={id}
            aria-describedby={describedBy}
            value={value.connectionId ?? ''}
            onChange={(e) => {
              onConnectionChange(e.target.value);
              onPathChange('');
              setQuery('');
            }}
          >
            {value.connectionId === null && <option value="" />}
            {offered.map((c) => (
              <option key={c.id} value={c.id}>
                {nameOf(c.provider, providers)} · {c.accountName}
              </option>
            ))}
          </Select>
        )}
      </Field>
      {connection?.health === 'needs_reconnect' && (
        <Banner tone="warn" icon={<Icon name="warning" size={16} />} title="Needs reconnect" live="polite">
          {needsReconnectMessage(name)}
        </Banner>
      )}
      {connection?.health === 'unavailable' && (
        <Banner tone="off" icon={<Icon name="info" size={16} />} title={`${name} is unavailable`} live="polite">
          {unavailableMessage(name)}
        </Banner>
      )}
      {working && items.state === 'loading' && (
        <div role="status" aria-busy="true" aria-label={`Loading ${copy.plural}`} className={styles.choices}>
          <Skeleton variant="block" height={52} width="100%" />
          <Skeleton variant="block" height={52} width="100%" />
        </div>
      )}
      {working && items.state === 'error' && (
        <Banner
          tone="err"
          icon={<Icon name="warning" size={16} />}
          title={`Could not load ${copy.plural}`}
          live="assertive"
        >
          Check that the connection still works, then pick the plugin again.
        </Banner>
      )}
      {working && items.state === 'ready' && items.list.length === 0 && (
        <Banner tone="off" icon={<Icon name="info" size={16} />} title={copy.empty}>
          {`This plugin has no ${copy.noun} this project can use. Check what the connection can access, then try again.`}
        </Banner>
      )}
      {working && items.state === 'ready' && items.list.length > 0 && (
        <CardSelect
          label={copy.label}
          value={value.path || null}
          picked={picked}
          placeholder={copy.choose}
          options={shown.map(card)}
          onChange={onPathChange}
          onClose={() => setQuery('')}
          emptyText={repositoryBoardCopy.search.none}
          header={
            searchable ? (
              <SearchInput
                aria-label={repositoryBoardCopy.search[side]}
                placeholder={repositoryBoardCopy.search[side]}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onClear={() => setQuery('')}
              />
            ) : undefined
          }
        />
      )}
    </div>
  );
}
