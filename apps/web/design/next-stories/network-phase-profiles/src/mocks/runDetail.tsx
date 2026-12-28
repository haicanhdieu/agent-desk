import type { RunBlockedSitesProps } from '../components/RunBlockedSites';
import { agentListId } from '@/mocks/dto/ids';
import { runsById, tickets } from '@/mocks/runs';
import { runRunningUsage, runSucceededUsage, usageBoardDetails } from '@/mocks/usageBoards';
import { runnerHref, runnerIds } from './runners';
import type { RunDetailData, RunDetailKey } from '@/mocks/types';

/** The Setup script tab of the run's runner (Large build), where the Runner fact and the setup-failed note go. */
const LARGE_BUILD_SCRIPT = runnerHref(runnerIds.largeBuild, 'script');

// Prototype boards: RunStarting, RunRunning, RunIdle, RunReconnect, RunSucceeded, RunFailed, RunTimedOut, RunCancelled.
// RunPaused and RunExpired are the pause and resume states (ADR 0108); they have no prototype board.
const GH = 'https://github.com/';
const RULE_BUILD = '/code-build on issues labelled user-story';
const RULE_REVIEW = '/code-review on pull requests';

/**
 * Run 60's final prompt (prototype board RunPrompt): the skill template, rendered for issue #142.
 */
const RUN_60_PROMPT = [
  'Use the skill "code-build" on issue #142 in harbor-labs/invoicer-api.',
  'Ticket: issue #142 in harbor-labs/invoicer-api. Read it and all its comments before you start, and read it again as you work, because it can change.',
  'Arguments from the user: use the existing CSV helper in src/export',
].join('\n');

const runningLifecycle = [
  { at: '14:05:10', text: 'Comment received, rule matched' },
  { at: '14:05:11', text: 'Starting' },
  { at: '14:05:19', text: 'Pod running' },
  { at: '14:05:27', text: 'Claude Code started' },
];

const runningChain: RunDetailData['chain'] = [
  {
    runId: 61,
    command: '/code-build',
    ticket: { kind: 'issue', number: 139 },
    note: 'This run',
    status: 'running',
    here: true,
  },
  {
    command: '/code-review',
    context: 'on the PR it opens',
    note: 'Starts when the agent posts the command',
    status: 'future',
  },
];

type BaseKey = Exclude<
  RunDetailKey,
  | 'RunRunningStop'
  | 'RunIdleEnding'
  | 'RunStoppedPodLost'
  | 'RunStoppedPodLostGaveUp'
  | 'RunStoppedPodLostGaveUpOnce'
  | 'RunStoppedCrashedGaveUp'
  | 'RunStoppedAutoResumeWaiting'
  | 'RunStoppedAutoResumeFailedGaveUp'
  | 'RunRunningAutoResume'
