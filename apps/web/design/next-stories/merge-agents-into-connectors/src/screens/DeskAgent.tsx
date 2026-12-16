import { useState, type ReactNode } from 'react';
import { Button } from '@/ds';
import type { RunnerSize } from '@agentdesk/contracts';
import {
  AgentPane,
  PageHeader,
  agentDestinationTitle,
  type AgentListProps,
  type AgentPaneProps,
  type DeleteAgentDialogProps,
} from '@/components';
import { DEFAULT_POLL_INTERVAL } from '@/mocks/connection';
import type { ConnectionStatus, PollInterval, TriggerMode } from '@/mocks/types';
import styles from '@/screens/Screens.module.css';
import { SetupWarningBanner, type DeskFrameData } from '@/screens/DeskFrame';
import {
  AgentsPanel,
  ConnectionPanel,
  DangerPanel,
  GitHubPanel,
  LimitsPanel,
  useLimitsForm,
  type ConnectionPanelProps,
  type LimitsCapacity,
  type LimitsPanelProps,
  type AgentLimits,
  type LimitField,
} from '@/screens/DeskAgentPanels';

export type { AgentLimits, LimitField };

export type DeskAgentTab = 'agents' | 'github' | 'limits' | 'danger';

export interface DeskAgentProps {
  /** The project, its connection and the setup warning. */
  frame: DeskFrameData;
  /** The open destination; without it the screen shows Agents. */
  tab?: DeskAgentTab;
  /** Agents: the list, its state and its row actions. */
  agents?: AgentListProps;
  /** Agents: the add, edit or view pane, a right column beside the list. */
  pane?: AgentPaneProps;
  /** Agents: the delete confirmation or why the delete is refused. */
  deleteDialog?: DeleteAgentDialogProps;
  /** GitHub connection rows. A Trigger mode row is added after Repository. Not needed with `connectionPanel`. */
  github?: { term: string; value: ReactNode }[];
  /** The repository and board blocks. With it the destination is "Repository and board" and `github` is not drawn. */
  connectionPanel?: Omit<
    ConnectionPanelProps,
    'state' | 'error' | 'onRetry' | 'onCheckNow' | 'checkingNow' | 'checkNowError' | 'lead'
  >;
  /** The GitHub panel could not load, or is loading. */
  githubState?: 'ready' | 'loading' | 'error';
  githubError?: { requestId?: string };
  onRetryGithub?(): void;
  /** Project connection; its mode is the initial trigger mode. Shown in the side nav. */
  connection?: ConnectionStatus;
  pollInterval?: PollInterval;
  /** The trigger mode shown, when the caller owns it (e.g. back to the saved mode after a failed change). */
  trigger?: { mode: TriggerMode; interval: PollInterval };
  onTriggerChange?(trigger: { mode: TriggerMode; interval: PollInterval }): void;
  /** Why the last trigger mode change failed. */
  triggerError?: string;
  /** Check now (polling mode): poll the connection right away. */
  onCheckNow?(): void;
  /** A check is running: Check now is disabled and says so. */
  checkingNow?: boolean;
  /** Why the last check failed or was refused (e.g. polling is paused), with what to do about it. */
  checkNowError?: string;
  /** The project-wide limits as saved. */
  limits: AgentLimits;
  onSaveLimits?(limits: AgentLimits, runnerSize?: RunnerSize): void;
  /** Limits tab: the capacity the organization gave this project and the runner size of one run. */
  capacity?: LimitsCapacity;
  /** Per-field messages from a refused limits save; the typed values stay. */
  limitsErrors?: Partial<Record<LimitField, string>>;
  /** A limits save failure that belongs to no field. */
  limitsError?: string;
  /** A limits save is in flight: Save limits stays disabled. */
  savingLimits?: boolean;
  /** The reader may see the limits but not change them. */
  limitsReadOnly?: boolean;
  /** Called after the delete is confirmed in a dialog. Without it there is no Danger zone panel (project admins). */
  onDeleteProject?(): void;
}

/**
 * The supporting line of a destination: one full-width row under the page title and above the content, the layout
 * Routing rules and Workspace setup already use (#365). The destinations no longer draw their own intro column.
 */
const destinationMeta = (copy: string): ReactNode => <span className={`muted ${styles.helpLine13}`}>{copy}</span>;

const DESTINATION_META: Partial<Record<DeskAgentTab, ReactNode>> = {
  github: destinationMeta('Where commands come from and where agents write.'),
  limits: destinationMeta('Applies to every agent in this project.'),
};
const CONNECTION_PANEL_META = destinationMeta('Where commands come from, and where agents write.');

