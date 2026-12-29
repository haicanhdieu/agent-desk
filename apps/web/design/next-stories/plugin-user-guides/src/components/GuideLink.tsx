import { Button } from '@/ds';
import styles from './GuideLink.module.css';

export interface GuideLinkProps {
  /** The plugin's display name. */
  name: string;
  onOpen(): void;
}

/** One line on a setup form and the button that opens the plugin's guide. Render it only when there is a guide. */
export function GuideLink({ name, onOpen }: GuideLinkProps) {
  return (
    <div className={styles.row}>
      <p className={styles.text}>Not sure what to set up at {name}?</p>
      <Button size="sm" onClick={onOpen}>
        Read the setup guide
      </Button>
    </div>
  );
}
