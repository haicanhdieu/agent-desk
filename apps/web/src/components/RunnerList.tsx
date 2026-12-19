import type { ReactNode } from 'react';
import { AppLink, LabelChip } from '@/ds';
import styles from './RunnerList.module.css';

/** One runner as the list shows it; the words are worked out by the route's mapper. */
export interface RunnerListItem {
  id: string;
  name: string;
  isDefault: boolean;
  /** The runner's size is above the project maximum (lowered since): runs on it fail. */
  aboveMaximum: boolean;
  /** "4 cores · 8 GB". */
  size: string;
  /** "2 variables · 1 secret · setup v2" or "… · no setup script". */
  contents: string;
  /** "Used by 3 spawners", "Used by 1 spawner" or "Not used yet". */
  usage: string;
  /** In-app href of the runner (its pane); defaults to `#<id>`. */
  href?: string;
}

export interface RunnerListProps {
  runners: RunnerListItem[];
  /** The open runner. */
  activeId?: string;
  /** Called on a plain click of a runner; the link's own navigation is then skipped. */
  onSelect?(id: string): void;
  /** Drawn under the list. */
  footer?: ReactNode;
}

/** The project's runners, the default first: each row opens the runner in the pane beside the list. */
export function RunnerList({ runners, activeId, onSelect, footer }: RunnerListProps) {
  return (
    <div className={styles.list}>
      <nav className={styles.nav} aria-label="Runners list">
        <ul className={styles.items}>
          {runners.map((r) => {
            const active = r.id === activeId;
            return (
              <li key={r.id}>
                <AppLink
                  href={r.href ?? `#${r.id}`}
                  className={[styles.row, active && styles.active].filter(Boolean).join(' ')}
                  aria-current={active ? 'page' : undefined}
                  onClick={
                    onSelect &&
                    ((e) => {
                      // Modified clicks (new tab, new window) keep the link's default.
                      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                      e.preventDefault();
                      onSelect(r.id);
                    })
                  }
                >
                  <span className={styles.top}>
                    <b className={styles.name} title={r.name}>
                      {r.name}
                    </b>
                    {r.isDefault && <LabelChip name="Default" />}
                    {r.aboveMaximum && <LabelChip name="Above maximum" tone="idle" />}
                  </span>
                  <span className={styles.meta}>{r.size}</span>
                  <span className={styles.meta}>{r.contents}</span>
                  <span className={styles.usage}>{r.usage}</span>
                </AppLink>
              </li>
            );
          })}
        </ul>
      </nav>
      {footer}
    </div>
  );
}
