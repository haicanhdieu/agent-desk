import type { ConnectionHealth } from '@agentdesk/contracts';
import { useLayoutEffect, useRef } from 'react';
import { Banner, Button, Icon, InlineStatus, Skeleton } from '@/ds';
import { repositoryBoardCopy as copy } from '@/mocks/connection';
import styles from './SideBlock.module.css';

export interface BlockAction {
  label: string;
  href?: string;
  onClick?(): void;
  primary?: boolean;
}

export interface BlockProblem {
  tone: 'warn' | 'off';
  text: string;
  /** The fix next to the problem; none when only someone else can fix it (the text says who). */
  actions?: BlockAction[];
}

export interface SideBlockProps {
  title: string;
  description: string;
  state?: 'ready' | 'loading';
  /** The chosen repository or board with its plugin, account and connection health. */
  choice?: { name: string; provider: string; account: string; health: ConnectionHealth };
  /** Nothing chosen: what the side is for and the one thing to do. */
  empty?: { text: string; action?: BlockAction };
  trigger?: {
    label: string;
    mode: string;
    /** Last comment, or last and next check. */
    activity?: string;
    /** Only on a side that polls. */
    checkNow?: { label: string; busy?: boolean; error?: string; onClick(): void };
  };
  problems?: BlockProblem[];
  /** Absent for a person who may only view, and while nothing is chosen. */
  onEdit?: (() => void) | undefined;
}

const HEALTH = {
  working: { tone: 'ok', icon: 'check' },
  needs_reconnect: { tone: 'idle', icon: 'warning' },
  unavailable: { tone: 'off', icon: 'info' },
} as const;

function Action({ action }: { action: BlockAction }) {
  return (
    <Button
      size="sm"
      {...(action.primary && { variant: 'primary' as const })}
      {...(action.href ? { href: action.href } : { onClick: action.onClick })}
    >
      {action.label}
    </Button>
  );
}

/** One side of "Sources": what is chosen, how comments are noticed, and each problem with its fix. */
export function SideBlock({
  title,
  description,
  state = 'ready',
  choice,
  empty,
  trigger,
  problems,
  onEdit,
}: SideBlockProps) {
  const head = useRef<HTMLDivElement>(null);
  // The measured height of the pinned header is the room its scroll area keeps clear for focus and paging.
  useLayoutEffect(() => {
    const el = head.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      el.closest<HTMLElement>('[data-pinned-heads]')?.style.setProperty('--head-height', `${el.offsetHeight}px`);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <section className={styles.block} aria-label={`${title} settings`}>
      {/* A child of the block, not of its first part, so it can stay pinned over the whole block. */}
      {/* Only the title and Edit are pinned: more would fill a short, narrow window. */}
      <div ref={head} className={styles.head}>
        <h2>{title}</h2>
        {state === 'ready' && choice && onEdit && (
          <Button size="sm" onClick={onEdit} aria-label={`${copy.edit} ${title.toLowerCase()}`}>
            {copy.edit}
          </Button>
        )}
      </div>
      <div className={styles.part}>
        <span className={`muted ${styles.meta}`}>{description}</span>
        {state === 'loading' && (
          <div role="status" aria-busy="true" aria-label={`Loading ${title.toLowerCase()}`}>
            <Skeleton variant="text" lines={3} width="70%" />
          </div>
        )}
        {state === 'ready' && empty && (
          <>
            <p className="muted">{empty.text}</p>
            {empty.action && (
              <div className={styles.row}>
                <Action action={empty.action} />
              </div>
            )}
          </>
        )}
        {state === 'ready' && choice && (
          <>
            <p className={`mono ${styles.name}`}>{choice.name}</p>
            <div className={styles.meta}>
              <span>{`${choice.provider} · ${choice.account}`}</span>
              <InlineStatus
                tone={HEALTH[choice.health].tone}
                icon={<Icon name={HEALTH[choice.health].icon} size={12} />}
              >
                {copy.health[choice.health]}
              </InlineStatus>
            </div>
          </>
        )}
        {/* Always on the page: a screen reader reads what is put into a region it already knows, not a new one. */}
        <div role="status" className={styles.problems}>
          {state === 'ready' &&
            problems?.map((problem) => (
              <Banner
                key={problem.text}
                tone={problem.tone}
                icon={<Icon name={problem.tone === 'off' ? 'info' : 'warning'} size={16} />}
                actionsPlacement="below"
                actions={problem.actions?.map((action) => (
                  <Action key={action.label} action={action} />
                ))}
              >
                {problem.text}
              </Banner>
            ))}
        </div>
      </div>
      {state === 'ready' && choice && trigger && (
        <div className={styles.part}>
          <span className={`muted ${styles.meta}`}>{trigger.label}</span>
          <div className={`${styles.row} ${styles.spread}`}>
            <strong>{trigger.mode}</strong>
            {trigger.activity && <span className={`muted ${styles.meta}`}>{trigger.activity}</span>}
          </div>
          {trigger.checkNow && (
            <div className={styles.row}>
              <Button
                variant="ghost"
                size="sm"
                icon="refresh"
                disabled={trigger.checkNow.busy}
                onClick={trigger.checkNow.onClick}
              >
                {trigger.checkNow.label}
              </Button>
            </div>
          )}
          {trigger.checkNow?.error && (
            <Banner tone="err" icon={<Icon name="warning" size={16} />} live="assertive">
              {trigger.checkNow.error}
            </Banner>
          )}
        </div>
      )}
    </section>
  );
}
