import type { ReactNode } from 'react';
import { Button } from '@/ds';
import { PageHeader } from '@/components/PageHeader';
import { ConnectPane, type ConnectPaneProps } from '../components/ConnectPane';
import { ProjectPluginList, type ProjectPluginListProps } from '../components/ProjectPluginList';
import { ProjectPluginPicker, type ProjectPluginPickerProps } from '../components/ProjectPluginPicker';
import { SidePane } from '@/components/SidePane';
import styles from '@/screens/Screens.module.css';

/** What the pane beside the list shows; one at a time, the last opened wins. */
export type ConnectorsPane =
  /** Add connector, first step: the enabled plugins the viewer may add. */
  | { kind: 'picker'; picker: ProjectPluginPickerProps; onClose: () => void }
  /** A connector plugin's connect form (Add after the picker, or Reconnect). */
  | { kind: 'connect'; props: ConnectPaneProps }
  /** An agent plugin's credential form (Add after the picker, or Edit/View of a row): the route renders AgentPane. */
  | { kind: 'agent'; content: ReactNode };

export interface ProjectConnectionsProps extends ProjectPluginListProps {
  /** Whether the viewer may add any kind. The page header offers Add connector; the list draws no button of its own. */
  canAdd: boolean;
  onAdd: () => void;
  /** The pane beside the list; none: closed. */
  pane?: ConnectorsPane | undefined;
  /** The layer over the page: the disconnect, delete or webhook dialog. */
  children?: ReactNode;
}

/**
 * The project's Connections page: one list of every connected plugin (agent, repository, board) with a type filter,
 * one Add connector button in the title row, and one pane beside the list (below 1024px it replaces the list).
 * Presentational: the route owns the data, the permissions, the filter and pane addresses (`?kind=`, `?add=`,
 * `?edit=`, `?reconnect=`) and the save flows. Add connector shows only for a viewer who may add a kind, once the
 * list is ready. A user without `connection:read` never sees this screen.
 */
export function ProjectConnections({ pane, children, canAdd, onAdd, ...list }: ProjectConnectionsProps) {
  const add =
    canAdd && list.state === 'ready' ? (
      <Button variant="primary" icon="plus" onClick={onAdd}>
        Add connector
      </Button>
    ) : undefined;
  return (
    <>
      <main id="main" className={styles.shellSplitMain} data-pane-open={pane !== undefined || undefined}>
        <div className={`${styles.agentSettingsMain} ${styles.shellSplitCol}`}>
          <PageHeader title="Connections" actions={add} />
          <div className={styles.connectionsPanel}>
            <ProjectPluginList {...list} />
          </div>
        </div>
        {pane?.kind === 'picker' && (
          <SidePane title="Add connector" onClose={pane.onClose}>
            <ProjectPluginPicker autoFocus {...pane.picker} />
          </SidePane>
        )}
        {pane?.kind === 'connect' && <ConnectPane {...pane.props} />}
        {pane?.kind === 'agent' && pane.content}
      </main>
      {children}
    </>
  );
}
