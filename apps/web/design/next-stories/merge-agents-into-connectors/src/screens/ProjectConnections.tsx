import type { ReactNode } from 'react';
import { Button } from '@/ds';
import { PageHeader } from '@/components/PageHeader';
import { ConnectPane, type ConnectPaneProps } from '../components/ConnectPane';
import { ConnectionList, type ConnectionListProps } from '../components/ConnectionList';
import styles from '@/screens/Screens.module.css';

export interface ProjectConnectionsProps extends ConnectionListProps {
  /** Add connection, in the page header's title row; only for a viewer who may connect, once the list is ready. */
  onAdd: () => void;
  /** The Add or Reconnect pane beside the list; none: closed. Never given to a viewer without `connection:create`. */
  pane?: ConnectPaneProps | undefined;
  /** The layer over the page: the disconnect or webhook dialog. */
  children?: ReactNode;
}

/**
 * The project's Connections page, laid out as the Agent page is: the page header, the list of connections with Add
 * connection, and the pane beside the list (below 1024px it replaces the list). Presentational: the route owns the
 * data, the permission, the pane's address (`?add=`, `?reconnect=`) and the connect flow. A user without access never
 * sees this screen (the route shows its no-access view).
 */
export function ProjectConnections({ pane, children, onAdd, ...list }: ProjectConnectionsProps) {
  const add =
    list.canManage && list.state === 'ready' ? (
      <Button variant="primary" icon="plus" onClick={onAdd}>
        Add connection
      </Button>
    ) : undefined;
  return (
    <>
      <main id="main" className={styles.shellSplitMain} data-pane-open={pane !== undefined || undefined}>
        <div className={`${styles.agentSettingsMain} ${styles.shellSplitCol}`}>
          <PageHeader title="Connections" actions={add} />
          <div className={styles.connectionsPanel}>
            <ConnectionList {...list} />
          </div>
        </div>
        {pane !== undefined && <ConnectPane {...pane} />}
      </main>
      {children}
    </>
  );
}
