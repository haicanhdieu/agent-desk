import { PROMPT_PLACEHOLDERS, type PromptPlaceholderToken } from '@agentdesk/contracts';
import { Button } from '../ds';
import type { SpawnerTrigger } from '@/components/RuleSentence';
import styles from './PlaceholderList.module.css';

export interface PlaceholderListProps {
  /** Which prompt is shown; a scheduled run has only a repository. */
  type?: SpawnerTrigger;
  /** Tokens the template text lacks; every other placeholder reads "present". */
  missing: readonly PromptPlaceholderToken[];
  onInsert: (token: PromptPlaceholderToken) => void;
}

/** The placeholders a prompt template must contain, with their status and an Insert action. Controlled, text only. */
export function PlaceholderList({ type = 'command', missing, onInsert }: PlaceholderListProps) {
  const shown = PROMPT_PLACEHOLDERS.filter((p) => type === 'command' || p.token === '{{repository}}');
  return (
    <ul className={styles.list}>
      {shown.map((p) => {
        const isMissing = missing.includes(p.token);
        return (
          <li key={p.token} className={styles.row}>
            <div className={styles.text}>
              <div className={styles.head}>
                <code className={styles.token}>{p.token}</code>
                <span className={isMissing ? styles.missing : styles.present}>{isMissing ? 'missing' : 'present'}</span>
              </div>
              <p className={styles.meaning}>{p.meaning}</p>
              <p className={styles.sample}>Sample: {p.sample}</p>
            </div>
            <Button size="sm" onClick={() => onInsert(p.token)}>
              Insert {p.token}
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