>;
const runDetailsBase: Record<BaseKey, RunDetailData> = {
  RunStarting: {
    // The Runs board lists run 63 as queued; the RunStarting board shows it once the slot is claimed.
    run: { ...runsById[63], status: 'starting', statusNote: undefined },
    elapsed: '0:24',
    rule: RULE_BUILD,
    triggerNote: 'comment',
    startedAt: '14:15:13',
    chain: [
      { runId: 63, command: '/code-build', note: 'This run', status: 'starting', here: true },
      {
        command: '/code-review',
        context: 'on the PR it opens',
        note: 'Starts when the agent posts the command',
        status: 'future',
      },
    ],
    startup: [
      { label: 'Queued', detail: 'Waited 3m 10s for a free slot', at: '14:12:03', state: 'done' },
      { label: 'Slot claimed, token and secret created', at: '14:15:13', state: 'done' },
      { label: 'Start comment posted on #151', at: '14:15:14', state: 'done' },
      { label: 'Pod scheduled on kind-worker2', at: '14:15:15', state: 'done' },
      {
        label: 'Cloning harbor-labs/invoicer-api at main',
        detail: 'In progress, 4 s so far',
        at: '14:15:19',
        state: 'active',
      },
      { label: 'Starting Claude Code in tmux', state: 'pending' },
      { label: 'Terminal attaches', state: 'pending' },
    ],
    connection: { state: 'none', label: 'No terminal yet' },
  },

  RunRunning: {
    run: runsById[61],
    usage: runRunningUsage,
    elapsed: '7:40',
    rule: RULE_BUILD,
    triggerNote: 'comment',
    startedAt: '14:05:12',
    chain: runningChain,
    lifecycle: runningLifecycle,
    time: { elapsed: '7:40', limit: '30 min', percent: 26 },
    connection: { state: 'live', label: 'Live, attached as kim-hale' },
    termSize: '132×44',
  },

  RunIdle: {
    run: runsById[62],
    elapsed: '4:51',
    rule: RULE_REVIEW,
    triggerNote: 'comment by run 60',
    startedAt: '14:09:07',
    chain: [
      {
        runId: 60,
        command: '/code-build',
        ticket: { kind: 'issue', number: 142 },
        note: 'Succeeded in 6m 12s, opened PR #148',
        status: 'succeeded',
        href: '/runs/60',
      },
      {
        runId: 62,
        command: '/code-review',
        ticket: { kind: 'pr', number: 148 },
        note: 'This run',
        status: 'idle',
        here: true,
      },
    ],
    idle: {
      since: '14:13:58',
      endsAt: '14:18:58',
      after: '5 min',
      slotNote: 'It holds 1 of 2 slots. Run 63 is queued behind it.',
    },
    connection: { state: 'live', label: 'Live, attached as kim-hale' },
    termSize: '132×44',
  },

  RunDone: {
    run: {
      ...runsById[62],
      status: 'done',
      statusNote: 'Done 3m ago. Ends after 5 min without activity',
    },
    elapsed: '4:51',
    rule: RULE_REVIEW,
    triggerNote: 'comment by run 60',
    startedAt: '14:09:07',
    chain: [
      {
        runId: 60,
        command: '/code-build',
        ticket: { kind: 'issue', number: 142 },
        note: 'Succeeded in 6m 12s, opened PR #148',
        status: 'succeeded',
        href: '/runs/60',
      },
      {
        runId: 62,
        command: '/code-review',
        ticket: { kind: 'pr', number: 148 },
        note: 'This run',
        status: 'done',
        here: true,
      },
    ],
    connection: { state: 'live', label: 'Live, attached as kim-hale' },
    termSize: '132×44',
  },

  RunReconnect: {
    // Collapsed side rail on the board ("Chain: 1 of 2"): same run as RunRunning, but the board's top bar shows elapsed 9:02.
    run: runsById[61],
    elapsed: '9:02',
    rule: RULE_BUILD,
    triggerNote: 'comment',
    startedAt: '14:05:12',
    chain: runningChain,
    connection: { state: 'reconnecting', label: 'Reconnecting, attempt 3' },
    termSize: '116×38',
  },

  RunSucceeded: {
    run: runsById[60],
    usage: runSucceededUsage,
    elapsed: '6m 12s',
    rule: RULE_BUILD,
    triggerNote: 'comment',
    startedAt: '14:02:32',
    endedAt: '14:08:44',
    finalPrompt: RUN_60_PROMPT,
    chain: [
      {
        runId: 60,
        command: '/code-build',
        ticket: { kind: 'issue', number: 142 },
        note: 'This run',
        status: 'succeeded',
        here: true,
      },
      {
        runId: 62,
        command: '/code-review',
        ticket: { kind: 'pr', number: 148 },
        note: 'Needs you',
        status: 'idle',
        href: '/runs/62',
      },
    ],
    pullRequest: {
      ticket: { kind: 'pr', number: 148, title: 'Export invoices as CSV', labels: [], href: GH },
      diffstat: '+214 −12',
    },
    connection: { state: 'ended', label: 'Ended, read-only, 1,208 lines' },
    endNote: {
      title: 'Succeeded in 6m 12s.',
      body: <>Finished by kim-hale at 14:08:44. The next run in this chain started from the agent&apos;s comment.</>,
      actions: [{ label: 'Go to run 62', href: '/runs/62', icon: 'chevron-right' }],
    },
  },

  RunFailed: {
    run: runsById[56],
    elapsed: '1m 10s',
    rule: RULE_REVIEW,
    triggerNote: 'comment by run 55',
    startedAt: '11:29:07',
    endedAt: '11:30:17, exit 1',
    chain: [
      {
        runId: 55,
        command: '/code-build',
        ticket: { kind: 'issue', number: 131 },
        note: 'Succeeded, opened PR #133',
        status: 'succeeded',
        href: '/runs/55',
      },
      {
        runId: 56,
        command: '/code-review',
        ticket: { kind: 'pr', number: 133 },
        note: 'This run',
        status: 'failed',
        here: true,
      },
      {
        runId: 57,
        command: '/code-review',
        ticket: { kind: 'pr', number: 133 },
        note: 'Re-issued by kim-hale, succeeded',
        status: 'succeeded',
        href: '/runs/57',
      },
    ],
    connection: { state: 'ended', label: 'Ended, read-only, 17 lines' },
    endNote: {
      title: 'Failed after 1m 10s: the Claude credential was rejected (401)',
      body: (
        <>
          Claude Code exited with code 1 before doing any work. Replace the credential, then comment the command again
          on the PR to start a new run.
        </>
      ),
      actions: [
        { label: 'Replace credential', href: `/desk/connections?edit=${agentListId(1)}`, icon: 'key' },
        { label: 'Copy /code-review', icon: 'copy' },
        { label: 'Open PR #133', href: GH, icon: 'external' },
      ],
    },
  },

  RunSetupFailed: {
    run: { ...runsById[56], id: 58, statusNote: 'Setup failed, exit 1', duration: '52s' },
    elapsed: '52s',
    rule: RULE_REVIEW,
    triggerNote: 'comment by run 55',
    startedAt: '11:41:59',
    endedAt: '11:42:51, setup failed',
    failureStage: 'setup',
    setup: { version: 5, note: 'failed, exit 1' },
    runner: { name: 'Large build' },
    chain: [
      {
        runId: 55,
        command: '/code-build',
        ticket: { kind: 'issue', number: 131 },
        note: 'Succeeded, opened PR #133',
        status: 'succeeded',
        href: '/runs/55',
      },
      {
        runId: 58,
        command: '/code-review',
        ticket: { kind: 'pr', number: 133 },
        note: 'This run',
        status: 'failed',
        here: true,
      },
      {
        runId: 59,
        command: '/code-review',
        ticket: { kind: 'pr', number: 133 },
        note: 'Re-issued by kim-hale, succeeded',
        status: 'succeeded',
        href: '/runs/59',
      },
    ],
    connection: { state: 'ended', label: 'Ended, read-only, 17 lines' },
    endNote: {
      title: 'Setup failed after 52s: the setup script exited with code 1',
      body: (
        <>
          The agent did not start. Setup version 5 could not restore packages. Fix the script and test it, then comment
          the command again on the PR.
        </>
      ),
      actions: [
        { label: 'Open runner Large build', href: LARGE_BUILD_SCRIPT, icon: 'terminal' },
        { label: 'Test version 5', href: LARGE_BUILD_SCRIPT, icon: 'play' },
        { label: 'Copy /code-review', icon: 'copy' },
        { label: 'Open PR #133', href: GH, icon: 'external' },
      ],
    },
  },

  RunTimedOut: {
    run: runsById[54],
    elapsed: '30:00',
    rule: '/code-e2e on any ticket',
    triggerNote: 'comment',
    startedAt: '10:02:04',
    endedAt: '10:32:04',
    chain: [
      {
        runId: 54,
        command: '/code-e2e',
        ticket: { kind: 'issue', number: 127 },
        note: 'This run, no handoff posted',
        status: 'timed_out',
        here: true,
      },
    ],
    time: { elapsed: '30:00', limit: '30 min', percent: 100 },
    connection: { state: 'ended', label: 'Ended, read-only, captured on stop' },
    endNote: {
      title: 'Timed out at the 30 min limit',
      body: (
        <>
          The agent was still running e2e tests. Nothing was pushed: branch{' '}
          <span className="mono">ad/127-flaky-pdf</span> exists only in the stopped pod. Raise the limit or split the
          skill, then comment <span className="mono">/code-e2e</span> again.
        </>
      ),
      actions: [
        { label: 'Change time limit', href: '/desk/agent?tab=limits', icon: 'clock' },
        { label: 'Copy /code-e2e', icon: 'copy' },
      ],
    },
  },

  RunCancelled: {
    run: runsById[52],
    elapsed: '7m 50s',
    rule: RULE_BUILD,
    triggerNote: 'comment',
    startedAt: '13:02:55',
    endedAt: '13:10:45',
    finalPrompt: null,
    chain: [
      {
        runId: 52,
        command: '/code-build',
        ticket: { kind: 'issue', number: 120 },
        note: 'This run',
        status: 'cancelled',
        here: true,
      },
    ],
    lifecycle: [
      { at: '13:02:55', text: 'Comment received, rule matched' },
      { at: '13:02:56', text: 'Starting' },
      { at: '13:03:06', text: 'Running' },
      { at: '13:10:41', text: 'Cancel requested by kim-hale' },
      { at: '13:10:45', text: 'Pod removed, run cancelled' },
    ],
    connection: { state: 'ended', label: 'Ended' },
    endNote: {
      title: 'Cancelled by kim-hale at 13:10:41.',
      body: <>The pod was removed 4 s later and a &quot;cancelled&quot; comment was posted on issue #120.</>,
      actions: [{ label: 'Branch ad/120-dark-mode on GitHub', href: GH, icon: 'branch' }],
    },
  },

  RunPaused: {
    run: { ...runsById[62], id: 64, status: 'paused', statusNote: 'Can be resumed for 5 days' },
    elapsed: '4:51',
    rule: RULE_REVIEW,
    triggerNote: 'comment by run 60',
    startedAt: '14:09:07',
    chain: [
      {
        runId: 64,
        command: '/code-review',
        ticket: { kind: 'pr', number: 148 },
        note: 'This run',
        status: 'paused',
        here: true,
      },
    ],
    lifecycle: [
      { at: '14:09:07', text: 'Comment received, rule matched' },
      { at: '14:13:58', text: 'Needs you' },
      { at: '14:18:58', text: 'Stopped after 5 min without activity; session saved' },
    ],
    agentNote: 'Should the export include voided invoices?',
    session: {
      state: 'paused',
      headline: 'Paused: waiting for your answer. Can be resumed for 5 days.',
      detail: 'Paused 12 min ago, after 5 min without activity',
    },
    connection: { state: 'ended', label: 'Paused' },
  },

  RunExpired: {
    run: {
      ...runsById[62],
      id: 66,
      status: 'expired',
      statusNote: 'The saved session was deleted',
      duration: '14m 53s',
    },
    elapsed: '14m 53s',
    rule: RULE_REVIEW,
    triggerNote: 'comment by run 60',
    startedAt: '14:09:07',
    endedAt: '14:24:00',
    chain: [
      {
        runId: 66,
        command: '/code-review',
        ticket: { kind: 'pr', number: 148 },
        note: 'This run',
        status: 'expired',
        here: true,
      },
    ],
    session: {
      state: 'expired',
      headline: 'Nobody resumed this run within 7 days. The saved session was deleted.',
    },
    connection: { state: 'ended', label: 'Ended' },
  },

  // Prototype boards RunStopped and RunSucceededFinished (stopped session resume).
  RunStopped: {
    run: { ...runsById[62], status: 'paused', statusNote: 'Stopped by you, can be resumed for 7 days' },
    elapsed: '4:51',
    rule: RULE_REVIEW,
    triggerNote: 'comment by run 60',
    startedAt: '14:09:07',
    pausedKeep: '7 days',
    chain: [
      {
        runId: 60,
        command: '/code-build',
        ticket: { kind: 'issue', number: 142 },
        note: 'Succeeded in 6m 12s, opened PR #148',
        status: 'succeeded',
        href: '/runs/60',
      },
      {
        runId: 62,
        command: '/code-review',
        ticket: { kind: 'pr', number: 148 },
        note: 'This run',
        status: 'paused',
        here: true,
      },
    ],
    session: {
      state: 'paused',
      stopped: true,
      headline: 'Stopped: can be resumed for 7 days.',
      detail: 'Stopped by you 2 min ago.',
    },
    connection: { state: 'ended', label: 'Paused, read-only' },
  },

  RunSucceededFinished: {
    run: { ...runsById[62], status: 'succeeded', statusNote: undefined, duration: '9m 03s' },
    elapsed: '9m 03s',
    rule: RULE_REVIEW,
    triggerNote: 'comment by run 60',
    startedAt: '14:09:07',
    endedAt: '14:18:10',
    chain: [
      {
        runId: 60,
        command: '/code-build',
        ticket: { kind: 'issue', number: 142 },
        note: 'Succeeded in 6m 12s, opened PR #148',
        status: 'succeeded',
        href: '/runs/60',
      },
      {
        runId: 62,
        command: '/code-review',
        ticket: { kind: 'pr', number: 148 },
        note: 'This run',
        status: 'succeeded',
        here: true,
      },
    ],
    connection: { state: 'ended', label: 'Ended, read-only' },
    endNote: {
      title: 'Succeeded in 9m 03s.',
      body: 'Finished. The session was deleted and cannot be resumed.',
      actions: [],
    },
  },
};

