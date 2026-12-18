import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Banner, Button, Icon } from '@/ds';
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
} from '../components';
import type { Rule } from '../mocks/types';
import styles from '@/screens/Screens.module.css';
import { SetupWarningBanner, type DeskFrameData } from './DeskFrame';

export interface DeskRulesProps {
  /** The project, its connection and the setup warning. */
  frame: DeskFrameData;
  rules: Rule[];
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
  title: 'Edit rule' | 'New rule';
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
  where,
}: RulePaneProps) {
  return (
    <SidePane
      title={title}
      onClose={onClose}
      footer={
        <div className={styles.paneFootStack}>
          <div className={styles.paneActions}>
            {onDelete && (
              <Button variant="danger" icon="trash" onClick={onDelete}>
                Delete rule
              </Button>
            )}
            <span className={styles.grow} />
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" disabled={saving} aria-busy={saving || undefined} onClick={onSave}>
              Save rule
            </Button>
          </div>
          <p className={`faint ${styles.helpLine}`}>
            Saving does not touch the repo. Rules apply to comments posted after you save.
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
      title="Edit rule"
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
  const helpLine = 'A comment whose first line is a command starts a run when it matches a rule. One rule per command.';
  const newRule = (
    <Button
      variant="primary"
      icon="plus"
      onClick={() => {
        remember();
        onCreate?.();
      }}
    >
      New rule
    </Button>
  );
  const column = (
    <div className={`${styles.rulesCol} ${styles.shellSplitCol}`}>
      <PageHeader
        title="Routing rules"
        meta={<span className={styles.helpLine13}>{helpLine}</span>}
        actions={newRule}
      />
      <div className={styles.rulesScroll} role="region" aria-label="Rules list" tabIndex={0}>
        {frame.warning && <SetupWarningBanner warning={frame.warning} />}
        {rules.length === 0 ? (
          <EmptyState
            title="No routing rules yet"
            headingLevel={2}
            body="A rule maps a command in a comment, like /code-build, to a skill. Add one to let comments start runs."
          />
        ) : (
          <div className={styles.ruleList}>
            {rules.map((r) => (
              <RuleRow
                key={r.id}
                rule={r}
                stats={r.stats}
                warning={r.warning}
                selected={r.id === editingId}
                onToggle={(next) => onToggle?.(r.id, next)}
                onSelect={() => {
                  remember();
                  onEdit?.(r.id);
                }}
                onDelete={onDelete && (() => onDelete(r.id))}
              />
            ))}
          </div>
        )}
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
    </main>
  );
}
