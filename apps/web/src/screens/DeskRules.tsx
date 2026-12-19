import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Banner, Button, Icon, TabPanel, Tabs } from '@/ds';
import {
  EmptyState,
  PageHeader,
  type ModelList,
  GuardsCard,
  Pagination,
  type PaginationProps,
  RuleForm,
  RuleRow,
  SidePane,
  type PromptPreview,
  type RuleDraft,
  type RuleFormProps,
  DeleteRuleDialog,
  RuleEnabledSwitch,
  type DeleteRuleDialogProps,
} from '@/components';
import type { Rule } from '@/mocks/types';
import styles from './Screens.module.css';
import own from './DeskRules.module.css';
import { SetupWarningBanner, type DeskFrameData } from './DeskFrame';

/** The Spawners page's tabs; the list query filters by trigger kind, the tab is kept in the URL. */
export type SpawnerTab = 'all' | 'command' | 'schedule';

const TABS: { value: SpawnerTab; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'command', label: 'By command' },
  { value: 'schedule', label: 'Scheduled' },
];

const EMPTY: Record<SpawnerTab, { title: string; body: string }> = {
  all: {
    title: 'No spawners yet',
    body: 'A spawner starts runs when a command like /code-build is posted on a ticket, or on a schedule. Add one to start runs.',
  },
  command: {
    title: 'No command spawners',
    body: 'A command spawner starts a run when a comment on a ticket starts with its command.',
  },
  schedule: {
    title: 'No scheduled spawners',
    body: 'A scheduled spawner starts a run on the default branch at the times you pick, with no ticket.',
  },
};

export interface DeskRulesProps {
  /** The project, its connection and the setup warning. */
  frame: DeskFrameData;
  rules: Rule[];
  /** The tab whose spawners `rules` holds; defaults to All. */
  tab?: SpawnerTab;
  onTab?(tab: SpawnerTab): void;
  /** The delete confirm, open while it is wanted (footer Delete spawner or the row's Delete). */
  confirmDelete?: DeleteRuleDialogProps;
  /** Run now on a scheduled row; absent hides it (no rule:update on the project). */
  onRunNow?(id: string): void;
  /** The spawner whose Run now is on its way. */
  runNowPendingId?: string;
  /** The paging control pinned under the scrolling list; not drawn without rules. */
  pagination?: PaginationProps;
  /** Skill names offered in the rule form. */
  skills: string[];
  /** The selected rule (row marked current). Without `form`, its pane opens with a local draft. */
  editingId?: string;
  maxRunsPerTicket: number;
  /** In-app links of the guards card ("Change" the limit, "Runs, Ignored"). */
  guardLinks?: { change?: string; ignored?: string };
  /** The open rule form (a `RulePane` driven by the app); replaces the local edit pane. */
  form?: ReactNode;
  /** System lines for custom prompt rules; with it the local edit pane offers Skill / Custom prompt. */
  promptPreview?: PromptPreview;
  /** The Model field of the local edit pane (see `RulePaneProps.modelField`). */
  modelField?: RulePaneProps['modelField'];
  onToggle?(id: string, enabled: boolean): void;
  onCreate?(): void;
  onEdit?(id: string): void;
  onClose?(): void;
  onSave?(id: string, draft: RuleDraft): void;
  onDelete?(id: string): void;
}

export interface RulePaneProps {
  title: 'Edit spawner' | 'New spawner';
  value: RuleDraft;
  skills: string[];
  /** The repo folders the skills come from, in order (see `RuleFormProps.skillFolders`). */
  skillFolders?: RuleFormProps['skillFolders'];
  /** With it, the form shows the Model field and its help line names the default model. */
  modelField?: { list: ModelList; defaultModel: string; settingsHref: string };
  onChange(draft: RuleDraft): void;
  onClose(): void;
  onSave(): void;
  /** Shows "Delete rule" (an existing rule only). */
  onDelete?(): void;
  errors?: RuleFormProps['errors'];
  /** A failed save that names no field. */
  formError?: string;
  saving?: boolean;
  /** With it, the form offers Skill / Custom prompt (see `RuleFormProps.promptPreview`). */
  promptPreview?: PromptPreview;
  /** The agents the "With agent" select offers. Without it the select is locked on the rule's own agent. */
  agents?: RuleFormProps['agents'];
  defaultAgentName?: string;
  /** The effort levels of the project default agent's kind (see `RuleFormProps.defaultEffortLevels`). */
  defaultEffortLevels?: RuleFormProps['defaultEffortLevels'];
  /** `loading`: the agent list is still coming. */
  agentsState?: RuleFormProps['agentsState'];
  /** The Time zone list, the browser's zone and the draft's Next runs (see `RuleFormProps`). */
  timeZones?: RuleFormProps['timeZones'];
  defaultTimeZone?: RuleFormProps['defaultTimeZone'];
  nextRuns?: RuleFormProps['nextRuns'];
  /** The Where section: the runner each run starts on (see `RuleFormProps.where`). */
  where?: RuleFormProps['where'];
}

