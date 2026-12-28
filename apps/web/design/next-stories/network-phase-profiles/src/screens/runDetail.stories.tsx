import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, within } from 'storybook/test';
import {
  activityFixtures,
  autoResumedTerminal,
  blockedSites,
  runDetailPrMerged,
  runDetails,
  runnerRunDetails,
  runnerRunLinks,
  runUsageDetails,
  terminalByRun,
  transcriptFixtures,
  transcriptStateFixtures,
} from '../mocks';
import { mixedRunRefs, pendingRunRefs, twoChangeRequestRefs } from '@/mocks/dto/runs';
import { ProjectShellFrame, type ProjectShellFrameProps } from '@/screens/projectShellFrame';
import { RunDetail, type RunDetailProps } from './RunDetail';
import { RunTerminalArea, type RunTerminalAreaProps } from '@/screens/RunTerminalArea';
import styles from '@/screens/Screens.module.css';
import { viewport } from '@/screens/viewports';

// Artboards come from canvas.json: 1440x900 for all boards except RunReconnect (1280x800).
// The wrapper fixes the size; Storybook 10 ignores the viewport parameter.
const meta = {
  title: 'Next/network-phase-profiles/Screens/Run detail',
  component: RunDetail,
  parameters: { layout: 'fullscreen' },
  // A viewer who holds every run permission: the action buttons show only for the handlers given.
  args: {
    onCancel: () => undefined,
    onFinish: () => undefined,
    onResume: () => undefined,
    onStopOpen: () => undefined,
    onStop: () => undefined,
    onCloseSession: () => undefined,
  },
  // Inside the shell: the bar (org / project / Runs / Run N), the project menu and the page header. Run N comes from the story's run.
  render: (args) => (
    <ProjectShellFrame page="runs" fill crumbs={runCrumbs(args.data.run.id)}>
      <RunDetail {...args} />
    </ProjectShellFrame>
  ),
} satisfies Meta<typeof RunDetail>;
export default meta;
type Story = StoryObj<typeof meta>;

const artboard = (width: number, height: number): NonNullable<Story['decorators']> => [
  (S) => (
    <div style={{ width, height }}>
      <S />
    </div>
  ),
];

export const RunStarting: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunStarting, lines: terminalByRun[63] },
};
export const RunRunning: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunRunning, lines: terminalByRun[61], cancelConfirmOpen: true },
};
export const RunIdle: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunIdle, lines: terminalByRun[62] },
};
/** A viewer, or a member on someone else's run: the same run with no action buttons. */
export const RunIdleReadOnly: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: runDetails.RunIdle,
    lines: terminalByRun[62],
    onCancel: undefined,
    onFinish: undefined,
    onResume: undefined,
    onStopOpen: undefined,
    onStop: undefined,
    onCloseSession: undefined,
  },
};
export const RunReconnect: Story = {
  decorators: artboard(1280, 800),
  globals: viewport(1280, 800),
  args: { data: runDetails.RunReconnect, lines: terminalByRun[61], panelCollapsed: true },
};
export const RunSucceeded: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunSucceeded, lines: terminalByRun[60] },
};
/** A run on a Jira ticket that opened a GitLab merge request: the header reads "/code-build on ACME-142 opened !48" with an action for each. */
export const RunSucceededMixed: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: { ...runDetails.RunSucceeded, run: { ...runDetails.RunSucceeded.run, command: '/code-build' } },
    lines: terminalByRun[60],
    refs: mixedRunRefs,
  },
};
/** A run that created two change requests: both refs, with an action for each. */
export const RunTwoChangeRequests: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: { ...runDetails.RunSucceeded, run: { ...runDetails.RunSucceeded.run, command: '/code-build' } },
    lines: terminalByRun[60],
    refs: twoChangeRequestRefs,
  },
};
/** The same run before it opened its change request: one ref, the ticket action, and "No change request yet". */
export const RunChangeRequestNotOpened: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: { ...runDetails.RunSucceeded, run: { ...runDetails.RunSucceeded.run, command: '/code-build' } },
    lines: terminalByRun[60],
    refs: pendingRunRefs,
  },
};
/** Run 60 with its Prompt section open (prototype board RunPrompt). */
export const RunPrompt: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: { ...runDetails.RunSucceeded, promptOpen: true }, lines: terminalByRun[60] },
};
export const RunFailed: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunFailed, lines: terminalByRun[56] },
};

