import { Note } from './RunFacts';
import { Section } from './Section';
import styles from './SidePanel.module.css';

export interface RunPromptSectionProps {
  /** The prompt the run started with, known secrets redacted; `null` for runs started before prompts were recorded. */
  finalPrompt: string | null;
  /** Start expanded (the board that shows the prompt). */
  defaultOpen?: boolean;
}

/** Side panel section with the final prompt of a run, collapsed by default. */
export function RunPromptSection({ finalPrompt, defaultOpen = false }: RunPromptSectionProps) {
  // One Section for both cases, so a prompt that arrives later keeps the section's open state.
  return (
    <Section
      title="Prompt"
      collapsible
      defaultOpen={defaultOpen}
      aside={finalPrompt === null && <span className="faint">Not recorded</span>}
    >
      {finalPrompt === null ? (
        <Note tone="faint" size={13}>
          No prompt was recorded for this run.
        </Note>
      ) : (
        <pre className={styles.prompt} tabIndex={0} role="region" aria-label="Final prompt">
          {finalPrompt}
        </pre>
      )}
    </Section>
  );
}