/** The rule side pane: the rule form with Delete, Cancel and Save. Controlled: the caller owns the draft. */
export function RulePane({
  title,
  value,
  skills,
  skillFolders,
  modelField,
  onChange,
  onClose,
  onSave,
  onDelete,
  errors,
  formError,
  saving,
  promptPreview,
  agents,
  defaultAgentName,
  defaultEffortLevels,
  agentsState,
  timeZones,
  defaultTimeZone,
  nextRuns,
  where,
}: RulePaneProps) {
  return (
    <SidePane
      title={title}
      onClose={onClose}
      actions={<RuleEnabledSwitch checked={value.enabled} onChange={(enabled) => onChange({ ...value, enabled })} />}
      footer={
        <div className={styles.paneFootStack}>
          <div className={styles.paneActions}>
            {onDelete && (
              <Button variant="danger" icon="trash" onClick={onDelete}>
                Delete spawner
              </Button>
            )}
            <span className={styles.grow} />
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" disabled={saving} aria-busy={saving || undefined} onClick={onSave}>
              {title === 'New spawner' ? 'Save spawner' : 'Save changes'}
            </Button>
          </div>
          <p className={`faint ${styles.helpLine}`}>
            Saving does not touch the repo. Spawners apply to comments posted after you save, or from the next scheduled
            time.
          </p>
        </div>
      }
    >
      {formError && <Banner tone="err" icon={<Icon name="warning" size={16} />} title={formError} live="assertive" />}
      <RuleForm
        value={value}
        skills={skills}
        {...(skillFolders && { skillFolders })}
        agents={
          agents ??
          (value.agentId
            ? [
                {
                  id: value.agentId,
                  label: value.agentLabel ?? value.agentId,
                  provider: '',
                  needsCredential: true,
                },
              ]
            : [])
        }
        defaultAgentName={defaultAgentName}
        defaultEffortLevels={defaultEffortLevels}
        agentsState={agentsState}
        agentLocked={!agents && agentsState !== 'loading'}
        modelField={
          modelField && {
            list: modelField.list,
            help: (
              <>
                Default model is <span className={`mono ${styles.modelId}`}>{modelField.defaultModel}</span>, set on{' '}
                <a href={modelField.settingsHref}>Agent &amp; settings</a>.
              </>
            ),
          }
        }
        onChange={onChange}
        errors={errors}
        promptPreview={promptPreview}
        timeZones={timeZones}
        defaultTimeZone={defaultTimeZone}
        nextRuns={nextRuns}
        {...(where && { where })}
      />
    </SidePane>
  );
}

/** Owns the draft while a rule is open (no `form` slot); keyed by rule id so switching rules starts from the saved values. */
function LocalRulePane({
  rule,
  skills,
  promptPreview,
  modelField,
  onClose,
  onSave,
  onDelete,
}: {
  rule: Rule;
  skills: string[];
  promptPreview?: PromptPreview;
  modelField?: RulePaneProps['modelField'];
  onClose(): void;
  onSave?(draft: RuleDraft): void;
  onDelete?(): void;
}) {
  const [draft, setDraft] = useState<RuleDraft>({
    name: rule.name,
    trigger: rule.trigger,
    schedule: rule.schedule,
    effort: rule.effort,
    command: rule.command,
    target: rule.target,
    labels: rule.labels,
    skill: rule.skill,
    agentId: rule.agentId,
    agentLabel: rule.agentLabel,
    enabled: rule.enabled,
    kind: rule.kind,
    prompt: rule.prompt,
    model: rule.model,
  });
  return (
    <RulePane
      title="Edit spawner"
      value={draft}
      skills={skills}
      promptPreview={promptPreview}
      modelField={modelField}
      onChange={setDraft}
      onClose={onClose}
      onSave={() => onSave?.(draft)}
      onDelete={() => onDelete?.()}
    />
  );
}