/** Run 63 queued: the board shows the capacity notice with the lines of the starting terminal under it. */
const queuedData = { ...runDetails.RunStarting, run: { ...runDetails.RunStarting.run, status: 'queued' as const } };
const waitingBoard = (waiting: NonNullable<RunDetailProps['waiting']>): Story => ({
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: queuedData, lines: terminalByRun[63], waiting },
});
const RUNNER = { cpuMillicores: 4000, memoryMiB: 16384 };

/** Waiting for room: the level that is full and the place in the queue. */
export const RunWaiting: Story = waitingBoard({ reason: 'org_full', position: 2, runSize: RUNNER });
/** The platform admin has set no limits for the organization yet. */
export const RunBlockedNoLimits: Story = waitingBoard({ reason: 'no_allocation_org', position: 1 });
/** The organization gave this project a maximum of 0. */
export const RunBlockedNoProjectLimits: Story = waitingBoard({ reason: 'no_allocation_project', position: 1 });
/** The operator has not set the platform total. */
export const RunBlockedPlatformUnset: Story = waitingBoard({ reason: 'pool_unset', position: 1 });
/** The credential broker is unhealthy: the run starts by itself once it is back. */
export const RunBlockedBrokerUnavailable: Story = waitingBoard({ reason: 'broker_unavailable', position: 1 });

/** Run 64 failed at admission: its runner size is above the project maximum (BR-17). The agent never started. */
export const RunFailedTooBig: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: {
      ...runDetails.RunFailed,
      run: { ...runDetails.RunFailed.run, id: 64, statusNote: undefined },
      endNote: {
        title: "Failed: run size is larger than this project's maximum",
        body: (
          <>
            This run needs 8 CPU and 32 GB, and the project maximum is 4 CPU and 16 GB. The agent did not start. Lower
            the runner size on the Limits tab, or ask an organization admin to raise the project maximum, then comment
            the command again. Error code: <span className="mono">run_exceeds_allocation</span>
          </>
        ),
        actions: [],
      },
    },
    lines: [],
  },
};
/** Failed in setup: the agent never started (prototype board RunSetupFailed). */
export const RunSetupFailed: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunSetupFailed, lines: terminalByRun[58], links: runnerRunLinks },
};
export const RunTimedOut: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunTimedOut, lines: terminalByRun[54] },
};
export const RunCancelled: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunCancelled },
};

/** Paused by the idle timer: how long it can be resumed, the agent note, Resume and Finish. */
export const RunPaused: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunPaused, lines: terminalByRun[62], onResume: () => {} },
};
/** A resume in flight: both buttons wait. */
export const RunPausedResuming: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunPaused, lines: terminalByRun[62], resuming: true },
};
/** The resume fell back: the error sits above the buttons and the run can be resumed again. */
export const RunResumeFailed: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: {
      ...runDetails.RunPaused,
      session: {
        ...runDetails.RunPaused.session,
        state: 'paused',
        resumeFailure: 'Resume failed: no saved session was found',
      },
    },
    lines: terminalByRun[62],
  },
};
/** Succeeded with its session kept: Reopen session until the kept time passes. */
export const RunSucceededKept: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: {
      ...runDetails.RunSucceeded,
      agentNote: 'Opened PR #148 with the CSV export and tests.',
      session: { state: 'kept', detail: 'Session kept until 13 Nov, 14:20' },
    },
    lines: terminalByRun[60],
    onResume: () => {},
  },
};
/** A reopened session of a succeeded run: the pill says so and Close session is the only action. */
export const RunReopened: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: { ...runDetails.RunDone, reopened: true },
    lines: terminalByRun[62],
    onCloseSession: () => {},
  },
};
/** The disk is gone: Reopen session is disabled with a tooltip and the tab reads Transcript (read-only). */
export const RunSucceededReopenUnavailable: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunSucceeded, lines: terminalByRun[60] },
};
/** Nobody resumed it in time: the saved session was deleted, no actions. */
export const RunExpired: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunExpired },
};

