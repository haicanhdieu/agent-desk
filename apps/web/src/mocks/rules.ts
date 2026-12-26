import type { RuleAgentOption, ScheduleDraft } from '@/components/RuleSentence';
import type { Rule } from './types';

/** A custom prompt rule (prototype boards DeskRulesAgent, DeskRulesAgentPrompt). */
export const TRIAGE_PROMPT = [
  'Triage this issue: add one of the labels bug, feature or question, and a size label (S, M or L).',
  'If a bug report has no steps to reproduce, ask for them in a comment.',
  'Do not change any code or open a pull request.',
].join('\n');

/**
 * What Agent Desk appends to a custom prompt, as the prompt preview would serve it for harbor-labs/invoicer-api
 * (placeholders in angle brackets). Prototype boards DeskRulesAgentPrompt, DeskRulesAgentPromptNew.
 */
export const promptSystemLines = [
  'Ticket: <issue or PR #number> in harbor-labs/invoicer-api. Read it and all its comments before you start, and read it again as you work, because it can change.',
  'Arguments from the user: <text after /command>',
  'When done, report on the ticket.',
  'RULE: RAM is capped (/sys/fs/cgroup/memory.max); exceeding it kills the pod. You MUST check memory before heavy tasks and order parallel work to fit, and MUST kill unused processes and shells and delete temp files.',
  'Before you end a turn, run `agentdesk-status done "<one-line summary>"` if the task is complete, or `agentdesk-status needs_input "<your question>"` if you need an answer from the human.',
];

/**
 * What Agent Desk appends to a scheduled spawner's custom prompt (spec: the built-in schedule template):
 * a repository line, no ticket line, no "report on the ticket", and the same RAM and agentdesk-status lines.
 */
export const scheduleSystemLines = [
  'Repository: harbor-labs/invoicer-api. Work on its default branch. There is no ticket.',
  promptSystemLines[3],
  promptSystemLines[4],
];

// Prototype board: DeskRulesAgent.
export const rules: Rule[] = [
  {
    id: 'r1',
    command: 'code-build',
    target: 'issue',
    labels: ['user-story'],
    skill: 'code-build',
    agentId: 'agent-claude',
    agentLabel: 'Claude',
    enabled: true,
    stats: '14 runs this week, last 14:15',
  },
  {
    id: 'r2',
    command: 'code-review',
    target: 'pr',
    labels: [],
    skill: 'code-review',
    agentId: 'agent-claude',
    agentLabel: 'Claude',
    enabled: true,
    stats: '9 runs this week, last 14:09',
  },
  {
    id: 'r3',
    command: 'code-e2e',
    target: 'any',
    labels: [],
    skill: 'code-e2e',
    agentId: 'agent-claude',
    agentLabel: 'Claude',
    enabled: true,
    stats: '3 runs this week, last 10:02',
  },
  {
    id: 'r6',
    command: 'triage',
    target: 'issue',
    labels: [],
    skill: '',
    kind: 'prompt',
    prompt: TRIAGE_PROMPT,
    agentId: 'agent-claude',
    agentLabel: 'Claude',
    model: 'claude-haiku-4-5-20251001',
    enabled: true,
    stats: '5 runs this week, last 13:40',
  },
  {
    id: 'r4',
    command: 'docs-update',
    target: 'pr',
    labels: [],
    skill: 'docs-update',
    agentId: 'agent-claude',
    agentLabel: 'Claude',
    enabled: true,
    stats: 'Never ran',
    warning:
      'Skill docs-update is not in .claude/skills/ on main. Comments with /docs-update are ignored until you add it or pick another skill.',
  },
  {
    id: 'r5',
    command: 'qa-e2e',
    target: 'pr',
    labels: ['needs-qa'],
    skill: 'qa-e2e',
    agentId: 'agent-claude',
    agentLabel: 'Claude',
    enabled: false,
    stats: 'Turned off 3 Nov',
  },
];

/** The Time zone select's list in stories (the app takes `Intl.supportedValuesOf('timeZone')`). */
export const scheduleTimeZones: string[] = [
  'UTC',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/Berlin',
  'Europe/London',
  'Asia/Saigon',
  'Asia/Singapore',
  'Asia/Tokyo',
];

/** Monday 09:00 in Asia/Saigon: the requirement's example ("On Mondays at 09:00 Asia/Saigon"). */
export const weeklySchedule: ScheduleDraft = {
  repeats: 'weekly',
  minute: 0,
  time: '09:00',
  day: 'mon',
  timeZone: 'Asia/Saigon',
  cron: '0 9 * * 1',
};

/** The next three fire times of `weeklySchedule`, as Next runs shows them in its zone. */
export const weeklyNextRuns = ['Mon 21 Dec, 09:00', 'Mon 28 Dec, 09:00', 'Mon 4 Jan, 09:00'];

/** Scheduled spawners beside the command ones (`rules`): weekly On, daily Off, and one per Paused reason. */
export const scheduledRules: Rule[] = [
  {
    id: 's1',
    name: 'Weekly wiki update',
    trigger: 'schedule',
    schedule: weeklySchedule,
    command: '',
    target: 'any',
    labels: [],
    skill: 'update-wiki',
    agentId: null,
    enabled: true,
    stats: 'Next run in 3 days',
  },
  {
    id: 's2',
    name: 'Nightly dependency check',
    trigger: 'schedule',
    schedule: { ...weeklySchedule, repeats: 'daily', time: '02:00', cron: '0 2 * * *' },
    command: '',
    target: 'any',
    labels: [],
    skill: 'deps-check',
    agentId: 'agent-claude',
    agentLabel: 'Claude',
    enabled: false,
    stats: 'Next run: none while off',
  },
  {
    id: 's3',
    name: 'Release notes',
    trigger: 'schedule',
    schedule: { ...weeklySchedule, repeats: 'custom', cron: '30 17 * * 5' },
    command: '',
    target: 'any',
    labels: [],
    skill: '',
    kind: 'prompt',
    prompt: 'Write release notes for the commits merged to main this week and open them as a pull request.',
    agentId: 'agent-claude',
    agentLabel: 'Claude',
    enabled: true,
    stats: 'Next run: none while paused',
    paused: 'Owner can no longer start runs',
  },
];

/** The same scheduled spawner Paused for each system reason. */
export const pausedRules: Rule[] = (
  ['A connection needs reconnecting', 'Organization suspended', 'Owner can no longer start runs'] as const
).map((paused, i) => ({
  ...scheduledRules[0]!,
  id: `p${i + 1}`,
  name: `Weekly wiki update ${i + 1}`,
  stats: 'Next run: none while paused',
  paused,
}));

/** Every spawner of the project, as the All tab lists them: the command ones (no name of their own, so their command shows) first. */
export const spawners: Rule[] = [...rules, ...scheduledRules];

/** The agents a rule can name (rule form select): Claude Code, Codex and OpenCode. Display names match the agent fixtures. */
export const ruleAgentOptions: RuleAgentOption[] = [
  { id: 'agent-claude', label: 'Claude', provider: 'claude', needsCredential: true, connection: 'ok' },
  {
    id: 'agent-codex',
    label: 'Codex - Work',
    provider: 'codex',
    needsCredential: true,
    model: 'gpt-5-codex',
    connection: 'no_credential',
  },
  {
    id: 'agent-opencode',
    label: 'OpenCode - Own',
    provider: 'opencode',
    needsCredential: false,
    connection: 'no_credential',
  },
];