// Helpers for RunStoppedPodLost and the boards after it: a paused run after an unexpected pod end (automatic resume).
const podKilled = {
  headline: 'Paused: the pod was killed, most likely out of memory (exit code 137)',
  detail: 'Paused 2 min ago, the pod stopped unexpectedly (out of memory / evicted). Can be resumed for 6 days.',
};
const podStart = 'Resume failed: the pod could not start';
const gaveUp = (n: number) => `Tried to resume automatically ${n} ${n === 1 ? 'time' : 'times'}.`;
const pausedAfterCrash = (session: Omit<NonNullable<RunDetailData['session']>, 'state'>): RunDetailData => ({
  ...runDetailsBase.RunStopped,
  run: { ...runDetailsBase.RunStopped.run, statusNote: undefined },
  session: { state: 'paused', ...session },
});

// Prototype boards RunRunningStop and RunIdleEnding (Stop session): the running and idle boards with the keep time.
export const runDetails: Record<RunDetailKey, RunDetailData> = {
  ...runDetailsBase,
  // The two boards below are not redrawn with usage (design/parity-notes.md), so they show none.
  RunRunningStop: { ...runDetailsBase.RunRunning, usage: undefined, pausedKeep: '7 days' },
  RunIdleEnding: {
    ...runDetailsBase.RunIdle,
    pausedKeep: '7 days',
    pausing: true,
    connection: { state: 'none', label: 'Ending…' },
  },
  RunStoppedPodLost: pausedAfterCrash(podKilled),
  RunStoppedPodLostGaveUp: pausedAfterCrash({ ...podKilled, autoResumeGaveUp: gaveUp(5) }),
  RunStoppedPodLostGaveUpOnce: pausedAfterCrash({ ...podKilled, autoResumeGaveUp: gaveUp(1) }),
  RunStoppedCrashedGaveUp: pausedAfterCrash({
    headline: 'Paused: agent crashed (exit code 1)',
    detail: 'Paused 2 min ago, the agent crashed. Can be resumed for 6 days.',
    autoResumeGaveUp: gaveUp(5),
  }),
  RunStoppedAutoResumeWaiting: pausedAfterCrash({ ...podKilled, resumeFailure: podStart }),
  RunStoppedAutoResumeFailedGaveUp: pausedAfterCrash({
    ...podKilled,
    resumeFailure: podStart,
    autoResumeGaveUp: gaveUp(5),
  }),
  // Run 61 again after an automatic resume: the first try, 16 minutes in.
  RunRunningAutoResume: {
    ...runDetailsBase.RunRunning,
    usage: undefined,
    run: { ...runsById[61], duration: '16m 05s' },
    elapsed: '16:05',
    chain: runningChain.slice(0, 1),
    lifecycle: [
      { at: '14:05:19', text: 'Pod running' },
      { at: '14:05:27', text: 'Claude Code started' },
      {
        at: '14:18:41',
        text: 'The last session was killed (OOMKilled, exit 137, limit 3Gi). Resuming automatically, try 1 of 5.',
      },
      { at: '14:18:52', text: 'Pod running' },
      { at: '14:18:58', text: 'Session resumed' },
    ],
    time: { elapsed: '16:05', limit: '30 min', percent: 54 },
  },
};

