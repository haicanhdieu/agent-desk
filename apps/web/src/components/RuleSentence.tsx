import type { ReactNode } from 'react';
import { CommandChip } from '@/ds';
import styles from './Composites.module.css';

export type RuleTarget = 'issue' | 'pr' | 'any';
/** What a rule runs: a skill from the repo, or a custom prompt typed in the form. */
export type RuleKind = 'skill' | 'prompt';
/** What starts a spawner's runs: a command posted on a ticket, or a schedule. One trigger per spawner. */
export type SpawnerTrigger = 'command' | 'schedule';
/** The Repeats presets of a schedule; each maps to a cron (the contracts helper), `custom` is the cron as typed. */
export type ScheduleRepeats = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'custom';
export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
/** A schedule as the form edits it. Every preset's field is kept, so switching Repeats back loses nothing. */
export type ScheduleDraft = {
  repeats: ScheduleRepeats;
  /** Hourly: the minute past the hour, 0-59. */
  minute: number;
  /** Daily, Weekdays and Weekly: HH:MM, 24-hour. */
  time: string;
  /** Weekly: the one day. */
  day: Weekday;
  /** IANA zone; a new spawner starts on the browser's zone. */
  timeZone: string;
  /** Custom: five fields, minute hour day month weekday. */
  cron: string;
};
export type RuleDraft = {
  /** The spawner's name. Empty on a command spawner means the command is its name; a scheduled spawner needs one. */
  name?: string;
  /** Absent means `command`. */
  trigger?: SpawnerTrigger;
  /** The schedule of a `schedule` spawner. Kept in the draft while the form shows By command, so switching back loses nothing. */
  schedule?: ScheduleDraft;
  command: string;
  target: RuleTarget;
  labels: string[];
  skill: string;
  /** The agent this rule names; null follows the project default. */
  agentId: string | null;
  /** The agent's name for display; absent with `agentId` null. */
  agentLabel?: string;
  enabled: boolean;
  /** Absent means `skill`. */
  kind?: RuleKind;
  /** The custom prompt of a `prompt` rule, as written (multi-line). */
  prompt?: string;
  /** The model this rule asks for. Absent or null follows the agent's default model; '' is an unfinished Other model… and is not saveable. RuleSentence shows a non-empty one after the agent name, as Agent(model). */
  model?: string | null;
  /** The reasoning effort this rule asks for. Absent or null follows the agent's default. */
  effort?: string | null;
  /**
   * The runner this rule's runs start on (Where); null follows the project default runner. Absent where the form has no
   * Where (the setup wizard): the sentence then has no runner clause.
   */
  runnerId?: string | null;
  /** The runner's name for display (`RuleDto.runnerName`); absent with `runnerId` null. */
  runnerLabel?: string;
};

/** One choice in the rule form's agent select. */
export interface RuleAgentOption {
  id: string;
  label: string;
  provider: string;
  /** True when a run on this agent fails without a credential (its kind does not make one optional). */
  needsCredential: boolean;
  /** The agent's default model, for the Model help. */
  model?: string;
  /** The effort levels the agent's kind accepts; absent or empty means the kind has no effort setting. */
  effortLevels?: readonly string[];
  /** The last known credential check; drives the row warning. */
  connection?: 'ok' | 'invalid' | 'rejected' | 'unreachable' | 'unsupported' | 'no_credential';
}

/** The row warning for a rule's agent: no credential on a kind that needs one, or a rejected credential. */
export function ruleAgentWarning(agent: RuleAgentOption): string | undefined {
  const bad = agent.connection === 'rejected' || (agent.connection === 'no_credential' && agent.needsCredential);
  return bad ? `${agent.label} has no working credential. Runs from this spawner will fail.` : undefined;
}

/** The name a spawner shows in the list and on runs: its own, else (command spawner) the command. */
export const spawnerName = (rule: Pick<RuleDraft, 'name' | 'trigger' | 'command' | 'schedule'>) =>
  rule.name?.trim() ||
  (rule.trigger === 'schedule' ? (rule.schedule ? scheduleWords(rule.schedule) : '') : `/${rule.command}`);

