import { useState, type ReactNode } from 'react';
import { Button, Dialog } from '@/ds';
import { DangerZone } from '@/components';
import styles from './Screens.module.css';
import { deleteProjectBody } from './deleteProjectCopy';

/** The one scroll area of a tab: focusable and named, so a keyboard user can scroll it. */
function PanelScroll({ label, lead, children }: { label: string; lead?: ReactNode; children: ReactNode }) {
  return (
    <div className={styles.agentScroll} role="region" aria-label={label} tabIndex={0}>
      {lead}
      {children}
    </div>
  );
}

/** The Danger zone tab: Delete project, behind a confirm dialog. */
export function DangerPanel({ onDeleteProject, lead }: { onDeleteProject(): void; lead?: ReactNode }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <PanelScroll label="Danger zone" lead={lead}>
      <div className={styles.dangerCol}>
        <DangerZone
          title="Delete project"
          body={deleteProjectBody}
          actionLabel="Delete project"
          onAction={() => setConfirming(true)}
        />
      </div>
      <Dialog
        open={confirming}
        title="Delete project"
        onClose={() => setConfirming(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button
              variant="solid-danger"
              icon="trash"
              onClick={() => {
                setConfirming(false);
                onDeleteProject();
              }}
            >
              Delete project
            </Button>
          </>
        }
      >
        <p>{deleteProjectBody}</p>
      </Dialog>
    </PanelScroll>
  );
}