// RunIdle on a merged PR: the run ticket, the PR chain step and the Pull request section all carry the live state.
const mergedPr = { ...tickets.pr148, prState: 'merged' } as const;
export const runDetailPrMerged: RunDetailData = {
  ...runDetailsBase.RunIdle,
  run: { ...runsById[62], ticket: mergedPr },
  chain: runDetailsBase.RunIdle.chain.map((c) =>
    c.ticket?.kind === 'pr' ? { ...c, ticket: { ...c.ticket, prState: 'merged' as const } } : c,
  ),
  pullRequest: {
    ticket: { kind: 'pr', number: 148, title: 'Export invoices as CSV', labels: [], href: GH, prState: 'merged' },
    diffstat: '+214 −12',
  },
};

/** The usage boards of Screens/Run detail: RunSucceeded or RunRunning with the usage each board draws. */
export const runUsageDetails = usageBoardDetails(runDetailsBase.RunSucceeded, runDetailsBase.RunRunning);

const setupFailed = runDetailsBase.RunSetupFailed;
const setupFailedNote = setupFailed.endNote;
const withoutRunnerActions = (labels: string[]) =>
  setupFailedNote && {
    ...setupFailedNote,
    actions: setupFailedNote.actions.filter((a) => !labels.includes(a.label)),
  };

