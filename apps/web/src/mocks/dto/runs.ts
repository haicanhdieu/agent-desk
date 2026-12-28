import { withPodTime } from './podTime';
import type {
  BlockedSite,
  BlockedSiteProfile,
  NetworkProfile,
  RunDto,
  TicketDto,
  WaitReason,
} from '@agentdesk/contracts';
import { TRIAGE_PROMPT, promptSystemLines } from '../rules';
import { runsById } from '../runs';
import type { RunSummary, Ticket } from '../types';
import { agentListId, ids } from './ids';
import { spawnerIds } from './rules';
import { runnerIds } from './runners';

// Built from mocks/runs.ts so the Runs board and the mock API tell the same story: same numbers, statuses,
// commands, tickets and start times (the boards' HH:MM are taken as UTC on the fixture day).
const DAY = '2026-11-12';
const at = (hhmm: string, plusSeconds = 0) =>
  new Date(Date.parse(`${DAY}T${hhmm}:00.000Z`) + plusSeconds * 1000).toISOString();
const seconds = (duration: string | undefined) => {
  const m = /^(\d+)m(?: (\d+)s)?$/.exec(duration ?? '');
  return m ? Number(m[1]) * 60 + Number(m[2] ?? 0) : 0;
};

const repoPath = 'harbor-labs/invoicer-api';
const ticketDto = (t: Ticket, repo = repoPath): TicketDto => ({
  ref: String(t.number),
  kind: t.kind,
  title: t.title,
  url: `https://github.com/${repo}/${t.kind === 'pr' ? 'pull' : 'issues'}/${t.number}`,
  labels: t.labels.map((l) => ({ name: l.name, color: l.color.replace('#', '').toLowerCase() })),
});

const ruleByCommand: Record<string, string> = {
  'code-build': ids.rule.r1,
  'code-review': ids.rule.r2,
  'code-e2e': ids.rule.r3,
};

const RUN_60_FINAL_PROMPT = [
  'Use the skill "code-build" on issue #142 in harbor-labs/invoicer-api.',
  'Ticket: issue #142 in harbor-labs/invoicer-api. Read it and all its comments before you start, and read it again as you work, because it can change.',
  'Arguments from the user: use the existing CSV helper in src/export',
].join('\n');

const failure: Partial<Record<RunSummary['status'], { exitCode: number | null; failureReason: string | null }>> = {
  succeeded: { exitCode: 0, failureReason: null },
  failed: { exitCode: 1, failureReason: 'API authentication failed (401)' },
  timed_out: { exitCode: null, failureReason: 'Timed out after 30 min' },
  cancelled: { exitCode: null, failureReason: null },
};

/** A mock DB run: the DTO plus the issue refs it was linked to when created (mirrors runs.linked_issue_refs). */
export type MockRun = RunDto & { linkedIssueRefs?: string[] };

/** Fixture links: PR #148 closes issue #142, PR #133 closes issue #131. */
const linkedRefsOf = (ticket: Ticket): string[] | undefined => {
  if (ticket.kind !== 'pr') return undefined;
  if (ticket.number === 148) return ['142'];
  return ticket.number === 133 ? ['131'] : undefined;
};

