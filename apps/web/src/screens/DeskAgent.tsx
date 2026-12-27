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
  /** The open destination; without it the screen shows Repository and board. */
  tab?: DeskAgentTab;
  /** The "Repository and board" page. */
  repositoryBoard?: RepositoryBoardProps;
  /** The Limits page. */
  limitsPage?: DeskLimitsProps;
  /** Called after the delete is confirmed in a dialog. Without it there is no Danger zone panel (project admins). */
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
  // The destinations live in the project sidebar now: this screen only draws the one the address selected. Danger
  // without the right (a project admin) falls back to Repository and board.
  const active: DeskAgentTab = tab === 'danger' && onDeleteProject === undefined ? 'github' : (tab ?? 'github');

  const lead = frame.warning ? <SetupWarningBanner warning={frame.warning} /> : undefined;
  // Picks stay while another destination is shown, so leaving from there asks too.
  const leaving = <RepositoryBoardDialogs discard={repositoryBoard?.discard} />;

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
    const limits = limitsShell({ ...limitsPage, lead });
    shell = {
      ...limits,
      aside: (
        <>
          {limits.aside}
          {leaving}
        </>
      ),
    };
  } else {
    shell = {
      title: agentDestinationTitle(active),
      meta: DESTINATION_META[active],
      children: active === 'danger' && onDeleteProject !== undefined && (
        <DangerPanel onDeleteProject={onDeleteProject} lead={lead} />
      ),
      aside: leaving,
    };
  }
  // The shell draws the bar and the menu. One component for every destination: the header stays mounted between them.
  return <DestinationShell {...shell} />;
}