/** Run detail with the Runner fact (Runners spec BR-37, BR-19, BR-50): the runner it started on, frozen at intake. */
export const runnerRunDetails = {
  /** The runner exists: the fact's name opens its Setup script tab. */
  linked: {
    ...runDetailsBase.RunSucceeded,
    runner: { name: 'Large build', size: '2 CPU, 4 GB' },
    setup: { version: 2 },
  },
  /** The run used no setup script: the name only. */
  noSetupScript: { ...runDetailsBase.RunSucceeded, runner: { name: 'Triage' }, setup: undefined },
  /** Failed in setup, and its runner was deleted since: the note keeps its text and offers no runner action. */
  setupFailedRunnerDeleted: {
    ...setupFailed,
    runner: { name: 'Old build box' },
    endNote: withoutRunnerActions(['Open runner Large build', 'Test version 5']),
  },
  /** Failed in setup before the upgrade (no runner recorded): the Setup fact, and "Open Runners" (the default runner). */
  setupFailedPreUpgrade: {
    ...setupFailed,
    runner: undefined,
    endNote: setupFailedNote && {
      ...setupFailedNote,
      actions: setupFailedNote.actions.map((a) =>
        a.label === 'Open runner Large build'
          ? { ...a, label: 'Open Runners', href: '/o/harbor-labs/p/invoicer-api/desk/runners?tab=script' }
          : a.label === 'Test version 5'
            ? { ...a, href: '/o/harbor-labs/p/invoicer-api/desk/runners?tab=script' }
            : a,
      ),
    },
  },
} satisfies Record<string, RunDetailData>;

