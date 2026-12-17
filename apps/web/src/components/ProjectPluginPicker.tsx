import { useEffect, useRef } from 'react';
import type { AgentPluginDto, ProviderDto } from '@agentdesk/contracts';
import { Banner, Button, Icon, LabelChip, RadioCard, Skeleton } from '@/ds';
import { CapabilityChips } from '@/components/CapabilityChips';
import { ProviderMark } from '@/components/ProviderMark';
import styles from './ProjectPluginPicker.module.css';

/** What the person picked: an agent plugin opens the agent form, a connector plugin the connect form. */
export type PluginChoice = { kind: 'agent' | 'connector'; id: string };

export interface ProjectPluginPickerProps {
  state: 'loading' | 'ready' | 'error';
  /** The agent plugins enabled for the org. Never a login plugin. */
  agents: AgentPluginDto[];
  /** The repository and board plugins enabled for the org. Never a login plugin. */
  connectors: ProviderDto[];
  /** `agent:update`: agent plugins are listed only with it. */
  canAddAgent: boolean;
  /** `connection:create`: repository and board plugins are listed only with it. */
  canAddConnector: boolean;
  /** The plugin shown as selected; none while the person has not picked. */
  value?: PluginChoice | undefined;
  onChange: (choice: PluginChoice) => void;
  onRetry: () => void;
  /** Focus the first choice when it mounts (the pane does, on open). */
  autoFocus?: boolean;
}

/**
 * The choices of the Add connector pane: one radio card per enabled plugin the viewer may add, each with its logo,
 * name and what it is (Agent, Repository, Board). Text only; names and chips come from the plugin's DTO.
 */
export function ProjectPluginPicker({
  state,
  agents,
  connectors,
  canAddAgent,
  canAddConnector,
  value,
  onChange,
  onRetry,
  autoFocus,
}: ProjectPluginPickerProps) {
  const group = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (autoFocus && state === 'ready') group.current?.querySelector<HTMLInputElement>('input')?.focus();
  }, [autoFocus, state]);
  if (state === 'loading') {
    return (
      <div role="status" aria-label="Loading plugins" aria-busy="true" className={styles.loading}>
        <Skeleton variant="block" height={56} />
        <Skeleton variant="block" height={56} />
        <Skeleton variant="block" height={56} />
      </div>
    );
  }
  if (state === 'error') {
    return (
      <Banner
        tone="err"
        icon={<Icon name="warning" size={16} />}
        live="assertive"
        actions={
          <Button size="sm" onClick={onRetry}>
            Retry
          </Button>
        }
      >
        The plugins could not be loaded.
      </Banner>
    );
  }
  const shownAgents = canAddAgent ? agents : [];
  // A plugin that offers neither a repository nor a board is a login plugin: it is never a connector to add (BR-10).
  const shownConnectors = canAddConnector ? connectors.filter((p) => p.capabilities.code || p.capabilities.board) : [];
  if (shownAgents.length === 0 && shownConnectors.length === 0) {
    return <p className={styles.empty}>No plugins are available to connect.</p>;
  }
  return (
    <fieldset ref={group} className={styles.group}>
      <legend className={styles.legend}>Connector</legend>
      <p className={styles.help}>Pick what to connect to this project.</p>
      <div className={styles.choices}>
        {shownAgents.map((p) => (
          <RadioCard
            key={`agent:${p.id}`}
            type="radio"
            name="connector"
            checked={value?.kind === 'agent' && value.id === p.id}
            onChange={() => onChange({ kind: 'agent', id: p.id })}
            title={
              <span className={styles.title}>
                <ProviderMark kind={p.logo} label={p.displayName} size="md" />
                <span className={styles.name}>{p.displayName}</span>
              </span>
            }
            centered
            aside={<LabelChip name="Agent" />}
          />
        ))}
        {shownConnectors.map((p) => (
          <RadioCard
            key={`connector:${p.id}`}
            type="radio"
            name="connector"
            checked={value?.kind === 'connector' && value.id === p.id}
            onChange={() => onChange({ kind: 'connector', id: p.id })}
            title={
              <span className={styles.title}>
                <ProviderMark provider={p} size="md" />
                <span className={styles.name}>{p.displayName}</span>
              </span>
            }
            centered
            aside={<CapabilityChips capabilities={p.capabilities} providerName={p.displayName} />}
          />
        ))}
      </div>
    </fieldset>
  );
}
