import { Icon } from '@/ds';
import { PluginList, type PluginListProps } from './PluginList';
import styles from './WorkspaceSetup.module.css';

/** The plugins of one agent kind of the project, and how its last test on this runner went. */
export interface AgentPluginBlock {
  kind: string;
  /** The kind's name; the default agent's says so. */
  label: string;
  /** The repo files the list was read from. */
  paths: string[];
  plugins: PluginListProps['plugins'];
  /** How many plugins the list leaves out. */
  more?: number;
  /** The repo has none of the agent's config files. `warn`: another agent of the project does have plugins. */
  noConfig?: { warn: boolean; addPath?: string };
  /** The config, or part of it, could not be read; `plugins` holds only what could. */
  error?: string;
  /** `plugins` are what the last test did, for an agent whose config cannot be previewed. */
  fromTest?: boolean;
  /** Replaces the empty state. */
  emptyNote?: string;
  loading?: boolean;
  /** "Tested today 14:22: passed"; absent while unknown. */
  tested?: { text: string; tone?: 'warn' | 'err' };
}

const toneClass = (tone: 'warn' | 'err' | undefined) =>
  [styles.pluginState, tone && styles[tone]].filter(Boolean).join(' ');

function BlockBody({ block }: { block: AgentPluginBlock }) {
  const { plugins, noConfig, error, emptyNote, loading, more } = block;
  if (noConfig) {
    if (!noConfig.warn) return <p className={styles.listNote}>No plugins</p>;
    return (
      <>
        <p className={`${styles.listNote} ${toneClass('warn')} ${styles.agentWarn}`}>
          <Icon name="warning" size={13} />
          No plugin config. Runs install none.
        </p>
        {noConfig.addPath !== undefined && (
          <p className={styles.listNote}>
            Add <span className="mono">{noConfig.addPath}</span>
          </p>
        )}
      </>
    );
  }
  return (
    <>
      {error !== undefined && <p className={`${styles.listNote} ${toneClass('err')}`}>{error}</p>}
      {/* With a read error, an empty list says nothing about the repo. */}
      {(error === undefined || plugins.length > 0) && (
        <PluginList
          plugins={plugins}
          {...(loading === true && { loading })}
          {...(emptyNote !== undefined && { emptyNote })}
          {...(more !== undefined && { more })}
        />
      )}
    </>
  );
}

/** One plugin block per agent kind of the project. */
export function AgentPluginBlocks({ blocks }: { blocks: AgentPluginBlock[] }) {
  return (
    <div className={styles.agentBlocks}>
      {blocks.map((block) => (
        <div key={block.kind} role="group" aria-label={block.label} className={styles.agentBlock}>
          <span className={styles.agentName}>{block.label}</span>
          {block.paths.map((path) => (
            <span key={path} className={styles.agentPath}>
              {path}
            </span>
          ))}
          {block.fromTest && <span className={styles.listNote}>From the last test</span>}
          <BlockBody block={block} />
          {block.tested && <p className={`${styles.listNote} ${toneClass(block.tested.tone)}`}>{block.tested.text}</p>}
        </div>
      ))}
    </div>
  );
}