/** The side panel links of a run whose runner still exists. */
export const runnerRunLinks = { runner: LARGE_BUILD_SCRIPT };

const noop = () => undefined;
const pages = { page: 1, pageSize: 20 as const, onPageChange: noop, onPageSizeChange: noop };
const blockedIn = (profile: 'setup' | 'agent', kind: 'host' | 'path' = 'host') => ({ profile, kind });
const siteRows = (from: number, n: number) =>
  Array.from({ length: n }, (_, i) => ({
    host: `mirror-${from + i}.example.net`,
    kind: 'host' as const,
    profiles: [blockedIn(i % 2 ? 'agent' : 'setup')],
  }));
const fewSites = [
  { host: 'telemetry.example.net', kind: 'host' as const, profiles: [blockedIn('agent')] },
  { host: 'example.com', kind: 'path' as const, profiles: [blockedIn('setup'), blockedIn('agent', 'path')] },
  { host: 'nuget.harbor.internal', kind: 'host' as const, profiles: [blockedIn('setup')] },
];

/** The Blocked sites section in each of its states. */
export const blockedSites = {
  few: { count: 3, state: { kind: 'ready', sites: fewSites }, pagination: pages },
  one: { count: 1, state: { kind: 'ready', sites: fewSites.slice(0, 1) }, pagination: pages },
  longName: {
    count: 1,
    state: {
      kind: 'ready',
      sites: [
        {
          host: 'a-very-long-build-cache-host-name.eu-central-1.artifacts.example.net',
          kind: 'path',
          profiles: [blockedIn('setup'), blockedIn('agent', 'path')],
        },
      ],
    },
    pagination: pages,
  },
  paged: { count: 150, state: { kind: 'ready', sites: siteRows(21, 20) }, pagination: { ...pages, page: 2 } },
  pageLoading: {
    count: 150,
    state: { kind: 'ready', sites: siteRows(21, 20) },
    pagination: { ...pages, page: 2, busy: true },
  },
  bothPhases: {
    count: 3,
    state: {
      kind: 'ready',
      sites: [
        { host: 'example.com', kind: 'path', profiles: [blockedIn('setup'), blockedIn('agent', 'path')] },
        { host: 'registry.example.org', kind: 'path', profiles: [blockedIn('setup', 'path'), blockedIn('agent')] },
        { host: 'telemetry.example.net', kind: 'host', profiles: [blockedIn('setup'), blockedIn('agent')] },
      ],
    },
    pagination: pages,
  },
  noPhase: {
    count: 2,
    state: {
      kind: 'ready',
      sites: [
        { host: 'telemetry.example.net', kind: 'host', profiles: [] },
        { host: 'example.com', kind: 'path', profiles: [] },
      ],
    },
    pagination: pages,
  },
  loading: { count: 3, state: { kind: 'loading' }, pagination: pages },
  error: { count: 3, state: { kind: 'error', requestId: 'req_01JF8R2N4Q' }, onRetry: noop, pagination: pages },
} satisfies Record<string, RunBlockedSitesProps>;
