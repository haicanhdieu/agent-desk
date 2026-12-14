import { useId, type ReactNode } from 'react';
import { IconButton } from '@/ds';
import styles from '@/components/Composites.module.css';

export interface SidePaneProps {
  /** A string, or the title with a mark beside it (the Connections pane names the plugin). */
  title: ReactNode;
  width?: number;
  onClose(): void;
  children: ReactNode;
  footer?: ReactNode;
}

export function SidePane({ title, width = 560, onClose, children, footer }: SidePaneProps) {
  const id = useId();
  return (
    <aside className={styles.pane} style={{ width }} aria-labelledby={id}>
      <div className={styles.paneHead}>
        <h2 id={id}>{title}</h2>
        <IconButton icon="x" aria-label="Close" onClick={onClose} />
      </div>
      <div className={styles.paneBody}>{children}</div>
      {footer && <div className={styles.paneFoot}>{footer}</div>}
    </aside>
  );
}
