import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, within } from 'storybook/test';
import { runDetails, terminalByRun, transcriptFixtures, transcriptStateFixtures } from '../mocks';
import { RunTerminalArea } from './RunTerminalArea';

const meta = {
  title: 'Next/idle-pod-release/Screens/RunTerminalArea',
  component: RunTerminalArea,
  parameters: { layout: 'fullscreen' },
  args: { onFinish: () => undefined, onResume: () => undefined },
  decorators: [
    (S) => (
      <div style={{ height: 520, display: 'flex', flexDirection: 'column' }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof RunTerminalArea>;
export default meta;
type Story = StoryObj<typeof meta>;

/** The agent declared the task done: Finish is offered, the terminal stays open. */
export const Done: Story = {
  args: {
    data: { ...runDetails.RunDone, agentNote: 'Opened PR #148 with the CSV export and tests.' },
    lines: terminalByRun[62],
  },
};

/** A viewer, or a member on someone else's run: the notice has no Finish button. */
export const DoneReadOnly: Story = {
  args: {
    data: { ...runDetails.RunDone, agentNote: 'Opened PR #148 with the CSV export and tests.' },
    lines: terminalByRun[62],
    onFinish: undefined,
    onResume: undefined,
  },
};

/** The agent asked a question: its note shows above the usual body. */
export const NeedsYouWithNote: Story = {
  args: {
    data: { ...runDetails.RunIdle, agentNote: 'Should the export include voided invoices?' },
    lines: terminalByRun[62],
  },
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByText('Or comment /reply <your answer> on the issue or pull request.'),
    ).toBeInTheDocument();
  },
};

const { RunPaused, RunExpired, RunIdle, RunStarting, RunSucceeded } = runDetails;
const pausedSession = (headline: string, detail: string) => ({ state: 'paused' as const, headline, detail });

/** The idle timer (or Finish) is ending the session: the terminal is closed and its last scrollback greyed, no socket is open, the page updates by itself. */
export const Pausing: Story = {
  args: {
    data: { ...RunIdle, pausing: true, connection: { state: 'none', label: 'Ending…' } },
    // The last scrollback, greyed.
    lines: terminalByRun[62],
  },
};

/** Nobody used the page for hours: the browser closed the terminal, so the run can pause. Reconnect attaches again. */
export const InactiveClosed: Story = {
  args: {
    data: { ...RunIdle, connection: { state: 'none', label: 'Closed for inactivity' } },
    lines: terminalByRun[62],
    inactiveBody:
      'Nobody used this page for 4 hours, so the terminal was closed and the run can pause when it is idle. The agent keeps working; tmux holds the session. Reconnect to attach to the terminal again.',
    onReconnect: () => {},
    onFinish: () => {},
  },
};

/** Paused by the idle timer: the usual headline and reason. */
export const PausedIdleTimeout: Story = {
  args: { data: RunPaused, lines: terminalByRun[62], onResume: () => {}, onFinish: () => {} },
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByText(
        'Or comment /reply <your answer> on the issue or pull request: that also resumes the run.',
      ),
    ).toBeInTheDocument();
  },
};

/** Paused because its pod stopped and the cluster gave no exit code (evicted, node lost, cluster unreachable). */
export const PausedPodLost: Story = {
  args: {
    data: {
      ...RunPaused,
      session: pausedSession(
        'Paused: the pod stopped unexpectedly',
        'Paused 12 min ago, the pod stopped unexpectedly (out of memory / evicted). Can be resumed for 5 days.',
      ),
    },
    lines: terminalByRun[62],
    onResume: () => {},
    onFinish: () => {},
  },
};

/** Paused because its pod was killed with exit code 137: the memory limit was hit. */
export const PausedPodOutOfMemory: Story = {
  args: {
    data: {
      ...RunPaused,
      session: pausedSession(
        'Paused: the pod was killed, most likely out of memory (exit code 137)',
        'Paused 12 min ago, the pod stopped unexpectedly (out of memory / evicted). Can be resumed for 5 days.',
      ),
    },
    lines: terminalByRun[62],
    onResume: () => {},
    onFinish: () => {},
  },
};