/** Stopped by you: the Stopped notice with Resume and Finish, and the saved Transcript, read-only. */
export const RunStopped: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: runDetails.RunStopped,
    transcript: { state: 'ready', items: transcriptFixtures.default, hasEarlier: true },
    onResume: () => {},
  },
};
/** A stopped run after Finish: succeeded, the session is gone, the Transcript stays. */
export const RunSucceededFinished: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: runDetails.RunSucceededFinished,
    transcript: {
      state: 'ready',
      items: transcriptFixtures.default.filter((i) => i.kind !== 'notice' && !i.truncated),
    },
  },
};

const readOnlyTranscript = { state: 'ready', items: transcriptFixtures.default, hasEarlier: true } as const;
const pausedAfterCrash = (key: keyof typeof runDetails): Story => ({
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails[key], transcript: readOnlyTranscript, onResume: () => {}, onFinish: () => {} },
});

/** Paused after the pod was killed: automatic resume is off or has not tried yet; no gave-up line. */
export const RunStoppedPodLost: Story = pausedAfterCrash('RunStoppedPodLost');
/** Automatic resume ran out of tries: the third line says so. */
export const RunStoppedPodLostGaveUp: Story = pausedAfterCrash('RunStoppedPodLostGaveUp');
/** Gave up after a single try ("1 time"). */
export const RunStoppedPodLostGaveUpOnce: Story = pausedAfterCrash('RunStoppedPodLostGaveUpOnce');
/** The agent crashed and the tries ran out. */
export const RunStoppedCrashedGaveUp: Story = pausedAfterCrash('RunStoppedCrashedGaveUp');
/** An automatic try could not start the pod: the error bar, and the next try is waiting. */
export const RunStoppedAutoResumeWaiting: Story = pausedAfterCrash('RunStoppedAutoResumeWaiting');
/** The last automatic try could not start the pod and the tries ran out. */
export const RunStoppedAutoResumeFailedGaveUp: Story = pausedAfterCrash('RunStoppedAutoResumeFailedGaveUp');
/** Running again after an automatic resume: the lifecycle lines and the note in the terminal. */
export const RunRunningAutoResume: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunRunningAutoResume, lines: autoResumedTerminal },
};

const stateCells: { caption: string; props: RunTerminalAreaProps }[] = [
  {
    caption: "Paused by the idle timer: today's notice, the Transcript below.",
    props: {
      data: runDetails.RunPaused,
      transcript: { state: 'ready', items: transcriptStateFixtures.pausedIdleTimer },
    },
  },
  {
    caption: "Failed: a short transcript starts at the run's prompt.",
    props: {
      data: runDetails.RunFailed,
      transcript: { state: 'ready', items: transcriptStateFixtures.failed },
    },
  },
  {
    caption: "Timed out: today's notice, the Transcript below.",
    props: {
      data: runDetails.RunTimedOut,
      transcript: { state: 'ready', items: transcriptStateFixtures.timedOut },
    },
  },
  {
    caption: 'Cancelled: the Transcript replaces \u201cNo scrollback was saved\u201d.',
    props: {
      data: runDetails.RunCancelled,
      transcript: { state: 'ready', items: transcriptStateFixtures.cancelled },
    },
  },
  {
    caption: 'Expired: the Transcript stays after the session is deleted.',
    props: {
      data: { ...runDetails.RunExpired, connection: { state: 'ended', label: 'Ended, read-only' } },
      transcript: { state: 'ready', items: transcriptStateFixtures.expired },
    },
  },
  {
    caption: 'Error: Retry loads it again; nothing starts a pod.',
    props: {
      data: runDetails.RunPaused,
      transcript: { state: 'error', items: [], requestId: '01JDK8Q3V2' },
    },
  },
  {
    caption: 'No entries (older run or image): saved terminal text, as today.',
    props: {
      data: { ...runDetails.RunPaused, connection: { state: 'ended', label: 'Paused, read-only, 412 lines' } },
      lines: terminalByRun[62],
    },
  },
  {
    caption: 'No entries and no saved text: the new empty state.',
    props: {
      data: { ...runDetails.RunFailed, connection: { state: 'ended', label: 'Ended' } },
      transcript: { state: 'ready', items: [] },
    },
  },
];

