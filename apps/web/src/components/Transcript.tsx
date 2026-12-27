import { useEffect, useLayoutEffect, useRef } from 'react';
import { Banner, Button, Icon, Skeleton } from '@/ds';
import { TranscriptThread, type TranscriptThreadProps } from './TranscriptThread';
import styles from './Transcript.module.css';

export type TranscriptProps = TranscriptThreadProps;

/** Older items were added above: the first of the old items that is still in the list now has more items before it. A replaced list is not a prepend. */
export function isPrepend(prevKeys: string[], nextKeys: string[]): boolean {
  // The old first item can be gone: a result whose call was on the older page now shows under that call.
  const at = prevKeys.findIndex((k) => nextKeys.includes(k));
  const kept = prevKeys[at];
  return kept !== undefined && nextKeys.indexOf(kept) > at;
}

/**
 * A saved agent conversation: read-only, opens at the bottom, drawn the way the agent's CLI prints it. Agent text is
 * rendered as sanitized Markdown (unsafe HTML never runs, images are never fetched); everything else is plain text.
 */
export function Transcript(props: TranscriptProps) {
  const { state, items, requestId, onRetry } = props;
  const logRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const prev = useRef<{ keys: string[]; height: number }>({ keys: [], height: 0 });

  useLayoutEffect(() => {
    const el = logRef.current;
    if (!el) return;
    const keys = items.map((i) => i.key);
    const before = prev.current;
    if (before.height > 0 && isPrepend(before.keys, keys)) {
      // Older items were added above: keep the first visible item where it was.
      el.scrollTop += el.scrollHeight - before.height;
    } else if (before.keys.length === 0 || before.height === 0 || keys[0] !== before.keys[0]) {
      el.scrollTop = el.scrollHeight;
    }
    prev.current = { keys, height: el.scrollHeight };
  }, [items, state]);

  // Opening an output or a subagent changes the height with no new items: the next "earlier messages" starts from it.
  const ready = state === 'ready' && items.length > 0;
  useEffect(() => {
    const content = contentRef.current;
    if (!ready || !content || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      if (logRef.current) prev.current.height = logRef.current.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [ready]);

  if (state === 'loading') {
    return (
      <div className={styles.fill}>
        <div className={styles.loading} role="status" aria-busy="true" aria-label="Loading the transcript">
          <Skeleton variant="text" lines={3} width="60%" />
          <Skeleton variant="text" lines={2} width="40%" />
          <Skeleton variant="text" lines={4} width="70%" />
        </div>
      </div>
    );
  }

  if (state === 'error') {
    return (
      <div className={styles.fill}>
        <Banner
          tone="err"
          title="Couldn't load the transcript"
          actions={
            <Button size="sm" icon="refresh" onClick={onRetry}>
              Retry
            </Button>
          }
        >
          {requestId && <span className={styles.requestId}>Request ID {requestId}</span>}
        </Banner>
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className={styles.empty}>
        <div className={styles.emptyInner}>
          <Icon name="transcript" size={28} />
          <h2>No conversation was saved for this run.</h2>
        </div>
      </div>
    );
  }

  return (
    <div ref={logRef} className={styles.log} role="log" aria-label="Transcript of the agent conversation">
      <div ref={contentRef} className={styles.content}>
        <TranscriptThread {...props} />
      </div>
    </div>
  );
}