export function DeskRules({
  frame,
  rules,
  tab = 'all',
  onTab,
  confirmDelete,
  onRunNow,
  runNowPendingId,
  pagination,
  skills,
  editingId,
  maxRunsPerTicket,
  guardLinks,
  form,
  promptPreview,
  modelField,
  onToggle,
  onCreate,
  onEdit,
  onClose,
  onSave,
  onDelete,
}: DeskRulesProps) {
  const editing = rules.find((r) => r.id === editingId);
  const paneOpen = form !== undefined || editing !== undefined;
  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  // Closing the pane returns focus to the control that opened it (below 1024px the list was hidden meanwhile).
  useEffect(() => {
    if (wasOpen.current && !paneOpen && opener.current?.isConnected) opener.current.focus();
    if (!paneOpen) opener.current = null;
    wasOpen.current = paneOpen;
  }, [paneOpen]);
  const remember = () => {
    if (document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
  };
  const helpLine = 'A spawner starts runs: when a command is posted on a ticket, or on a schedule.';
  const newRule = (
    <Button
      variant="primary"
      icon="plus"
      onClick={() => {
        remember();
        onCreate?.();
      }}
    >
      New spawner
    </Button>
  );
  const column = (
    <div className={`${styles.rulesCol} ${styles.shellSplitCol}`}>
      <PageHeader title="Spawners" meta={<span className={styles.helpLine13}>{helpLine}</span>} actions={newRule} />
      <div className={own.tabs}>
        <Tabs tabs={TABS} value={tab} onChange={(next) => onTab?.(next)} label="Spawner kind" idPrefix="spawners" />
      </div>
      <div className={styles.rulesScroll} role="region" aria-label="Spawners list" tabIndex={0}>
        {frame.warning && <SetupWarningBanner warning={frame.warning} />}
        <TabPanel value={tab} active={tab} idPrefix="spawners">
          {rules.length === 0 ? (
            <EmptyState title={EMPTY[tab].title} headingLevel={2} body={EMPTY[tab].body} />
          ) : (
            <div className={styles.ruleList}>
              {rules.map((r) => (
                <RuleRow
                  key={r.id}
                  rule={r}
                  stats={r.stats}
                  warning={r.warning}
                  paused={r.paused}
                  selected={r.id === editingId}
                  onToggle={(next) => onToggle?.(r.id, next)}
                  onSelect={() => {
                    remember();
                    onEdit?.(r.id);
                  }}
                  onDelete={onDelete && (() => onDelete(r.id))}
                  onRunNow={onRunNow && (() => onRunNow(r.id))}
                  runNowPending={r.id === runNowPendingId}
                />
              ))}
            </div>
          )}
        </TabPanel>
        {rules.length > 0 && pagination && (
          <div className={styles.rulesFoot}>
            <Pagination {...pagination} />
          </div>
        )}
        <GuardsCard
          maxRunsPerTicket={maxRunsPerTicket}
          changeHref={guardLinks?.change ?? '/desk/agent'}
          ignoredHref={guardLinks?.ignored ?? '/runs'}
        />
      </div>
    </div>
  );
  const pane =
    form ??
    (editing && (
      <LocalRulePane
        key={editing.id}
        rule={editing}
        skills={skills}
        promptPreview={promptPreview}
        modelField={modelField}
        onClose={() => onClose?.()}
        onSave={(d) => onSave?.(editing.id, d)}
        onDelete={() => onDelete?.(editing.id)}
      />
    ));
  return (
    <main id="main" className={styles.shellSplitMain} data-pane-open={paneOpen || undefined}>
      {column}
      {pane}
      {confirmDelete && <DeleteRuleDialog {...confirmDelete} />}
    </main>
  );
}
