import { CopyValue } from '@/components/CopyValue';
import { StepList } from '@/components/StepList';
import styles from './SetupGuidance.module.css';

export interface SetupGuidanceProps {
  /** The plugin's steps, from its manifest. Plain text. */
  steps: string[];
  /** The exact redirect URL to register at the provider. */
  callbackUrl: string;
  docsUrl: string;
  docsLabel: string;
}

/** "Before you start": numbered steps, the callback URL to copy and a docs link. All text comes from the plugin. */
export function SetupGuidance({ steps, callbackUrl, docsUrl, docsLabel }: SetupGuidanceProps) {
  return (
    <section className={styles.guidance} aria-labelledby="setup-guidance-heading">
      <h3 id="setup-guidance-heading" className={styles.heading}>
        Before you start
      </h3>
      <StepList items={steps} />
      <CopyValue label="Callback URL" value={callbackUrl} />
      <a className={styles.link} href={docsUrl} target="_blank" rel="noopener noreferrer">
        {docsLabel}
      </a>
    </section>
  );
}