const DAY_PLURAL: Record<Weekday, string> = {
  mon: 'Mondays',
  tue: 'Tuesdays',
  wed: 'Wednesdays',
  thu: 'Thursdays',
  fri: 'Fridays',
  sat: 'Saturdays',
  sun: 'Sundays',
};

const pad2 = (n: number) => String(n).padStart(2, '0');

/** When a schedule fires, as the sentence and the row say it ("On Mondays at 09:00 Asia/Saigon"). */
export function scheduleWords(s: ScheduleDraft): string {
  switch (s.repeats) {
    case 'hourly':
      return `Every hour at :${pad2(s.minute)}`;
    case 'daily':
      return `Every day at ${s.time}`;
    case 'weekdays':
      return `On weekdays at ${s.time}`;
    case 'weekly':
      return `On ${DAY_PLURAL[s.day]} at ${s.time} ${s.timeZone}`;
    case 'custom':
      return `On schedule ${s.cron} (${s.timeZone})`;
  }
}

/** The first non-empty line of a custom prompt, shown where a skill rule shows its skill name. */
export const promptFirstLine = (prompt: string | undefined) =>
  (prompt ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) ?? '';

const TARGET_WORDS: Record<RuleTarget, string> = {
  issue: 'an issue',
  pr: 'a pull request',
  any: 'an issue or pull request',
};

export const targetWords = (t: RuleTarget) => TARGET_WORDS[t];

export function RuleSentence({ rule, variant }: { rule: RuleDraft; variant: 'slots' | 'plain' }) {
  const labels = rule.labels.join(', ');
  const agentName = rule.agentLabel ?? rule.agentId;
  const agent = rule.model ? `${agentName}(${rule.model})` : agentName;
  const cmd = <CommandChip>/{rule.command}</CommandChip>;
  const scheduled = rule.trigger === 'schedule' && rule.schedule !== undefined;
  if (variant === 'plain') {
    return (
      <span className={styles.plain}>
        {scheduled && rule.schedule ? (
          scheduleWords(rule.schedule)
        ) : (
          <>
            When {cmd} is posted on {TARGET_WORDS[rule.target]}
            {labels && (
              <>
                {' '}
                labelled <b>{labels}</b>
              </>
            )}
          </>
        )}
        , run{' '}
        {rule.kind === 'prompt' ? (
          <>
            <b>Custom prompt</b> <span className={styles.plainPrompt}>{promptFirstLine(rule.prompt)}</span>
          </>
        ) : (
          <>
            skill <span className={styles.plainSkill}>{rule.skill}</span>
          </>
        )}{' '}
        with {rule.agentId === null ? 'the project default agent' : agent}
      </span>
    );
  }
  const slot = (c: ReactNode, mono?: boolean) => (
    <span className={[styles.slot, mono && styles.slotMono].filter(Boolean).join(' ')}>{c}</span>
  );
  // Reads in the form's order: When, What, Who.
  return (
    <p className={styles.sentence}>
      {scheduled && rule.schedule ? (
        slot(scheduleWords(rule.schedule))
      ) : (
        <>
          When {cmd} is posted on {slot(TARGET_WORDS[rule.target])}
          {labels && <> labelled {slot(labels)}</>}
        </>
      )}
      , {rule.kind === 'prompt' ? <>run {slot('a custom prompt')}</> : <>run skill {slot(rule.skill, true)}</>} with{' '}
      {rule.agentId === null ? slot('the project default agent') : <>agent {slot(agent)}</>}
      {rule.runnerId !== undefined && (
        <>
          {' '}
          on{' '}
          {rule.runnerId === null ? (
            slot('the project default runner')
          ) : (
            <>runner {slot(rule.runnerLabel ?? rule.runnerId)}</>
          )}
        </>
      )}
      .
    </p>
  );
}
