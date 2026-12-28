import type { ReactNode } from 'react';
import { agentDestinationTitle } from '@/components';
import styles from './Screens.module.css';
import { DestinationShell, SetupWarningBanner, type DeskFrameData, type DestinationShellProps } from './DeskFrame';
import { DangerPanel } from './DeskAgentPanels';
import { limitsShell, type DeskLimitsProps } from './DeskLimits';
import { RepositoryBoardDialogs, RepositoryBoardPanel, type RepositoryBoardProps } from '@/screens/RepositoryBoard';
import { SideEditPane } from '@/components/SideEditPane';
import { repositoryBoardCopy } from '@/mocks/connection';

export type DeskAgentTab = 'github' | 'limits' | 'danger';

export interface DeskAgentProps {
  /** The project, its connection and the setup warning. */
  frame: DeskFrameData;
  /** The open destination; without it the screen shows Sources. */
  tab?: DeskAgentTab;
  /** The "Sources" page. */
  repositoryBoard?: RepositoryBoardProps;
  /** The Limits page. */
  limitsPage?: DeskLimitsProps;
  /** Called after the delete is confirmed in a dialog. Without it there is no Advance panel (project admins). */
  onDeleteProject?(): void;
}

/**
 * The supporting line of a destination: one full-width row under the page title and above the content, the layout
 * Routing rules and Runners already use (#365). The destinations no longer draw their own intro column.
 */
const destinationMeta = (copy: string): ReactNode => <span className={`muted ${styles.helpLine13}`}>{copy}</span>;

const DESTINATION_META: Partial<Record<DeskAgentTab, ReactNode>> = {
  github: destinationMeta(repositoryBoardCopy.meta),
};

export function DeskAgent({ frame, tab, repositoryBoard, limitsPage, onDeleteProject }: DeskAgentProps) {
  // The destinations live in the project sidebar, each at its own address: this screen only draws the one given. The
  // Advance route redirects a person without the right before it gets here; drawn without `onDeleteProject` anyway,
  // the screen still shows Sources and no delete panel.
  const active: DeskAgentTab = tab === 'danger' && onDeleteProject === undefined ? 'github' : (tab ?? 'github');

  const lead = frame.warning ? <SetupWarningBanner warning={frame.warning} /> : undefined;

  let shell: DestinationShellProps;
  if (active === 'github' && repositoryBoard !== undefined) {
    const { pane } = repositoryBoard;
    shell = {
      title: repositoryBoardCopy.pageTitle,
      meta: destinationMeta(repositoryBoardCopy.meta),
      children: <RepositoryBoardPanel {...repositoryBoard} lead={lead} />,
      paneOpen: pane !== undefined,
      aside: (
        <>
          {pane && <SideEditPane key={pane.side} {...pane} />}
          <RepositoryBoardDialogs {...repositoryBoard} />
        </>
      ),
    };
  } else if (active === 'limits' && limitsPage !== undefined) {
    shell = limitsShell({ ...limitsPage, lead });
  } else {
    shell = {
      title: agentDestinationTitle(active),
      meta: DESTINATION_META[active],
      children: active === 'danger' && onDeleteProject !== undefined && (
        <DangerPanel onDeleteProject={onDeleteProject} lead={lead} />
      ),
    };
  }
  // The shell draws the bar and the menu.
  return <DestinationShell {...shell} />;
}
