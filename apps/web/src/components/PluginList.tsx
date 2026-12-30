import { Icon, Skeleton, StatusIcon } from '@/ds';
import styles from './WorkspaceSetup.module.css';

/**
 * `will_install` describes the next run (derived from the repo settings);
 * `installed` / `skipped` / `failed` are what a run or test actually did. Only older runs have `skipped`.
 */
export type PluginState = 'will_install' | 'installed' | 'skipped' | 'failed';

export interface PluginListProps {
  /** Ids as the repo writes them: `<plugin>@<marketplace>`. */
  plugins: { id: string; state: PluginState }[];
  loading?: boolean;
  /** The repo settings could not be read. */
  error?: string;
  /** The repo file a preview read; the empty state names it. */
  settingsPath?: string;
  /** Replaces the empty state, for an agent whose plugins cannot be previewed. */
  emptyNote?: string;
  /** How many plugins the list leaves out. */
  more?: number;
}

const copy: Record<PluginState, { text: string; tone?: 'warn' | 'err' }> = {
  will_install: { text: 'Will install' },
  installed: { text: 'Installed' },
  skipped: { text: 'Skipped', tone: 'warn' },
  failed: { text: 'Install failed, the run continued without it', tone: 'err' },
};

function StateIcon({ state }: { state: PluginState }) {
  if (state === 'skipped') {
    return (
      <span className={styles.skipped} role="img" aria-label="Skipped">
        <Icon name="ignored" size={13} />
      </span>
    );
  }
  return (
    <StatusIcon
      status={state === 'failed' ? 'failed' : 'succeeded'}
      size={12}
      title={state === 'failed' ? 'Failed' : 'OK'}
    />
  );
}

/** The repo's plugins, with what happens to each. */
export function PluginList({ plugins, loading, error, settingsPath, emptyNote, more }: PluginListProps) {
  if (loading) {
    return (
      <div role="status" aria-busy="true">
        <span className="sr-only">Loading plugins</span>
        <Skeleton variant="text" lines={3} />
      </div>
    );
  }
  if (error) return <p className={`${styles.listNote} ${styles.pluginState} ${styles.err}`}>{error}</p>;
  if (plugins.length === 0) {
    if (emptyNote !== undefined) return <p className={styles.listNote}>{emptyNote}</p>;
    return (
      <p className={styles.listNote}>
        The repo enables no plugins
        {settingsPath !== undefined && (
          <>
            {' '}
            in <span className="mono">{settingsPath}</span>
          </>
        )}
        .
      </p>
    );
  }
  const list = (
    <ul className={styles.plugins}>
      {plugins.map(({ id, state }) => {
        const at = id.lastIndexOf('@');
        const { text, tone } = copy[state];
        return (
          <li key={id} className={styles.plugin}>
            <span className={styles.pluginIco}>
              <StateIcon state={state} />
            </span>
            <span className={styles.pluginText}>
              <span className={styles.pluginId} title={id}>
                {at > 0 ? (
                  <>
                    {id.slice(0, at)}
                    <span className={styles.pluginStore}>{id.slice(at)}</span>
                  </>
                ) : (
                  id
                )}
              </span>
              <span className={[styles.pluginState, tone && styles[tone]].filter(Boolean).join(' ')}>{text}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
  if (more === undefined) return list;
  return (
    <>
      {list}
      <p className={styles.listNote}>And {more} more, not listed.</p>
    </>
  );
}