/** The Transcript in the other stopped and ended states, side by side. */
export const RunTranscriptStates: Story = {
  decorators: [
    (S) => (
      <div style={{ width: 1440, height: 740, display: 'flex', flexDirection: 'column' }}>
        <S />
      </div>
    ),
  ],
  globals: viewport(1440, 740),
  args: { data: runDetails.RunPaused },
  render: () => (
    <div className={styles.stateGrid}>
      {stateCells.map((c) => (
        <div key={c.caption} className={styles.stateCell}>
          <RunTerminalArea {...c.props} label={c.caption} />
          <div className={styles.stateCaption}>{c.caption}</div>
        </div>
      ))}
    </div>
  ),
};

/** Stop session pressed on a running run: the confirm names the paused keep time. */
export const RunRunningStop: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: runDetails.RunRunningStop,
    lines: terminalByRun[61],
    stopConfirmOpen: true,
    onStopClose: () => {},
    onStop: () => {},
  },
};
/** The session is ending after Stop session: Stop session is disabled and the Transcript is loading. */
export const RunIdleEnding: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunIdleEnding, transcript: { state: 'loading', items: [] } },
};
/** Finish is in flight on an idle run: Stop session waits with it. */
export const RunIdleActionPending: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunIdle, lines: terminalByRun[62], pendingNote: 'Finishing…' },
};

/** RunIdle on a merged PR: top bar, Ticket card, chain step and Pull request section are purple. */
export const RunPrMerged: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetailPrMerged, lines: terminalByRun[62] },
};
export const RunPrMergedCollapsed: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetailPrMerged, lines: terminalByRun[62], panelCollapsed: true },
};

/** Run 60 with the Usage section open: one model. */
export const RunSucceededUsage: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runUsageDetails.RunSucceededUsage, lines: terminalByRun[60] },
};
/** The Usage section collapsed to its header. */
export const RunSucceededUsageCollapsed: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runUsageDetails.RunSucceededUsageCollapsed, lines: terminalByRun[60] },
};
/** Usage open, the Models table collapsed. */
export const RunSucceededUsageModelsCollapsed: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runUsageDetails.RunSucceededUsageModelsCollapsed, lines: terminalByRun[60] },
};
/** Two priced models. */
export const RunSucceededUsageMultiModel: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runUsageDetails.RunSucceededUsageMultiModel, lines: terminalByRun[60] },
};
/** One model had no price when recorded: "at least" and the partial note; a long model name is cut. */
export const RunSucceededUsageUnpriced: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runUsageDetails.RunSucceededUsageUnpriced, lines: terminalByRun[60] },
};
/** Large totals with a partial note. */
export const RunSucceededUsagePartial: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runUsageDetails.RunSucceededUsagePartial, lines: terminalByRun[60] },
};
/** No model was priced: the cost is a dash. */
export const RunSucceededUsageNonePriced: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runUsageDetails.RunSucceededUsageNonePriced, lines: terminalByRun[60] },
};
/** The output line shows how many of its tokens were reasoning. */
export const RunSucceededUsageReasoning: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runUsageDetails.RunSucceededUsageReasoning, lines: terminalByRun[60] },
};
/** A run that used no tokens: zeros and ~$0.00. */
export const RunSucceededUsageZero: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runUsageDetails.RunSucceededUsageZero, lines: terminalByRun[60] },
};
/** No usage recorded for this run. */
export const RunSucceededUsageNone: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runUsageDetails.RunSucceededUsageNone, lines: terminalByRun[60] },
};
/** Prices recorded on different days: the note gives the range. */
export const RunSucceededUsagePriceRange: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runUsageDetails.RunSucceededUsagePriceRange, lines: terminalByRun[60] },
};
/** Run 61 running: usage so far. */
export const RunRunningUsage: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runUsageDetails.RunRunningUsage, lines: terminalByRun[61] },
};
/** Run 61 reconnecting: the cached usage stays on screen. */
export const RunRunningUsageReconnecting: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runUsageDetails.RunRunningUsageReconnecting, lines: terminalByRun[61] },
};

