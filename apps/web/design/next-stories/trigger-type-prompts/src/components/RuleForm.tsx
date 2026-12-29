import { useId, type ReactNode } from 'react';
import { RULE_PROMPT_MAX } from '@agentdesk/contracts';
import {
  Field,
  Icon,
  InlineStatus,
  LabelInput,
  PrefixInput,
  Select,
  SegmentedControl,
  TextArea,
  TextInput,
  Toggle,
} from '../ds';
import { EffortPicker } from '@/components/EffortPicker';
import { ModelPicker, type ModelList } from '@/components/ModelPicker';
import { PromptSystemPart, type PromptPreview } from './PromptSystemPart';
import { NextRuns, type NextRunsState } from '@/components/NextRuns';
import { ScheduleFields, type ScheduleFieldsProps } from '@/components/ScheduleFields';
import {
  RuleSentence,
  ruleAgentWarning,
  type RuleAgentOption,
  type RuleDraft,
  type RuleKind,
  type RuleTarget,
  type ScheduleDraft,
  type SpawnerTrigger,
} from '@/components/RuleSentence';
import own from './RuleForm.module.css';
import { RunnerWhereSection, type RunnerWhereProps } from '@/components/RunnerWhere';
import styles from '@/components/Composites.module.css';

export interface RuleFormProps {
  value: RuleDraft;
  skills: string[];
  /** The repo folders the skills come from, in order; the Skill help names them. Absent while they are not known: no folder is named. */
  skillFolders?: string[];
  agents: RuleAgentOption[];
  /** The project default agent's name, for the first option "Project default (<name>)". */
  defaultAgentName?: string;
  /** `loading`: the agent list is still coming; the select is disabled. */
  agentsState?: 'ready' | 'loading';
  onChange(v: RuleDraft): void;
  /** The reader cannot see the agent list (no `agent:read`): the rule keeps its agent. */
  agentLocked?: boolean;
  /** With it, the form shows a "Model" field (Default model first) after "With agent". */
  modelField?: { list: ModelList; help: ReactNode };
  /** The effort levels of the project default agent's kind, used while the rule names no agent. Absent means unknown: the Effort field is disabled without a note. */
  defaultEffortLevels?: readonly string[];
  /** Setup page spacing: 24px between the sentence card and the fields (the desk pane keeps 16px). */
  spacious?: boolean;
  /** Field-level messages (e.g. from a problem+json response); the field is marked invalid and described by it. */
  errors?: Partial<
    Record<'name' | 'command' | 'labels' | 'target' | 'skill' | 'prompt' | 'model' | 'effort' | 'runnerId', string> &
      Record<'repeats' | 'minute' | 'time' | 'cron' | 'timeZone', string>
  >;
  /**
   * With it, the form ends with the Where section (the runner each run starts on), after its other sections. The pick
   * is `value.runnerId`. Absent in the setup wizard: no Where, and the rule uses Project default (BR-34).
   */
  where?: Pick<RunnerWhereProps, 'runners' | 'state' | 'locked'>;
  /** The system lines Agent Desk adds to a custom prompt. With it, the form offers Skill / Custom prompt; without it, skill only. */
  promptPreview?: PromptPreview;
  /** The setup step: the spawner is By command, with no When choice. */
  commandOnly?: boolean;
  /** The Time zone select's zones (see `ScheduleFieldsProps.timeZones`). */
  timeZones?: ScheduleFieldsProps['timeZones'];
  /** The zone a new schedule starts on: the browser's. */
  defaultTimeZone?: string;
  /** Next runs of the draft schedule, worked out in the browser as the fields change. */
  nextRuns?: NextRunsState;
  /** The level of the When, What and Who headings: 3 under the pane's h2, 2 on the setup page (under its h1). */
  headingLevel?: 2 | 3;
}

/** Longest custom prompt the API accepts. */
export const PROMPT_MAX = RULE_PROMPT_MAX;

