import { Button, Icon, IconButton, InlineStatus, LabelChip, Popover, Toggle } from '@/ds';
import { RuleSentence, type RuleDraft } from './RuleSentence';
import styles from '@/components/Composites.module.css';
import { useRowMenu } from '@/components/useRowMenu';

export interface RuleRowProps {
  rule: RuleDraft & { id: string };
  stats: string;
  warning?: string;
  selected?: boolean;
  onToggle(next: boolean): void;
  /** Opens the rule; also the menu's Edit. */
  onSelect?(): void;
  /** The menu's Delete. */
  onDelete?(): void;
}

export function RuleRow({ rule, stats, warning, selected, onToggle, onSelect, onDelete }: RuleRowProps) {
  const { menuAt, open, moreRef, toggleMenu, closeMenu } = useRowMenu();
  const pick = (action: (() => void) | undefined) => () => {
    closeMenu();
    action?.();
  };

  const sentence = (
    <span className={rule.enabled ? undefined : styles.faintText}>
      <RuleSentence rule={rule} variant="plain" />
    </span>
  );
  return (
    <div
      className={[styles.ruleRow, selected && styles.selected].filter(Boolean).join(' ')}
      aria-current={selected ? 'true' : undefined}
    >
      <Toggle aria-label={`Enable rule /${rule.command}`} checked={rule.enabled} onChange={onToggle} />
      <div className={styles.ruleBody}>
        {onSelect ? (
          <button
            type="button"
            className={styles.ruleSelect}
            aria-label={`Edit rule /${rule.command}`}
            onClick={onSelect}
          >
            {sentence}
          </button>
        ) : (
          sentence
        )}
        {/* The runner the rule names, also while it is the current default; Project default shows none (BR-33). The
            plain sentence leaves the runner out, so the chip is not repeated. */}
        {rule.runnerId != null && (
          <span>
            <span className="sr-only">Runner </span>
            <LabelChip name={rule.runnerLabel ?? rule.runnerId} />
          </span>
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
          aria-label={`More actions for /${rule.command}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={!onSelect && !onDelete}
          onClick={toggleMenu}
        />
        <Popover
          open={open}
          label={`Actions for /${rule.command}`}
          onClose={closeMenu}
          style={{ position: 'fixed', top: menuAt?.top, right: menuAt?.right, padding: 6, gap: 2 }}
        >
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