// The run page inside the shell: the shell draws the bar and the project menu; the page draws its header (title, facts
// and the run actions) over the terminal and the context panel. The confirms hang under their header buttons.
const runCrumbs = (n: number) => [{ label: 'Runs', href: '#runs' }, { label: `Run ${n}` }];
const shellRun = (
  data: (typeof runDetails)[keyof typeof runDetails],
  lines: React.ComponentProps<typeof RunDetail>['lines'],
  frame: Partial<ProjectShellFrameProps> = {},
  props: Partial<React.ComponentProps<typeof RunDetail>> = {},
) => (
  <ProjectShellFrame page="runs" crumbs={runCrumbs(data.run.id)} {...frame}>
    <RunDetail
      data={data}
      lines={lines}
      onCancel={() => undefined}
      onFinish={() => undefined}
      onStopOpen={() => undefined}
      onStop={() => undefined}
      onCancelClose={() => undefined}
      onStopClose={() => undefined}
      onTogglePanel={() => undefined}
      {...props}
    />
  </ProjectShellFrame>
);

export const RunIdle1024: Story = {
  name: 'Run needs you at 1024px',
  decorators: artboard(1024, 900),
  globals: viewport(1024, 900),
  args: { data: runDetails.RunIdle, lines: terminalByRun[62] },
  render: () => shellRun(runDetails.RunIdle, terminalByRun[62], { collapsed: true }),
};
export const RunIdleSideCollapsed: Story = {
  name: 'Run needs you, menu collapsed, actions in the page header',
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunIdle, lines: terminalByRun[62] },
  render: () => shellRun(runDetails.RunIdle, terminalByRun[62], { collapsed: true }),
};
export const RunIdleSideExpanded: Story = {
  name: 'Run needs you, menu expanded',
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunIdle, lines: terminalByRun[62] },
  render: () => shellRun(runDetails.RunIdle, terminalByRun[62]),
};
export const RunRunningSideMenu: Story = {
  name: 'Running, cancel confirm under the header button',
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunRunning, lines: terminalByRun[61] },
  render: () => shellRun(runDetails.RunRunning, terminalByRun[61], {}, { cancelConfirmOpen: true }),
};
export const RunRunningStopSideMenu: Story = {
  name: 'Running, stop confirm under the header button',
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runDetails.RunRunningStop, lines: terminalByRun[61] },
  render: () => shellRun(runDetails.RunRunningStop, terminalByRun[61], {}, { stopConfirmOpen: true }),
};