const KINDS: { value: RuleKind; label: string }[] = [
  { value: 'skill', label: 'Skill' },
  { value: 'prompt', label: 'Custom prompt' },
];

const TARGETS: { value: RuleTarget; label: string }[] = [
  { value: 'issue', label: 'Issue' },
  { value: 'pr', label: 'Pull request' },
  { value: 'any', label: 'Any' },
];

const TRIGGERS: { value: SpawnerTrigger; label: string }[] = [
  { value: 'command', label: 'By command' },
  { value: 'schedule', label: 'On a schedule' },
];

/** The schedule a spawner starts on when When is switched to On a schedule for the first time. */
const firstSchedule = (timeZone: string): ScheduleDraft => ({
  repeats: 'daily',
  minute: 0,
  time: '09:00',
  day: 'mon',
  timeZone,
  cron: '0 9 * * *',
});

/** The pane header's On/Off switch: part of the draft, saved with the form (BR-16). */
export function RuleEnabledSwitch({ checked, onChange }: { checked: boolean; onChange(next: boolean): void }) {
  const labelId = useId();
  return (
    <span className={styles.enabledRow}>
      <span id={labelId} className="sr-only">
        Enabled
      </span>
      <Toggle aria-labelledby={labelId} checked={checked} onChange={onChange} />
      <span className={styles.enabledText} aria-hidden="true">
        {checked ? 'On' : 'Off'}
      </span>
    </span>
  );
}

const projectDefaultLabel = (name?: string) => (name ? `Project default (${name})` : 'Project default');

/** Keep a saved value selectable even when it is no longer in the option list (e.g. a deleted skill). */
const withCurrent = (opts: string[], cur: string) => (opts.includes(cur) ? opts : [cur, ...opts]);

