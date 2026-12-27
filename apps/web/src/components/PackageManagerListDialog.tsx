import { Button, Dialog } from '@/ds';
import styles from './PackageManagerListDialog.module.css';

export interface PackageManagerGroup {
  name: string;
  sites: string[];
}

export interface PackageManagerListDialogProps {
  groups: PackageManagerGroup[];
  onClose(): void;
}

/** Every site "Allow package managers" adds. Always open: mount it while it is wanted. */
export function PackageManagerListDialog({ groups, onClose }: PackageManagerListDialogProps) {
  return (
    <Dialog
      open
      width={640}
      title="Package manager list"
      onClose={onClose}
      footer={<Button onClick={onClose}>Close</Button>}
    >
      <div className={styles.scroll} tabIndex={0} role="group" aria-label="Package manager list sites">
        {groups.map((g) => (
          <section key={g.name}>
            <h3 className={styles.name}>{g.name}</h3>
            <p className={styles.sites}>{g.sites.join(', ')}</p>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