// BR-60, BR-65, BR-66: the run page at 390x844. The page header wraps (the run actions on their own row), the view
// switch swaps the terminal and the context panel, and the extra keys sit directly under a live terminal that accepts
// typing (`onKey` given). The shell frame is the real phone shell; the board's own drawn bar is not copied.
const phoneArtboard: NonNullable<Story['decorators']> = [
  (S) => (
    <div style={{ width: 390, height: 844 }}>
      <S />
    </div>
  ),
];
const phoneRun = (
  data: (typeof runDetails)[keyof typeof runDetails],
  lines: React.ComponentProps<typeof RunDetail>['lines'],
  props: Partial<React.ComponentProps<typeof RunDetail>> = {},
) => shellRun(data, lines, { height: 844, fill: true }, { ...props });
const openDetails = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
  await userEvent.click(within(canvasElement).getByRole('radio', { name: 'Details' }));
};
export const RunIdlePhone: Story = {
  name: 'Phone: needs you, with the extra keys',
  decorators: phoneArtboard,
  globals: viewport(390, 844),
  args: { data: runDetails.RunIdle, lines: terminalByRun[62] },
  render: () => phoneRun(runDetails.RunIdle, terminalByRun[62], { onKey: () => undefined }),
};
export const RunIdlePhoneDetails: Story = {
  name: 'Phone: needs you, Details view',
  decorators: phoneArtboard,
  globals: viewport(390, 844),
  args: { data: runDetails.RunIdle, lines: terminalByRun[62] },
  render: () => phoneRun(runDetails.RunIdle, terminalByRun[62], { onKey: () => undefined }),
  play: openDetails,
};
/** Connection lost: the overlay shows and the key row does not (no `onKey`). */
export const RunReconnectPhone: Story = {
  name: 'Phone: connection lost, no keys',
  decorators: phoneArtboard,
  globals: viewport(390, 844),
  args: { data: runDetails.RunReconnect, lines: terminalByRun[61] },
  render: () => phoneRun(runDetails.RunReconnect, terminalByRun[61]),
};
export const RunRunningPhoneCancelConfirm: Story = {
  name: 'Phone: running, cancel confirm full width',
  decorators: phoneArtboard,
  globals: viewport(390, 844),
  args: { data: runDetails.RunRunning, lines: terminalByRun[61] },
  render: () => phoneRun(runDetails.RunRunning, terminalByRun[61], { cancelConfirmOpen: true, onKey: () => undefined }),
};
/** Stopped: the saved Transcript, read-only, with no key row. */
export const RunStoppedPhone: Story = {
  name: 'Phone: stopped, transcript, no keys',
  decorators: phoneArtboard,
  globals: viewport(390, 844),
  args: { data: runDetails.RunStopped },
  render: () =>
    phoneRun(runDetails.RunStopped, undefined, {
      transcript: { state: 'ready', items: transcriptFixtures.default, hasEarlier: true },
      onResume: () => undefined,
    }),
};

// Run activity: the header chip and the side panel's Activity section.
const activityRun = (
  key: keyof typeof activityFixtures,
  base: 'RunRunning' | 'RunIdle' | 'RunSucceeded' = 'RunRunning',
): Story => ({
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: { ...runDetails[base], activity: activityFixtures[key] },
    lines: terminalByRun[base === 'RunIdle' ? 62 : 61],
  },
});
/** Running: a declared task in the chip, subagents, tasks and background in the panel. */
export const RunActivityRunning: Story = activityRun('running');
/** No declared task, subagents running: the chip says Delegated. */
export const RunActivityDelegated: Story = activityRun('delegated');
/** Nothing declared or delegated: the latest tool action, Observed. */
export const RunActivityObserved: Story = activityRun('observed');
export const RunActivityLoading: Story = activityRun('loading');
/** The Activity request failed: an error in the section only, the page is unaffected. */
export const RunActivityError: Story = activityRun('error');
export const RunActivityEmpty: Story = activityRun('empty');
export const RunActivityStale: Story = activityRun('stale');
export const RunActivityCapReached: Story = activityRun('capReached');
export const RunActivityLongText: Story = activityRun('longText');
/** A Codex run: Tasks and Background are "Not reported", subagents are "Subagent N", the goal is the chip. */
export const RunActivityCodex: Story = activityRun('codex');
/** A run that predates the feature: each group reads "No activity reported yet". */
export const RunActivityLegacy: Story = activityRun('legacy');
/** The main agent asked a question while a helper works: "Still on", with the paused-timer panel. */
export const RunActivityIdleWithHelper: Story = activityRun('idleWithHelper', 'RunIdle');
/** A finished run: no chip, items closed, history only. */
export const RunActivityFinished: Story = activityRun('finished', 'RunSucceeded');

/** BR-24: a run a schedule started: the header and the side panel say "Spawned by <name>" in place of a ticket, Triggered
 * by shows "Schedule · <owner>", and there is no ticket chain. */