export function RuleForm({
  value,
  skills,
  skillFolders,
  agents,
  defaultAgentName,
  agentsState = 'ready',
  onChange,
  agentLocked,
  modelField,
  defaultEffortLevels,
  spacious,
  errors,
  promptPreview,
  commandOnly,
  timeZones = [],
  defaultTimeZone = 'UTC',
  nextRuns,
  headingLevel = 3,
  where,
}: RuleFormProps) {
  const Heading = headingLevel === 2 ? 'h2' : 'h3';
  const set = (patch: Partial<RuleDraft>) => onChange({ ...value, ...patch });
  const trigger: SpawnerTrigger = commandOnly ? 'command' : (value.trigger ?? 'command');
  const pickTrigger = (next: SpawnerTrigger) =>
    set({
      trigger: next,
      schedule: next === 'schedule' ? (value.schedule ?? firstSchedule(defaultTimeZone)) : value.schedule,
    });
  const kind: RuleKind = promptPreview ? (value.kind ?? 'skill') : 'skill';
  const current = value.agentId === null ? undefined : agents.find((a) => a.id === value.agentId);
  const gone = value.agentId !== null && !current && !agentLocked && agentsState === 'ready';
  const currentName = value.agentLabel ?? value.agentId ?? '';
  const agentHelp = gone
    ? 'This agent no longer exists. Pick another agent or the project default before you save.'
    : agentLocked
      ? 'You can’t see the agent list. This spawner keeps its agent.'
      : 'Runs use the project default when this stays on Project default.';
  const modelHelp = gone
    ? 'The model of the deleted agent. Pick an agent to see its models.'
    : current?.model
      ? `Default model of ${current.label} is ${current.model}, set on Agent & settings.`
      : modelField?.help;
  const pickAgent = (id: string) => {
    const next = agents.find((a) => a.id === id);
    const levels = next ? (next.effortLevels ?? []) : (defaultEffortLevels ?? []);
    const effort = value.effort != null && levels.includes(value.effort) ? value.effort : null;
    set({ agentId: next ? next.id : null, agentLabel: next?.label, model: null, effort });
  };
  // undefined means unknown (no default levels, agent list locked or loading, agent gone), not "no effort setting".
  const effortLevels = value.agentId === null ? defaultEffortLevels : current?.effortLevels;
  const promptLength = (value.prompt ?? '').length;
  const agentWarning = current && ruleAgentWarning(current);
  const sectionId = useId();
  return (
    <div className={spacious ? `${styles.form} ${styles.formSpacious}` : styles.form}>
      <div className={styles.sentenceCard}>
        <RuleSentence rule={{ ...value, trigger }} variant="slots" />
      </div>
      <Field
        label="Name"
        help={
          trigger === 'schedule'
            ? 'Shown in the list and on runs.'
            : 'Shown in the list and on runs. Leave empty to use the command.'
        }
        error={errors?.name}
      >
        {({ id, describedBy, invalid }) => (
          <TextInput
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            maxLength={256}
            placeholder={trigger === 'command' && value.command ? `/${value.command}` : undefined}
            value={value.name ?? ''}
            onChange={(e) => set({ name: e.target.value })}
          />
        )}
      </Field>
      <section className={own.section} aria-labelledby={`${sectionId}-when`}>
        <Heading id={`${sectionId}-when`} className={own.sectionTitle}>
          When
        </Heading>
        {!commandOnly && (
          <SegmentedControl
            aria-labelledby={`${sectionId}-when`}
            value={trigger}
            options={TRIGGERS}
            onChange={pickTrigger}
          />
        )}
        {trigger === 'schedule' && value.schedule ? (
          <>
            <ScheduleFields
              value={value.schedule}
              onChange={(schedule) => set({ schedule })}
              timeZones={timeZones}
              errors={errors}
            />
            {nextRuns && <NextRuns state={nextRuns} />}
          </>
        ) : (
          <div className={styles.grid2}>
            <Field
              label="Command"
              help="First line of the comment. Text after it is passed to the agent."
              error={errors?.command}
            >
              {({ id, describedBy, invalid }) => (
                <PrefixInput
                  prefix="/"
                  id={id}
                  aria-describedby={describedBy}
                  aria-invalid={invalid}
                  value={value.command}
                  onChange={(e) => set({ command: e.target.value })}
                />
              )}
            </Field>
            <Field label="Posted on" labelAs="span" error={errors?.target}>
              {({ labelId, describedBy, invalid }) => (
                <SegmentedControl
                  aria-labelledby={labelId}
                  aria-describedby={describedBy}
                  aria-invalid={invalid}
                  value={value.target}
                  options={TARGETS}
                  onChange={(target) => set({ target })}
                />
              )}
            </Field>
            <Field
              label="Only if the ticket has all labels"
              help="Optional. Leave empty to match any ticket."
              error={errors?.labels}
            >
              {({ id, describedBy, invalid }) => (
                <LabelInput
                  id={id}
                  aria-describedby={describedBy}
                  aria-invalid={invalid}
                  labels={value.labels}
                  placeholder="Add label"
                  onAdd={(l) => !value.labels.includes(l) && set({ labels: [...value.labels, l] })}
                  onRemove={(l) => set({ labels: value.labels.filter((x) => x !== l) })}
                />
              )}
            </Field>
          </div>
        )}
      </section>
      <section className={own.section} aria-labelledby={`${sectionId}-what`}>
        <Heading id={`${sectionId}-what`} className={own.sectionTitle}>
          What
        </Heading>
        <div className={styles.grid2}>
          {promptPreview && (
            <Field label="Run" labelAs="span">
              {({ labelId }) => (
                <SegmentedControl
                  aria-labelledby={labelId}
                  value={kind}
                  options={KINDS}
                  onChange={(next) => set({ kind: next })}
                />
              )}
            </Field>
          )}
          {!promptPreview || kind === 'skill' ? (
            <Field
              label={promptPreview ? 'Skill' : 'Run skill'}
              help={
                <>
                  {skillFolders ? (
                    <>
                      From <span className="mono">{skillFolders.map((f) => `${f}/`).join(', ')}</span> on main.
                    </>
                  ) : (
                    "From the project's skill folders on main."
                  )}
                </>
              }
              error={errors?.skill}
            >
              {({ id, describedBy, invalid }) => (
                <Select
                  mono
                  id={id}
                  aria-describedby={describedBy}
                  aria-invalid={invalid}
                  value={value.skill}
                  onChange={(e) => set({ skill: e.target.value })}
                >
                  {withCurrent(skills, value.skill).map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </Select>
              )}
            </Field>
          ) : (
            <>
              <Field
                className={styles.full}
                label="Prompt"
                help={
                  <span className={styles.promptHelp}>
                    <span>Don&apos;t paste passwords or tokens. This text is stored.</span>
                    <span
                      className={[styles.counter, promptLength > PROMPT_MAX && styles.counterOver]
                        .filter(Boolean)
                        .join(' ')}
                    >
                      {promptLength} / {PROMPT_MAX}
                    </span>
                  </span>
                }
                error={errors?.prompt}
              >
                {({ id, describedBy, invalid }) => (
                  <TextArea
                    id={id}
                    aria-describedby={describedBy}
                    aria-invalid={invalid}
                    placeholder={
                      trigger === 'schedule'
                        ? 'Tell the agent what to do in the repository'
                        : 'Tell the agent what to do on the ticket'
                    }
                    value={value.prompt ?? ''}
                    onChange={(e) => set({ prompt: e.target.value })}
                  />
                )}
              </Field>
              <div className={styles.full}>
                <PromptSystemPart preview={promptPreview} type={trigger} />
              </div>
            </>
          )}
        </div>
      </section>
      <section className={own.section} aria-labelledby={`${sectionId}-who`}>
        <Heading id={`${sectionId}-who`} className={own.sectionTitle}>
          Who
        </Heading>
        <div className={styles.grid2}>
          <Field label="With agent" help={agentHelp}>
            {({ id, describedBy }) => (
              <Select
                id={id}
                aria-describedby={describedBy}
                disabled={agentLocked || agentsState === 'loading'}
                value={value.agentId ?? ''}
                onChange={(e) => pickAgent(e.target.value)}
              >
                {agentLocked || agentsState === 'loading' ? (
                  <>
                    <option value={value.agentId ?? ''}>
                      {value.agentId === null ? projectDefaultLabel(defaultAgentName) : currentName}
                    </option>
                    {agentsState === 'loading' && (
                      <option value="__loading" disabled>
                        Loading agents…
                      </option>
                    )}
                  </>
                ) : (
                  <>
                    <option value="">{projectDefaultLabel(defaultAgentName)}</option>
                    {gone && <option value={value.agentId ?? ''}>{currentName} (unavailable)</option>}
                    {agents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.label}
                      </option>
                    ))}
                  </>
                )}
              </Select>
            )}
          </Field>
          {modelField && (
            <ModelPicker
              label="Model"
              withDefault
              list={modelField.list}
              // null follows the default model; '' is Other model… with nothing typed yet and is not saveable.
              value={value.model ?? null}
              onChange={(model) => set({ model })}
              help={modelHelp}
              error={errors?.model}
            />
          )}
          <EffortPicker
            levels={effortLevels}
            value={value.effort ?? null}
            onChange={(effort) => set({ effort })}
            error={errors?.effort}
          />
          {agentWarning && (
            <div className={styles.full}>
              <InlineStatus tone="idle" icon={<Icon name="warning" size={14} />}>
                {agentWarning}
              </InlineStatus>
            </div>
          )}
        </div>
      </section>
      {where && (
        <RunnerWhereSection
          {...where}
          value={value.runnerId ?? null}
          currentName={value.runnerLabel}
          error={errors?.runnerId}
          onChange={(runnerId) => set({ runnerId, runnerLabel: where.runners.find((r) => r.id === runnerId)?.name })}
        />
      )}
    </div>
  );
}
