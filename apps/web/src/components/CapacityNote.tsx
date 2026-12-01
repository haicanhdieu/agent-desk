import styles from './CapacityNote.module.css';

export interface CapacityNoteProps {
  /** `applies`: a lowered limit applies to new runs only. `reserved`: figures show reserved size. */
  kind: 'applies' | 'reserved';
}

const TEXT = {
  applies: 'Applies to new runs. Running runs keep their reservation.',
  reserved: 'Based on reserved size, not live usage.',
} as const;

export function CapacityNote({ kind }: CapacityNoteProps) {
  return <p className={styles.note}>{TEXT[kind]}</p>;
}