const scheduledRun = {
  ...runDetails.RunSucceeded,
  rule: '',
  chain: [],
  run: {
    ...runDetails.RunSucceeded.run,
    command: '',
    skill: 'update-wiki',
    ticket: null,
    ruleName: 'Weekly wiki update',
    triggerSource: 'schedule' as const,
    triggeredBy: { login: 'Kim Hale', initials: 'KH' },
  },
};
export const RunScheduled: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: scheduledRun, lines: terminalByRun[60] },
};
/** BR-31: a Run now run: Spawned by <name>, Triggered by the person who pressed it. */
export const RunRunNow: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: { ...scheduledRun, run: { ...scheduledRun.run, triggerSource: undefined } },
    lines: terminalByRun[60],
  },
};

// Runners: the Runner fact "<name>, setup v<n>" replaces the Setup fact for runs that started after the upgrade.
/** The runner exists: its name opens that runner's Setup script tab (BR-37). */
export const RunRunnerFact: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runnerRunDetails.linked, links: runnerRunLinks },
};
/** The run used no setup script: the name only. */
export const RunRunnerNoSetupScript: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runnerRunDetails.noSetupScript, links: runnerRunLinks },
};
/** Failed in setup on a runner deleted since: the Runner fact unlinked, the end note keeps its text with no action (BR-19, BR-50). */
export const RunSetupFailedRunnerDeleted: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runnerRunDetails.setupFailedRunnerDeleted, lines: terminalByRun[58] },
};
/** Failed in setup before the upgrade (no runner recorded): today's Setup fact and "Open Runners" (BR-50). */
export const RunSetupFailedPreUpgrade: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: runnerRunDetails.setupFailedPreUpgrade, lines: terminalByRun[58] },
};

// The last minute before the idle time ends the live session: the live banner counts down and offers Keep session.
const counting = (
  data: (typeof runDetails)[keyof typeof runDetails],
  countdown: NonNullable<RunDetailProps['data']['countdown']> = { secondsLeft: 42, extensionsLeft: 2 },
  props: Partial<NonNullable<Story['args']>> = {},
): Story => ({
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data: { ...data, countdown }, lines: terminalByRun[62], onKeepSession: () => undefined, ...props },
});

export const RunIdleCountdown: Story = counting(runDetails.RunIdle);
/** Keep session is in flight. */
export const RunIdleCountdownKeeping: Story = counting(runDetails.RunIdle, undefined, { keepPending: true });
/** Kept twice in a row: only typing keeps the session now. */
export const RunIdleCountdownKeepUsedUp: Story = counting(runDetails.RunIdle, {
  secondsLeft: 42,
  extensionsLeft: 0,
});
/** The deadline passed and the server has not said it is ending yet. */
export const RunIdleCountdownZero: Story = counting(runDetails.RunIdle, { secondsLeft: 0, extensionsLeft: 1 });
/** A viewer sees the countdown without the button. */
export const RunIdleCountdownReadOnly: Story = counting(runDetails.RunIdle, undefined, {
  onKeepSession: undefined,
  onCancel: undefined,
  onFinish: undefined,
  onResume: undefined,
  onStopOpen: undefined,
  onStop: undefined,
  onCloseSession: undefined,
});
/** The stream is reconnecting: the countdown keeps the last deadline. */
export const RunIdleCountdownReconnecting: Story = counting(
  { ...runDetails.RunIdle, connection: runDetails.RunReconnect.connection },
  undefined,
  { reconnectOverlay: false },
);
export const RunDoneCountdown: Story = counting(runDetails.RunDone);
/** Done keep time 0: nothing is kept. */
export const RunDoneCountdownNothingKept: Story = counting(runDetails.RunDone, {
  secondsLeft: 42,
  extensionsLeft: 2,
  keepsNothing: true,
});
export const RunReopenedCountdown: Story = counting({ ...runDetails.RunDone, reopened: true });

const phoneCounting = { ...runDetails.RunIdle, countdown: { secondsLeft: 42, extensionsLeft: 2 } };
const phoneCountdown = () =>
  phoneRun(phoneCounting, terminalByRun[62], { onKey: () => undefined, onKeepSession: () => undefined });
