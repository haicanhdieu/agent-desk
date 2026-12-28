import type { ReactNode } from 'react';
import { Banner, Button, Dialog, Icon, Skeleton } from '@/ds';
import { repositoryBoardCopy as copy } from '@/mocks/connection';
import { DisconnectDialog, type DisconnectDialogProps } from '@/components/DisconnectDialog';
import { SideBlock, type SideBlockProps } from '@/components/SideBlock';
import type { SideEditPaneProps } from '@/components/SideEditPane';
import styles from './Screens.module.css';

export interface RepositoryBoardProps {
  state?: 'ready' | 'loading' | 'error';
  error?: { requestId?: string };
  onRetry?(): void;
  repository: SideBlockProps;
  board: SideBlockProps;
  /** The open Edit pane, drawn beside the page by the screen that holds it. */
  pane?: SideEditPaneProps;
  /** The "Remove from project" confirm. */
  remove?: DisconnectDialogProps;
  /** Set while the person is asked whether to drop unsaved changes. */
  discard?: { onKeep(): void; onDiscard(): void };
}

/** The content of "Sources": one block per side, each naming its own problems. */
export function RepositoryBoardPanel({
  state = 'ready',
  error,
  onRetry,
  repository,
  board,
  lead,
}: RepositoryBoardProps & { lead?: ReactNode }) {
  return (
    <div className={styles.agentScroll} role="region" aria-label={copy.pageTitle} tabIndex={0} data-pinned-heads>
      {lead}
      <div className={`${styles.agentPanelBody} ${styles.agentPanelBodyUncapped}`}>
        {state === 'loading' && (
          <div role="status" aria-busy="true" aria-label="Loading the connection">
            <Skeleton variant="text" lines={6} width="70%" />
          </div>
        )}
        {state === 'error' && (
          <Banner
            tone="err"
            icon={<Icon name="warning" size={16} />}
            live="assertive"
            actions={<Button onClick={onRetry}>Retry</Button>}
          >
            <span>Could not load the connection. Try again.</span>{' '}
            {error?.requestId && <span className="mono">Request ID: {error.requestId}</span>}
          </Banner>
        )}
        {state === 'ready' && (
          <>
            <SideBlock {...repository} />
            <SideBlock {...board} />
          </>
        )}
      </div>
    </div>
  );
}

/** The page's dialogs. Drawn beside the pane, not inside the panel: below 1024px an open pane hides the panel. */
export function RepositoryBoardDialogs({ remove, discard }: Pick<RepositoryBoardProps, 'remove' | 'discard'>) {
  return (
    <>
      {remove && <DisconnectDialog {...remove} />}
      {discard && (
        <Dialog
          open
          title={copy.discard.title}
          onClose={discard.onKeep}
          footer={
            <>
              <Button variant="ghost" onClick={discard.onKeep}>
                {copy.discard.keep}
              </Button>
              <Button variant="danger" onClick={discard.onDiscard}>
                {copy.discard.drop}
              </Button>
            </>
          }
        >
          <p>{copy.discard.body}</p>
        </Dialog>
      )}
    </>
  );
}