/** Paused because the agent crashed: the exit code is information from the runner's end line. */
export const PausedAgentCrashed: Story = {
  args: {
    data: {
      ...RunPaused,
      session: pausedSession(
        'Paused: agent crashed (exit code 137)',
        'Paused 12 min ago, the agent crashed. Can be resumed for 5 days.',
      ),
    },
    lines: terminalByRun[62],
    onResume: () => {},
    onFinish: () => {},
  },
};

/** A resumed run before its next turn: what was kept and what was lost, above the usual notice. */
export const Resumed: Story = {
  args: {
    data: {
      ...RunIdle,
      agentNote: 'Should the export include voided invoices?',
      resumed:
        'Resumed. The agent asked: Should the export include voided invoices?. Background tasks and sub-agents that were running when it paused were stopped.',
    },
    lines: terminalByRun[62],
  },
};

/** Nobody resumed it within the keep time. */
export const Expired: Story = { args: { data: RunExpired } };

/** Loading: a Resume is queued, waiting for a slot and a pod. */
export const Resuming: Story = {
  args: { data: { ...RunStarting, resuming: true } },
};

/** Error: a Resume queued behind the ending found nothing kept, so the run stayed succeeded. */
export const ResumeFailedNothingKept: Story = {
  args: {
    data: {
      ...RunSucceeded,
      session: { state: 'none', resumeFailure: 'Resume failed: nothing was kept to resume from' },
    },
    lines: terminalByRun[60],
  },
};

const { RunStopped, RunFailed, RunCancelled } = runDetails;
const ready = (items: (typeof transcriptFixtures)['default']) => ({ state: 'ready' as const, items });

/** The session is ending: the Transcript is loading under Session ending…. */
export const TranscriptPausing: Story = {
  args: {
    data: { ...RunIdle, pausing: true, connection: { state: 'none', label: 'Ending…' } },
    transcript: { state: 'loading', items: [] },
  },
};
/** Paused by the idle timer, with the saved Transcript. */
export const TranscriptPausedIdleTimeout: Story = {
  args: {
    data: { ...RunPaused, connection: { state: 'ended', label: 'Paused, read-only' } },
    transcript: ready(transcriptStateFixtures.pausedIdleTimer),
    onResume: () => {},
    onFinish: () => {},
  },
};
/** A person stopped the session: the Stopped notice, Resume and Finish, and the saved Transcript. */
export const TranscriptStopped: Story = {
  args: {
    data: RunStopped,
    transcript: { ...ready(transcriptFixtures.default), hasEarlier: true },
    onResume: () => {},
    onFinish: () => {},
  },
};
export const TranscriptFailed: Story = {
  args: {
    data: { ...RunFailed, connection: { state: 'ended', label: 'Ended, read-only' } },
    transcript: ready(transcriptStateFixtures.failed),
  },
};
/** The Transcript replaces the cancelled run's "No scrollback was saved" placeholder. */
export const TranscriptCancelled: Story = {
  args: {
    data: { ...RunCancelled, connection: { state: 'ended', label: 'Ended, read-only' } },
    transcript: ready(transcriptStateFixtures.cancelled),
  },
};
export const TranscriptExpired: Story = {
  args: {
    data: { ...RunExpired, connection: { state: 'ended', label: 'Ended, read-only' } },
    transcript: ready(transcriptStateFixtures.expired),
  },
};
/** Error: the Transcript could not be loaded; Retry loads it again and starts no pod. */
export const TranscriptError: Story = {
  args: {
    data: RunPaused,
    transcript: { state: 'error', items: [], requestId: '01JDK8Q3V2' },
    onResume: () => {},
    onFinish: () => {},
  },
};
/** Empty: no conversation was saved for this run. */
export const TranscriptEmpty: Story = {
  args: {
    data: { ...RunFailed, connection: { state: 'ended', label: 'Ended' } },
    transcript: ready([]),
  },
};
/** No entries (an older run or image): the saved terminal text, as before. */
export const ScrollbackFallback: Story = {
  args: {
    data: { ...RunPaused, connection: { state: 'ended', label: 'Paused, read-only, 412 lines' } },
    lines: terminalByRun[62],
    onResume: () => {},
    onFinish: () => {},
  },
};
