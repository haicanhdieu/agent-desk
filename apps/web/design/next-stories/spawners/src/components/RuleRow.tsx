import { Button, Icon, IconButton, InlineStatus, Popover, Toggle } from '@/ds';
import { useId } from 'react';
import { RuleSentence, spawnerName, type RuleDraft } from './RuleSentence';
import own from './RuleRow.module.css';
import styles from '@/components/Composites.module.css';
import { useRowMenu } from '@/components/useRowMenu';

export interface RuleRowProps {
  rule: RuleDraft & { id: string };
  stats: string;
  warning?: string;
  /** Why the system holds the spawner (firings and comments start no run); Run now is disabled with it. */
  paused?: string;
  selected?: boolean;
  onToggle(next: boolean): void;
  /** Opens the spawner; also the menu's Edit. */
  onSelect?(): void;
  /** The menu's Delete; the screen confirms first. */
  onDelete?(): void;
  /** The menu's Run now, on a scheduled spawner for someone with run:create on the project; absent hides it. */
  onRunNow?(): void;
  /** A Run now is on its way: the menu item is disabled and busy. */
  runNowPending?: boolean;
}

export function RuleRow({
  rule,
  stats,
  warning,
  paused,
  selected,
  onToggle,
  onSelect,
  onDelete,
  onRunNow,
  runNowPending,
}: RuleRowProps) {
  const { menuAt, open, moreRef, toggleMenu, closeMenu } = useRowMenu();
  const pick = (action: (() => void) | undefined) => () => {
    closeMenu();
    action?.();
  };
  const scheduled = rule.trigger === 'schedule';
  const name = spawnerName(rule);
  const runNow = scheduled ? onRunNow : undefined;
  const runNowHelpId = useId();

  const sentence = (
    <span className={rule.enabled ? undefined : styles.faintText}>
      <span className={own.head}>
        <Icon name={scheduled ? 'clock' : 'rule'} size={14} />
        <span className="sr-only">{scheduled ? 'Scheduled' : 'By command'}</span>
        <b className={own.name}>{name}</b>
      </span>
      <RuleSentence rule={rule} variant="plain" />
    </span>
  );
  return (
    <div
      className={[styles.ruleRow, selected && styles.selected].filter(Boolean).join(' ')}
      aria-current={selected ? 'true' : undefined}
    >
      <Toggle aria-label={`Enable spawner ${name}`} checked={rule.enabled} onChange={onToggle} />
      <div className={styles.ruleBody}>
        {onSelect ? (
          <button type="button" className={styles.ruleSelect} aria-label={`Edit spawner ${name}`} onClick={onSelect}>
            {sentence}
          </button>
        ) : (
          sentence
        )}
        {paused && (
          <InlineStatus tone="off" icon={<Icon name="pause" size={14} />}>
            Paused: {paused}
          </InlineStatus>
        )}
        {warning && (
          <InlineStatus tone="idle" icon={<Icon name="warning" size={14} />}>
            {warning}
          </InlineStatus>
        )}
      </div>
      <span className={styles.stats}>{stats}</span>
      <span ref={moreRef} className={styles.ruleMore}>
        <IconButton
          icon="more"
          aria-label={`More actions for ${name}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={!onSelect && !onDelete && !runNow}
          onClick={toggleMenu}
        />
        <Popover
          open={open}
          label={`Actions for ${name}`}
          onClose={closeMenu}
          style={{ position: 'fixed', top: menuAt?.top, right: menuAt?.right, padding: 6, gap: 2 }}
        >
          {runNow && (
            <>
              <Button
                variant="ghost"
                size="sm"
                icon="play"
                className={styles.menuAction}
                disabled={paused !== undefined || runNowPending}
                aria-busy={runNowPending || undefined}
                aria-describedby={paused ? runNowHelpId : undefined}
                onClick={pick(runNow)}
              >
                Run now
              </Button>
              {paused && (
                <span id={runNowHelpId} className={own.menuHelp}>
                  {paused}
                </span>
              )}
            </>
          )}
          {onSelect && (
            <Button variant="ghost" size="sm" className={styles.menuAction} onClick={pick(onSelect)}>
              Edit
            </Button>
          )}
          {onDelete && (
            <Button variant="danger" size="sm" icon="trash" className={styles.menuAction} onClick={pick(onDelete)}>
              Delete
            </Button>
          )}
        </Popover>
      </span>
    </div>
  );
}
