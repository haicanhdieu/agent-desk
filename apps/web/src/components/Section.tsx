import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/ds';
import styles from './SidePanel.module.css';

export interface SectionProps {
  title: string;
  aside?: ReactNode;
  /** A Show/Hide toggle in the header, and a body with a maximum height that scrolls on its own. */
  collapsible?: boolean;
  /** Start a collapsible section expanded (default) or collapsed. */
  defaultOpen?: boolean;
  children?: ReactNode;
}

export function Section({ title, aside, collapsible, defaultOpen = true, children }: SectionProps) {
  const [open, setOpen] = useState(defaultOpen);
  const titleId = useId();
  const toggleId = useId();
  const bodyId = useId();
  return (
    <section className={styles.sec}>
      <div className={styles['sec-h']}>
        <span id={titleId}>{title}</span>
        {collapsible ? (
          <span className={styles.secAside}>
            {aside}
            <Button
              id={toggleId}
              variant="ghost"
              size="sm"
              iconRight={open ? 'chevron-down' : 'chevron-right'}
              aria-expanded={open}
              aria-controls={bodyId}
              // Named after its section too ("Hide Run"), so the toggles differ in a list of buttons.
              aria-labelledby={`${toggleId} ${titleId}`}
              onClick={() => setOpen((o) => !o)}
            >
              {open ? 'Hide' : 'Show'}
            </Button>
          </span>
        ) : (
          aside
        )}
      </div>
      {collapsible ? (
        <SectionBody id={bodyId} label={title} hidden={!open}>
          {children}
        </SectionBody>
      ) : (
        children
      )}
    </section>
  );
}

/** The body's own padding, top and bottom, as `.secBody` sets it. */
const BODY_PADDING = 8;

function SectionBody({
  id,
  label,
  hidden,
  children,
}: {
  id: string;
  label: string;
  hidden: boolean;
  children: ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  // Unknown until measured: the CSS then scrolls, so nothing ever spills out of the section.
  const [scrolls, setScrolls] = useState<boolean>();

  useEffect(() => {
    const box = body.current;
    const inner = content.current;
    if (!box || !inner || typeof ResizeObserver === 'undefined') return undefined;
    // The content's own height, not scrollHeight: a tooltip that hangs over the body is not content to scroll to.
    const observer = new ResizeObserver(() => setScrolls(inner.offsetHeight + BODY_PADDING > box.clientHeight));
    observer.observe(box);
    observer.observe(inner);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={body}
      id={id}
      className={scrolls === false ? `${styles.secBody} ${styles.secFits}` : styles.secBody}
      hidden={hidden}
      // A named landmark and a tab stop only while there is something to scroll to.
      {...(scrolls && { role: 'region', 'aria-label': label, tabIndex: 0 })}
    >
      <div ref={content} className={styles.secContent}>
        {children}
      </div>
    </div>
  );
}