function fromSummary(r: RunSummary): MockRun {
  // The board runs mapped here all have a ticket; the ticketless runs are built by spawnerRun.
  if (!r.ticket) throw new Error(`run ${r.id} has no ticket: build a ticketless run with spawnerRun`);
  const command = r.command.replace(/^\//, '');
  const queued = r.status === 'queued';
  const final = failure[r.status];
  const duration = seconds(r.duration);
  const linkedIssueRefs = linkedRefsOf(r.ticket);
  return {
    ...(linkedIssueRefs ? { linkedIssueRefs } : {}),
    id: ids.run(1, r.id),
    number: r.id,
    projectId: ids.project.invoicerApi,
    ruleId: ruleByCommand[command] ?? null,
    command,
    ruleName: null,
    ruleKind: 'skill',
    skillName: r.skill,
    prompt: null,
    // Run 60 recorded its final prompt; the older runs started before prompts were recorded ("Not recorded").
    finalPrompt: r.id === 60 ? RUN_60_FINAL_PROMPT : null,
    agent: { id: agentListId(1), name: r.agent, model: r.model, provider: r.provider ?? 'claude' },
    effort: r.effort ?? null,
    ticket: ticketDto(r.ticket),
    args: null,
    status: r.status,
    triggerSource: 'webhook',
    triggeredBy: r.triggeredBy.login,
    ownerUserId: null,
    queuedAt: queued ? at(r.startedAt) : at(r.startedAt, -20),
    startedAt: queued ? null : at(r.startedAt),
    finishedAt: final ? at(r.startedAt, duration) : null,
    exitCode: final?.exitCode ?? null,
    failureReason: final?.failureReason ?? null,
    failureStage: null,
    failureCode: null,
    setupScriptVersion: null,
    runner: null,
    runnerMaxConcurrentRuns: null,
    costUsd: final ? Math.round(duration * 0.35) / 100 : null,
    timeoutSeconds: 1800,
    idleEndSeconds: 300,
    activity: null,
    pausedKeepSeconds: 604800,
    podStartedAt: null,
    podSeconds: 0,
    lastPodSeconds: 0,
    idleSince: r.status === 'idle' ? at('14:11') : null,
    idleEndsAt: null,
    sessionExtensionsLeft: 0,
    waitingOn: null,
    agentNote: null,
    pausedAt: null,
    sessionExpiresAt: null,
    sessionEndingAt: null,
    pauseReason: null,
    reopenedAt: null,
    usage: null,
    waitReason: null,
    queuePosition: null,
    ticketSide: 'board',
    ticketProvider: 'github',
    changeRequest: null,
    changeRequests: [],
    blockedSiteCount: 0,
  };
}

const ended = (
  projectIndex: number,
  projectId: string,
  repo: string,
  number: number,
  queuedAt: string,
  ticket: Ticket | null,
): RunDto => ({
  id: ids.run(projectIndex, number),
  number,
  projectId,
  ruleId: null,
  command: 'code-build',
  ruleName: null,
  ruleKind: 'skill',
  skillName: 'code-build',
  prompt: null,
  finalPrompt: null,
  agent: {
    id: projectId === ids.project.invoicerApi ? agentListId(1) : null,
    name: 'Claude',
    model: 'opus',
    provider: projectId === ids.project.invoicerApi ? 'claude' : null,
  },
  effort: null,
  ticket: ticket === null ? null : ticketDto(ticket, repo),
  args: null,
  status: 'succeeded',
  triggerSource: 'webhook',
  triggeredBy: 'kim-hale',
  ownerUserId: null,
  queuedAt,
  startedAt: queuedAt,
  finishedAt: new Date(Date.parse(queuedAt) + 6 * 60_000).toISOString(),
  exitCode: 0,
  failureReason: null,
  failureStage: null,
  failureCode: null,
  setupScriptVersion: null,
  runner: null,
  runnerMaxConcurrentRuns: null,
  costUsd: 1.2,
  timeoutSeconds: 1800,
  idleEndSeconds: 300,
  activity: null,
  pausedKeepSeconds: 604800,
  podStartedAt: null,
  podSeconds: 0,
  lastPodSeconds: 0,
  idleSince: null,
  idleEndsAt: null,
  sessionExtensionsLeft: 0,
  waitingOn: null,
  agentNote: null,
  pausedAt: null,
  sessionExpiresAt: null,
  sessionEndingAt: null,
  pauseReason: null,
  reopenedAt: null,
  usage: null,
  waitReason: null,
  queuePosition: null,
  ticketSide: 'board',
  ticketProvider: 'github',
  changeRequest: null,
  changeRequests: [],
  blockedSiteCount: 0,
});

/** Run 52 ran the custom prompt rule /triage: no skill, the prompt and the final prompt as recorded. */
const asPromptRun = (r: MockRun): MockRun => ({
  ...r,
  ruleId: ids.rule.r6,
  command: 'triage',
  ruleKind: 'prompt',
  skillName: null,
  prompt: TRIAGE_PROMPT,
  finalPrompt: [TRIAGE_PROMPT, ...promptSystemLines.map((l) => l.replace('<issue or PR #number>', 'issue #120'))].join(
    '\n',
  ),
});

const issue = (number: number, title: string): Ticket => ({ kind: 'issue', number, title, labels: [], href: '' });

const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
const HOUR_MS = 3_600_000;

/** A run of invoicer-api (project 1) in a kept or expired state (ADR 0108), built on an ended run. */
const parked = (number: number, ticket: Ticket, over: Partial<RunDto>): RunDto => ({
  ...ended(1, ids.project.invoicerApi, repoPath, number, '2026-11-12T13:30:00.000Z', ticket),
  ...over,
});

/** A queued run 63 of invoicer-api for each reason it can wait (#367); the position is its place in the project's queue. */
const waiting = (reason: WaitReason, position: number): RunDto => ({
  ...ended(
    1,
    ids.project.invoicerApi,
    repoPath,
    63,
    '2026-11-12T14:12:03.000Z',
    issue(151, 'Rate limit the webhook intake'),
  ),
  status: 'queued',
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  costUsd: null,
  waitReason: reason,
  queuePosition: position,
});
export const queuedRunFixtures: Record<WaitReason, RunDto> = {
  project_full: waiting('project_full', 1),
  org_full: waiting('org_full', 2),
  platform_full: waiting('platform_full', 3),
  no_allocation_project: waiting('no_allocation_project', 1),
  no_allocation_org: waiting('no_allocation_org', 1),
  pool_unset: waiting('pool_unset', 1),
  broker_unavailable: waiting('broker_unavailable', 1),
};

/** Run 64 of invoicer-api failed at admission: its runner size is larger than the project maximum (BR-17). */
/** A waiting or done run counts its idle time down from `idleSince`, with both extensions left (as the API). */
export function withIdleDeadline<T extends RunDto>(run: T): T {
  const counting = run.status === 'idle' || run.status === 'done';
  return {
    ...run,
    idleEndsAt:
      counting && run.idleSince !== null
        ? new Date(Date.parse(run.idleSince) + run.idleEndSeconds * 1000).toISOString()
        : null,
    sessionExtensionsLeft: counting ? 2 : 0,
  };
}

export const tooBigRunFixture: RunDto = withPodTime({
  ...ended(
    1,
    ids.project.invoicerApi,
    repoPath,
    64,
    '2026-11-12T14:20:00.000Z',
    issue(152, 'Drop the legacy invoice export'),
  ),
  status: 'failed',
  exitCode: null,
  startedAt: null,
  costUsd: null,
  failureReason: "Run size is larger than this project's maximum",
  failureCode: 'run_exceeds_allocation',
});

/**
 * Runs of invoicer-api that show their runner in the three shapes (BR-50): from before the upgrade (null), on a runner
 * that still exists, and on one since deleted (`id` null, name kept). Each shape has a succeeded run and one that
 * failed in setup, all with the script version they ran. Not in `runFixtures`, so the unit tests' lists and counts stay; the browser mock seeds them (msw/browser.ts).
 */
const runnerRun = (number: number, runner: RunDto['runner'], setupFailed: boolean, version: number): RunDto => ({
  ...ended(
    1,
    ids.project.invoicerApi,
    repoPath,
    number,
    `2026-11-12T12:${String(number - 190 + 10).padStart(2, '0')}:00.000Z`,
    issue(160 + (number - 190), 'Tidy the invoice export'),
  ),
  runner,
  runnerMaxConcurrentRuns: runner === null ? null : 2,
  setupScriptVersion: version,
  ...(setupFailed && {
    status: 'failed' as const,
    exitCode: 1,
    failureStage: 'setup' as const,
    failureReason: 'The setup script exited with code 1',
    costUsd: null,
  }),
});
const runnerRunFixturesRaw: RunDto[] = [
  runnerRun(190, null, false, 1),
  runnerRun(
    191,
    { id: runnerIds.largeBuild, name: 'Large build', size: { cpuMillicores: 2000, memoryMiB: 4096 } },
    false,
    2,
  ),
  // Run on a runner with no size of its own: it was recorded with the platform default (RUN_POD_*: 2 CPU, 2 GB).
  runnerRun(192, { id: null, name: 'Old build box', size: { cpuMillicores: 2000, memoryMiB: 2048 } }, false, 1),
  runnerRun(193, null, true, 1),
  runnerRun(
    194,
    { id: runnerIds.largeBuild, name: 'Large build', size: { cpuMillicores: 2000, memoryMiB: 4096 } },
    true,
    2,
  ),
  // Run from before the size was recorded: null shows no size.
  runnerRun(195, { id: null, name: 'Old build box', size: null }, true, 1),
];
export const runnerRunFixtures: RunDto[] = runnerRunFixturesRaw.map(withPodTime).map(withIdleDeadline);

/**
 * A finished run of the Monday report spawner on invoicer-api, with no ticket. `ruleName` is what the spawner was
 * called when the run started, so it can differ from the spawner's name now.
 */
export const spawnerRun = (
  number: number,
  source: 'schedule' | 'manual',
  ruleName: string,
  queuedAt: string,
): RunDto => ({
  ...ended(1, ids.project.invoicerApi, repoPath, number, queuedAt, null),
  ruleId: spawnerIds.s1,
  command: null,
  ruleName,
  triggerSource: source,
  triggeredBy: 'kim-hale',
  ownerUserId: ids.user.alice,
});

const runFixturesRaw: MockRun[] = [
  ...Object.values(runsById).map((r) => (r.id === 52 ? asPromptRun(fromSummary(r)) : fromSummary(r))),
  // Run 64 paused by the idle timer, run 65 succeeded with its session kept, run 66 never resumed.
  parked(64, issue(150, 'Add an audit trail to the CSV export'), {
    status: 'paused',
    finishedAt: null,
    exitCode: null,
    costUsd: null,
    pausedAt: '2026-11-12T13:40:00.000Z',
    pauseReason: 'idle_timeout',
    sessionExpiresAt: inMs(5 * 24 * HOUR_MS + HOUR_MS),
    agentNote: 'Should the export include voided invoices?',
  }),
  parked(65, issue(153, 'Rename the export columns'), {
    // A long routing rule command, to show truncation in the Run List (e2e/mock/runs-board.spec.ts).
    command: 'code-build-with-a-very-long-routing-rule-command-name-that-overflows-the-cell',
    status: 'succeeded',
    sessionExpiresAt: inMs(20 * HOUR_MS),
    agentNote: 'Opened PR #148 with the CSV export and tests.',
  }),
  parked(66, issue(152, 'Drop the legacy invoice export'), {
    status: 'expired',
    exitCode: null,
    costUsd: null,
    pausedAt: '2026-11-04T13:40:00.000Z',
    finishedAt: '2026-11-11T13:40:00.000Z',
    sessionExpiresAt: null,
  }),
  // Runs a spawner started: no ticket, the spawner's name frozen on the run (BR-39), the owner as triggeredBy.
  // Numbered above every other fixture run (the lifecycle runs 67 and 68 and the PR-state runs up to 174 keep theirs).
  spawnerRun(175, 'schedule', 'Weekly report', '2026-11-12T13:50:00.000Z'),
  spawnerRun(176, 'manual', 'Monday report', '2026-11-12T13:55:00.000Z'),
  // Last runs of the other projects (Projects board: "Run 19, yesterday", "Run 4, 12 Oct", "Run 31, 3 hours ago").
  ended(
    2,
    ids.project.invoicerWeb,
    'harbor-labs/invoicer-web',
    19,
    '2026-11-11T16:30:00.000Z',
    issue(88, 'Invoice list paging'),
  ),
  ended(
    3,
    ids.project.docsSite,
    'kim-hale/docs-site',
    4,
    '2026-10-12T10:00:00.000Z',
    issue(12, 'Document the CSV export'),
  ),
  ended(
    4,
    ids.project.billingJobs,
    'harbor-labs/billing-jobs',
    31,
    '2026-11-12T11:14:00.000Z',
    issue(64, 'Nightly payout report'),
  ),
];
/** invoicer-api run numbers by blocked sites case: 0, 2 and 150 sites, and a list that fails to load. */
export const blockedSitesRun = {
  none: 54,
  few: 55,
  many: 56,
  error: 57,
  // Runs with phases, added by the mock scenario `network-profiles` only (`blockedProfileRunFixtures`).
  phases: 200,
  both: 201,
  marks: 202,
  agentPaths: 203,
  beforeProfiles: 204,
} as const;

type Kind = BlockedSite['kind'];
const blockedIn = (profile: NetworkProfile, kind: Kind = 'site'): BlockedSiteProfile => ({ profile, kind });
/** The site's `kind` is the widest of its phases'. */
const phased = (host: string, ...profiles: BlockedSiteProfile[]): BlockedSite => ({
  host,
  kind: profiles.some((p) => p.kind === 'site') ? 'site' : 'path',
  profiles,
});
/** A site stored before profiles. */
const unphased = (host: string, kind: Kind): BlockedSite => ({ host, kind, profiles: [] });

/** The blocked sites of invoicer-api's runs, by run number, first blocked first. */
export const blockedSiteFixtures: Record<number, BlockedSite[]> = {
  [blockedSitesRun.few]: [unphased('example.com', 'path'), unphased('other.example.com', 'site')],
  [blockedSitesRun.many]: Array.from({ length: 150 }, (_, i) => unphased(`s${i + 1}.example.com`, 'site')),
  [blockedSitesRun.phases]: [
    phased('setup.example.com', blockedIn('setup')),
    phased('agent.example.com', blockedIn('agent')),
  ],
  [blockedSitesRun.both]: [phased('example.com', blockedIn('setup'), blockedIn('agent', 'path'))],
  [blockedSitesRun.marks]: [
    phased('a.example.com', blockedIn('setup', 'path'), blockedIn('agent')),
    phased('b.example.com', blockedIn('setup', 'path'), blockedIn('agent', 'path')),
    phased('c.example.com', blockedIn('setup'), blockedIn('agent')),
  ],
  [blockedSitesRun.agentPaths]: [phased('example.com', blockedIn('agent', 'path'))],
  [blockedSitesRun.beforeProfiles]: [unphased('old.example.com', 'site'), unphased('paths.example.com', 'path')],
};

/** The count each run carries; the failing list still says there is something to load. */
const blockedCountOf = (run: MockRun): number => {
  if (run.projectId !== ids.project.invoicerApi) return 0;
  return run.number === blockedSitesRun.error ? 1 : (blockedSiteFixtures[run.number]?.length ?? 0);
};

export const runFixtures: MockRun[] = runFixturesRaw
  .map(withPodTime)
  .map(withIdleDeadline)
  .map((run) => ({ ...run, blockedSiteCount: blockedCountOf(run) }));

/** The runs of the blocked sites cases with phases. Not in `runFixtures`, so its lists and counts stay. */
export const blockedProfileRunFixtures: RunDto[] = [
  blockedSitesRun.phases,
  blockedSitesRun.both,
  blockedSitesRun.marks,
  blockedSitesRun.agentPaths,
  blockedSitesRun.beforeProfiles,
].map((number) => {
  const run = ended(
    1,
    ids.project.invoicerApi,
    repoPath,
    number,
    '2026-11-12T11:00:00.000Z',
    issue(number, 'Cache the build dependencies'),
  );
  return withIdleDeadline(withPodTime({ ...run, blockedSiteCount: blockedCountOf(run) }));
});

/** The provider names a ref is drawn with (the provider's own words, never a hardcoded "PR"). */
export const refProviders = {
  github: { displayName: 'GitHub', changeRequestLabel: 'Pull request' },
  gitlab: { displayName: 'GitLab', changeRequestLabel: 'Merge request' },
  jira: { displayName: 'Jira', changeRequestLabel: 'Change request' },
  fakeBoard: { displayName: 'Fake Board', changeRequestLabel: 'Change request' },
} as const;

/** A run on a Jira ticket that opened a GitLab merge request: "/code-build on ACME-142 opened !48". */
export const mixedRunRefs = {
  ticketRef: 'ACME-142',
  ticketProvider: refProviders.jira,
  changeRequest: {
    ref: '!48',
    url: 'https://gitlab.example.com/acme/billing/-/merge_requests/48',
    provider: refProviders.gitlab,
  },
};

/** The same run after it created a second change request. */
export const twoChangeRequestRefs = {
  ...mixedRunRefs,
  moreChangeRequests: [
    {
      ref: '!49',
      url: 'https://gitlab.example.com/acme/billing/-/merge_requests/49',
      provider: refProviders.gitlab,
    },
  ],
};

/** The same run before it opened its change request. */
export const pendingRunRefs = { ...mixedRunRefs, changeRequest: null };

const gitlabMr5: Ticket = {
  kind: 'pr',
  number: 5,
  title: 'Fix the invoice export header',
  labels: [],
  href: 'https://gitlab.example.com/acme/billing/-/merge_requests/5',
  prState: 'open',
};

/** A group of runs started on a change request with no ticket behind it. */
export const changeRequestOnlyGroup = {
  ticket: gitlabMr5,
  runsUsed: 2,
  runsMax: 10,
  runs: [
    { ...runsById[60], id: 66, ticket: gitlabMr5, status: 'succeeded' as const },
    { ...runsById[57], id: 65, ticket: gitlabMr5, status: 'failed' as const },
  ],
};