export const RunIdleCountdownPhone: Story = {
  name: 'Phone: countdown',
  decorators: phoneArtboard,
  globals: viewport(390, 844),
  args: { data: phoneCounting, lines: terminalByRun[62] },
  render: phoneCountdown,
};
export const RunIdleCountdownPhoneDetails: Story = {
  name: 'Phone: countdown, Details view',
  decorators: phoneArtboard,
  globals: viewport(390, 844),
  args: { data: phoneCounting, lines: terminalByRun[62] },
  render: phoneCountdown,
  play: openDetails,
};

/** Paused at the run time limit: the headline says so, with the way to change the limit. */
export const RunPausedTimeLimit: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: {
      ...runDetails.RunPaused,
      agentNote: undefined,
      lifecycle: undefined,
      session: {
        state: 'paused',
        headline: 'Paused: reached the 30 min time limit. Can be resumed for 5 days.',
        detail: 'Paused 12 min ago, at the run time limit',
        timeLimitHref: '/desk/agent?tab=limits',
      },
    },
    lines: terminalByRun[62],
  },
};
/** Running past its limit with Auto requeue on and no run waiting: the limit reads as passed. */
export const RunRunningOverTimeLimit: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: {
      ...runDetails.RunRunning,
      elapsed: '41:12',
      time: { elapsed: '41:12', limit: '30 min', percent: 100, over: true },
    },
    lines: terminalByRun[61],
  },
};
/** Finish on a paused run: succeeded with the session kept, so it can be reopened. */
export const RunSucceededKeptAfterFinish: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: {
      ...runDetails.RunSucceededFinished,
      endNote: { title: 'Succeeded in 9m 03s.', body: 'Finished at 14:18:10.', actions: [] },
      session: { state: 'kept', detail: 'Session kept until 13 Nov, 14:20' },
    },
    lines: terminalByRun[62],
    onResume: () => undefined,
  },
};

// Network access: the Blocked sites section of the side panel, and a run whose network limit could not be set up.
const blocked = (
  sites: NonNullable<RunDetailProps['blockedSites']>,
  data: RunDetailProps['data'] = runDetails.RunRunning,
  lines: RunDetailProps['lines'] = terminalByRun[61],
): Story => ({
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: { data, lines, blockedSites: sites },
  // The section sits low in the panel: bring it into view.
  play: ({ canvasElement }) => {
    within(canvasElement).getByText('Blocked sites').scrollIntoView?.({ block: 'center' });
  },
});
export const RunBlockedSites: Story = blocked(blockedSites.few);
export const RunBlockedSitesCollapsed: Story = blocked({ ...blockedSites.few, defaultOpen: false });
export const RunBlockedSitesEnded: Story = blocked(blockedSites.few, runDetails.RunSucceeded, terminalByRun[60]);
export const RunBlockedSitesQueued: Story = blocked(blockedSites.few, queuedData, terminalByRun[63]);
export const RunBlockedSitesReconnecting: Story = blocked(blockedSites.few, runDetails.RunReconnect);
export const RunBlockedSitesPaged: Story = blocked(blockedSites.paged);
export const RunBlockedSitesPageLoading: Story = blocked(blockedSites.pageLoading);
export const RunBlockedSitesLoading: Story = blocked(blockedSites.loading);
export const RunBlockedSitesError: Story = blocked(blockedSites.error);

export const RunNetworkStartFailed: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: {
      ...runDetails.RunFailed,
      run: { ...runDetails.RunFailed.run, statusNote: undefined, duration: '3s' },
      elapsed: '3s',
      endNote: {
        title: 'Failed after 3s: the network limit could not be set up',
        body: 'The agent did not start.',
        actions: [{ label: 'Copy /code-review', icon: 'copy' }],
      },
    },
    lines: [],
  },
};
export const RunNetworkResumeFailed: Story = {
  decorators: artboard(1440, 900),
  globals: viewport(1440, 900),
  args: {
    data: {
      ...runDetails.RunPaused,
      session: {
        ...runDetails.RunPaused.session,
        state: 'paused',
        resumeFailure: 'Resume failed: the network limit could not be set up',
      },
    },
    lines: terminalByRun[62],
  },
};
