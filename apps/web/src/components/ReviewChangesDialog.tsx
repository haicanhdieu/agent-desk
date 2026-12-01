import { Banner, Button, Dialog, Icon } from '@/ds';
import { formatCores, formatGb } from '@/features/resources/format';
import type { AllocationValue } from './AllocationForm';
import styles from './ReviewChangesDialog.module.css';

export interface ReviewChange {
  id: string;
  name: string;
  before: AllocationValue;
  after: AllocationValue;
}

export interface ReviewChangesDialogProps {
  /** Changed rows only. */
  changes: ReviewChange[];
  /** The budget across every row, not only the changed ones. `error` blocks Save all. */
  budget: { used: string; total: string; error?: string };
  onConfirm: () => void;
  onCancel: () => void;
}

function lines(change: ReviewChange): string[] {
  const out: string[] = [];
  const add = (label: string, a: number, b: number, show: (n: number) => string, unit: string) => {
    if (a !== b) out.push(`${label}: ${show(a)} → ${show(b)} ${unit}`);
  };
  const { before: x, after: y } = change;
  add('Guaranteed CPU', x.cpu.guaranteed, y.cpu.guaranteed, formatCores, 'cores');
  add('Maximum CPU', x.cpu.maximum, y.cpu.maximum, formatCores, 'cores');
  add('Guaranteed Memory', x.memory.guaranteed, y.memory.guaranteed, formatGb, 'GB');
  add('Maximum Memory', x.memory.maximum, y.memory.maximum, formatGb, 'GB');
  return out;
}

/** Mount it only while reviewing; closing it returns focus to the "Review changes" button. */
export function ReviewChangesDialog({ changes, budget, onConfirm, onCancel }: ReviewChangesDialogProps) {
  return (
    <Dialog
      open
      title="Review changes"
      onClose={onCancel}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" disabled={Boolean(budget.error)} onClick={onConfirm}>
            Save all
          </Button>
        </>
      }
    >
      <div className={styles.body}>
        {budget.error && (
          <Banner tone="err" icon={<Icon name="warning" size={16} />} live="assertive">
            {budget.error}
          </Banner>
        )}
        <ul className={styles.list}>
          {changes.map((change) => (
            <li key={change.id}>
              <span className={styles.name}>{change.name}</span>
              <ul className={styles.lines}>
                {lines(change).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
        <p className={styles.budget}>{`Budget: ${budget.used} of ${budget.total} guaranteed`}</p>
      </div>
    </Dialog>
  );
}
