import type { ActivityItemView, RunActivityView } from './types';

type Ready = Extract<RunActivityView, { state: 'ready' }>;

const task = (id: string, text: string, status: ActivityItemView['status'], startedAt: string, endedAt?: string): ActivityItemView => ({
  id,
  text,
  status,
  startedAt,
  endedAt,
});

const base: Ready = {
  state: 'ready',
  currentTask: { text: 'Add the CSV export endpoint', source: 'declared' },
  activeHelpers: 1,
  subagents: {
    supported: true,
    items: [
      task('sa-1', 'Review the billing migration', 'running', '14:06'),
      task('sa-2', 'Check the invoice totals', 'completed', '14:04', '14:08'),
      task('sa-3', 'Find the existing export helpers', 'failed', '14:03', '14:05'),
    ],
  },
  tasks: {
    supported: true,
    items: [
      task('t-1', 'Read the billing page', 'completed', '14:02', '14:03'),
      task('t-2', 'Add the CSV export endpoint', 'running', '14:03'),
      task('t-3', 'Write the tests', 'running', '14:09'),
    ],
  },
  background: {
    supported: true,
    items: [task('bg-1', 'Run the billing test suite', 'running', '14:10')],
  },
  capReached: false,
  stale: false,
};

/** Every fixture is the plain view the mapper gives the screen: what the DTO says, nothing derived by the web. */
export const activityFixtures = {
  running: base,
  loading: { state: 'loading' } as RunActivityView,
  error: { state: 'error', message: 'The server did not answer.', requestId: 'req_7f3a91' } as RunActivityView,
  /** A supported provider that has reported nothing yet. */
  empty: {
    ...base,
    currentTask: null,
    activeHelpers: 0,
    subagents: { supported: true, items: [] },
    tasks: { supported: true, items: [] },
    background: { supported: true, items: [] },
  } as RunActivityView,
  /** A run that predates the feature, or a provider that reports nothing: every kind unsupported. */
  allUnsupported: {
    ...base,
    currentTask: null,
    activeHelpers: 0,
    subagents: { supported: false },
    tasks: { supported: false },
    background: { supported: false },
  } as RunActivityView,
  /** A run from before the feature: each group reads "No activity reported yet". */
  legacy: {
    ...base,
    currentTask: null,
    activeHelpers: 0,
    subagents: { supported: false, legacy: true },
    tasks: { supported: false, legacy: true },
    background: { supported: false, legacy: true },
  } as RunActivityView,
  /** Tasks list unsupported, the others reported (partial capabilities). */
  tasksUnsupported: { ...base, tasks: { supported: false } } as RunActivityView,
  delegated: { ...base, currentTask: { text: 'Review the billing migration, Check the invoice totals', source: 'delegated' } } as RunActivityView,
  observed: {
    ...base,
    activeHelpers: 0,
    currentTask: { text: 'Edit src/billing/export.ts', source: 'observed' },
    subagents: { supported: true, items: [] },
    tasks: { supported: true, items: [] },
    background: { supported: true, items: [] },
  } as RunActivityView,
  stale: { ...base, stale: true } as RunActivityView,
  capReached: { ...base, capReached: true } as RunActivityView,
  /** A finished run: items closed, no current task. */
  finished: {
    ...base,
    currentTask: null,
    activeHelpers: 0,
    subagents: {
      supported: true,
      items: [
        task('sa-1', 'Review the billing migration', 'completed', '14:06', '14:11'),
        task('sa-2', 'Check the invoice totals', 'cancelled', '14:04', '14:08'),
      ],
    },
    tasks: { supported: true, items: [task('t-1', 'Add the CSV export endpoint', 'completed', '14:03', '14:12')] },
    background: { supported: true, items: [task('bg-1', 'Run the billing test suite', 'completed', '14:10', '14:12')] },
  } as RunActivityView,
  longText: {
    ...base,
    currentTask: {
      text: 'Rewrite every invoice export path so that the CSV, the PDF and the e-mailed statement all read the same totals from one place and agree',
      source: 'declared',
    },
    subagents: {
      supported: true,
      items: [
        task(
          'sa-1',
          'Review the billing migration for every table that stores a total, a tax line or a rounding rule and list each one…',
          'running',
          '14:06',
        ),
      ],
    },
  } as RunActivityView,
  /** Codex: no plan and no background jobs; subagents have no names. */
  codex: {
    ...base,
    currentTask: { text: 'Make the invoice export a CSV', source: 'declared' },
    subagents: {
      supported: true,
      items: [
        task('c-1', 'Subagent 1', 'running', '14:06'),
        task('c-2', 'Subagent 2', 'completed', '14:04', '14:08'),
      ],
    },
    tasks: { supported: false },
    background: { supported: false },
  } as RunActivityView,
  /** Idle run, the main agent stopped, one helper still works. */
  idleWithHelper: {
    ...base,
    currentTask: { text: 'Review the billing migration', source: 'delegated' },
    activeHelpers: 1,
  } as RunActivityView,
} satisfies Record<string, RunActivityView>;