const NO_LIST: AgentListProps = {
  rows: [],
  state: 'loading',
  onRetry: () => undefined,
  pagination: { page: 1, pageSize: 20, total: 0, onPageChange: () => undefined, onPageSizeChange: () => undefined },
  onAdd: () => undefined,
  onEdit: () => undefined,
  onTest: () => undefined,
  onSetDefault: () => undefined,
  onDelete: () => undefined,
};

/** The Limits destination with its own form state: leaving it drops unsaved edits (BR-58), saved values stay. */
function LimitsTab({ limits, ...panel }: { limits: AgentLimits } & Omit<LimitsPanelProps, 'form'>) {
  const form = useLimitsForm(limits, panel.capacity?.runner.value);
  return <LimitsPanel form={form} {...panel} />;
}

export function DeskAgent({
  frame,
  tab,
  agents = NO_LIST,
  pane,
  deleteDialog,
  github,
  connectionPanel,
  githubState,
  githubError,
  onRetryGithub,
  connection,
  pollInterval = DEFAULT_POLL_INTERVAL,
  trigger,
  onTriggerChange,
  triggerError,
  onCheckNow,
  checkingNow = false,
  checkNowError,
  limits,
  onSaveLimits,
  capacity,
  limitsErrors,
  limitsError,
  savingLimits = false,
  limitsReadOnly = false,
  onDeleteProject,
}: DeskAgentProps) {
  // The destinations live in the project sidebar now: this screen only draws the one the address selected. Danger
  // without the right (a project admin) falls back to Agents, as it did when it was a tab.
  const active: DeskAgentTab = tab === 'danger' && onDeleteProject === undefined ? 'agents' : (tab ?? 'agents');

  const [ownMode, setMode] = useState<TriggerMode>(connection?.mode ?? 'webhook');
  const [ownInterval, setPollEvery] = useState(pollInterval);
  const mode = trigger?.mode ?? ownMode;
  const interval = trigger?.interval ?? ownInterval;
  const pick = (next: { mode: TriggerMode; interval: PollInterval }) => {
    setMode(next.mode);
    setPollEvery(next.interval);
    onTriggerChange?.(next);
  };

  const withConnectionPanel = active === 'github' && connectionPanel !== undefined;
  const paneOpen = active === 'agents' && pane !== undefined;
  const lead = frame.warning ? <SetupWarningBanner warning={frame.warning} /> : undefined;
  // Add agent sits in the page header's title row; none when the list is empty (the empty state has its own button) or the viewer is read-only.
  const addAgent =
    active === 'agents' && !agents.readOnly && agents.state !== 'empty' ? (
      <Button variant="primary" icon="plus" onClick={agents.onAdd} disabled={agents.addDisabled}>
        Add agent
      </Button>
    ) : undefined;
  // The shell draws the bar and the menu: one main holding the column (header and panel) and the side pane.
  return (
    <main id="main" className={styles.shellSplitMain} data-pane-open={paneOpen || undefined}>
      <div className={`${styles.agentSettingsMain} ${styles.shellSplitCol}`}>
        <PageHeader
          title={withConnectionPanel ? 'Repository and board' : agentDestinationTitle(active)}
          meta={withConnectionPanel ? CONNECTION_PANEL_META : DESTINATION_META[active]}
          actions={addAgent}
        />
        <div className={styles.agentPanel}>
          {active === 'agents' && <AgentsPanel list={agents} deleteDialog={deleteDialog} lead={lead} />}
          {active === 'github' && connectionPanel !== undefined && (
            <ConnectionPanel
              {...connectionPanel}
              state={githubState}
              error={githubError}
              onRetry={onRetryGithub}
              onCheckNow={onCheckNow}
              checkingNow={checkingNow}
              checkNowError={checkNowError}
              lead={lead}
            />
          )}
          {active === 'github' && connectionPanel === undefined && (
            <GitHubPanel
              state={githubState}
              error={githubError}
              onRetry={onRetryGithub}
              items={github ?? []}
              mode={mode}
              interval={interval}
              onTriggerChange={pick}
              triggerError={triggerError}
              onCheckNow={onCheckNow}
              checkingNow={checkingNow}
              checkNowError={checkNowError}
              lead={lead}
            />
          )}
          {active === 'limits' && (
            <LimitsTab
              limits={limits}
              onSave={onSaveLimits}
              capacity={capacity}
              errors={limitsErrors}
              error={limitsError}
              saving={savingLimits}
              readOnly={limitsReadOnly}
              lead={lead}
            />
          )}
          {active === 'danger' && onDeleteProject !== undefined && (
            <DangerPanel onDeleteProject={onDeleteProject} lead={lead} />
          )}
        </div>
      </div>
      {paneOpen && <AgentPane key={`${pane.mode}-${pane.agent?.id ?? 'new'}`} {...pane} />}
    </main>
  );
}
