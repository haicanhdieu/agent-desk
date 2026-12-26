import { nextFireTimes, type PromptPreviewDto, type RuleDto } from '@agentdesk/contracts';
import { TRIAGE_PROMPT } from '../rules';
import { ids, MOCK_NOW } from './ids';

/** Ids of the spawner fixtures (rule ids continue after ids.rule.r6). */
export const spawnerIds = {
  s1: 'e0000000-0000-4000-8000-000000000007',
  s2: 'e0000000-0000-4000-8000-000000000008',
  s3: 'e0000000-0000-4000-8000-000000000009',
  s4: 'e0000000-0000-4000-8000-000000000010',
  s5: 'e0000000-0000-4000-8000-000000000011',
  s6: 'e0000000-0000-4000-8000-000000000012',
} as const;

/** The two runners the rules name (the same ids as runnerIds in dto/runners.ts, which imports this file). */
const RUNNER_ON_R1 = { id: 'a9200000-0000-4000-8000-000000000002', name: 'Large build' };
const RUNNER_ON_R2 = { id: 'a9200000-0000-4000-8000-000000000001', name: 'Default' };

// Mirrors mocks/rules.ts (DeskRulesAgent). docs-update points at a skill that is not in the repo (warning derived client
// side); qa-e2e is turned off.
const rule = (
  id: string,
  command: string,
  target: Extract<RuleDto['trigger'], { type: 'command' }>['target'],
  labelFilter: string[],
  enabled: boolean,
  stats: Omit<RuleDto['stats'], 'nextRunAt'>,
): RuleDto => ({
  id,
  projectId: ids.project.invoicerApi,
  name: command,
  trigger: { type: 'command', command, labelFilter, target },
  agentId: ids.agent.invoicerApi,
  model: null,
  effort: null,
  kind: 'skill',
  skillName: command,
  prompt: null,
  enabled,
  paused: null,
  runnerId: null,
  runnerName: null,
  stats: { ...stats, nextRunAt: null },
});

/** The custom prompt rule of mocks/rules.ts (r6): no skill, the prompt as written. */
const triage: RuleDto = {
  ...rule(ids.rule.r6, 'triage', 'issue', [], true, { runs30d: 5, lastRunAt: '2026-11-12T13:40:00.000Z' }),
  kind: 'prompt',
  skillName: null,
  prompt: TRIAGE_PROMPT,
};

/** A schedule spawner: On and unpaused it has a next run (computed from the fixture clock), otherwise none. */
const schedule = (
  id: string,
  name: string,
  cron: string,
  state: { enabled?: boolean; paused?: NonNullable<RuleDto['paused']>['reason'] } = {},
): RuleDto => {
  const enabled = state.enabled ?? true;
  const paused = state.paused ? { reason: state.paused } : null;
  const [next] = nextFireTimes(cron, 'Asia/Saigon', { now: new Date(MOCK_NOW), count: 1 });
  return {
    id,
    projectId: ids.project.invoicerApi,
    name,
    trigger: { type: 'schedule', cron, timeZone: 'Asia/Saigon' },
    agentId: ids.agent.invoicerApi,
    model: null,
    effort: null,
    kind: 'skill',
    skillName: 'code-build',
    prompt: null,
    enabled,
    paused,
    runnerId: null,
    runnerName: null,
    stats: {
      runs30d: 0,
      lastRunAt: null,
      nextRunAt: enabled && !paused && next ? next.toISOString() : null,
    },
  };
};

// No agent of its own: it follows the project's default agent (TC-21.2's Given).
const scheduled: RuleDto = { ...schedule(spawnerIds.s1, 'Monday report', '0 9 * * 1'), agentId: null };

export const ruleFixtures: RuleDto[] = [
  // r1 picks Large build; r2 names Default, the current default runner; the rest are on Project default (null).
  {
    ...rule(ids.rule.r1, 'code-build', 'issue', ['user-story'], true, {
      runs30d: 14,
      lastRunAt: '2026-11-12T14:12:00.000Z',
    }),
    runnerId: RUNNER_ON_R1.id,
    runnerName: RUNNER_ON_R1.name,
  },
  {
    ...rule(ids.rule.r2, 'code-review', 'pr', [], true, { runs30d: 9, lastRunAt: '2026-11-12T14:09:00.000Z' }),
    runnerId: RUNNER_ON_R2.id,
    runnerName: RUNNER_ON_R2.name,
  },
  rule(ids.rule.r3, 'code-e2e', 'any', [], true, { runs30d: 3, lastRunAt: '2026-11-12T10:02:00.000Z' }),
  rule(ids.rule.r4, 'docs-update', 'pr', [], true, { runs30d: 0, lastRunAt: null }),
  // Follows the project's default agent (agentId null).
  {
    ...rule(ids.rule.r5, 'qa-e2e', 'pr', ['needs-qa'], false, { runs30d: 0, lastRunAt: '2026-11-03T16:00:00.000Z' }),
    agentId: null,
  },
  triage,
  scheduled,
  schedule(spawnerIds.s2, 'Nightly cleanup', '0 2 * * *', { enabled: false }),
  schedule(spawnerIds.s3, 'Weekly dependency audit', '0 10 * * 3', { paused: 'org_suspended' }),
  schedule(spawnerIds.s4, 'Daily triage sweep', '30 8 * * 1-5', { paused: 'connection' }),
  schedule(spawnerIds.s5, 'Friday release notes', '0 16 * * 5', { paused: 'owner_cannot_run' }),
  // A command spawner with its own name: the name is not the command.
  {
    ...rule(spawnerIds.s6, 'update-wiki', 'any', [], true, { runs30d: 2, lastRunAt: '2026-11-10T09:00:00.000Z' }),
    name: 'Update the wiki',
  },
];

/** What `rules.promptPreview` answers for a project: the lines Agent Desk appends, with the repo filled in. */
export const promptPreviewFixture = (repoPath: string): PromptPreviewDto => ({
  systemLines: [
    `Ticket: <issue or PR #number> in ${repoPath}. Read it and all its comments before you start, and read it again as you work, because it can change.`,
    'Arguments from the user: <text after /command>',
    'When done, report on the ticket.',
    'RULE: RAM is capped (/sys/fs/cgroup/memory.max); exceeding it kills the pod. You MUST check memory before heavy tasks and order parallel work to fit, and MUST kill unused processes and shells and delete temp files.',
    'Before you end a turn, run `agentdesk-status done "<one-line summary>"` if the task is complete, or `agentdesk-status needs_input "<your question>"` if you need an answer from the human.',
  ],
});
