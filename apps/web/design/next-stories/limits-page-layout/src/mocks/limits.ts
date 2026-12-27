import type { LimitsCardId, LimitsDraft, LimitsPaneProps } from '../components/LimitsPane';
import type { LimitsCapacityCardProps } from '../components/LimitsCapacityCard';
import type { DeskLimitsProps } from '../screens/DeskLimits';
import type { LimitValues } from '../screens/limitsWords';

const noop = () => undefined;

/** The product defaults. */
export const limitsEveryday: LimitValues = {
  maxRunsPerTicket: 5,
  timeoutSeconds: 86400,
  autoRequeue: false,
  idleEndSeconds: 300,
  autoResumeMax: 5,
  pausedKeepSeconds: 604800,
  doneKeepSeconds: 86400,
  keptDoneSessionsMax: 10,
};

export const limitsAllOff: LimitValues = {
  ...limitsEveryday,
  maxRunsPerTicket: 0,
  autoResumeMax: 0,
  doneKeepSeconds: 0,
  keptDoneSessionsMax: 0,
};

export const limitsOddValues: LimitValues = {
  ...limitsEveryday,
  maxRunsPerTicket: 1,
  timeoutSeconds: 5400,
  idleEndSeconds: 90,
  autoResumeMax: 1,
  pausedKeepSeconds: 86400,
  doneKeepSeconds: 43200,
  keptDoneSessionsMax: 0,
};

/** The product draws these from the request schema's own bounds. */
export const limitsRanges: LimitsPaneProps['ranges'] = {
  maxRunsPerTicket: '1 to 50',
  timeoutSeconds: '1 minute to 7 days',
  idleEndSeconds: '30 seconds to 10 minutes',
  autoResumeMax: '1 to 10',
  pausedKeepSeconds: '1 hour to 30 days',
  doneKeepSeconds: '1 minute to 7 days',
  keptDoneSessionsMax: '1 or more',
};

/** The defaults as the panes hold them; `done: false` has succeeded sessions switched off. */
export function limitsDraft({ done = true }: { done?: boolean } = {}): LimitsDraft {
  return {
    maxRunsPerTicket: { on: true, value: '5' },
    timeoutSeconds: { value: '24', unit: 'hours' },
    autoRequeue: false,
    idleEndSeconds: { value: '5', unit: 'minutes' },
    autoResumeMax: { on: true, value: '5' },
    pausedKeepSeconds: { value: '7', unit: 'days' },
    doneKeepSeconds: { on: done, value: '24', unit: 'hours' },
    keptDoneSessionsMax: { on: true, value: '10' },
  };
}

export function limitsPane(card: LimitsCardId, over: Partial<LimitsPaneProps> = {}): LimitsPaneProps {
  return {
    card,
    draft: limitsDraft(),
    ranges: limitsRanges,
    canSave: false,
    onChange: noop,
    onSave: noop,
    onClose: noop,
    ...over,
  };
}

const figures = (guaranteed: number, maximum: number, reserved: number | null) => ({
  guaranteed,
  maximum,
  reserved,
  borrowed: reserved === null ? null : Math.max(0, reserved - guaranteed),
  available: reserved === null ? null : Math.max(0, maximum - reserved),
});
const CORE = 1000;
const GB = 1024;
const usage = (cpu: number | null, memory: number | null) => ({
  cpu: figures(2 * CORE, 6 * CORE, cpu === null ? null : cpu * CORE),
  memory: figures(4 * GB, 12 * GB, memory === null ? null : memory * GB),
});

const CAPACITY = {
  ready: { state: 'ready', figures: usage(4, 8) },
  over: { state: 'ready', figures: usage(8, 16) },
  unknown: { state: 'ready', figures: usage(null, null) },
  loading: { state: 'loading', figures: null },
  error: { state: 'error', figures: null },
  empty: { state: 'empty', figures: null },
  unset: { state: 'unset', figures: null },
} as const;

export function limitsCapacity(kind: keyof typeof CAPACITY): LimitsCapacityCardProps {
  return { summary: { ...CAPACITY[kind], onRetry: noop } };
}

export function deskLimits(over: Partial<DeskLimitsProps> = {}): DeskLimitsProps {
  return { limits: limitsEveryday, capacity: limitsCapacity('ready'), onEdit: noop, ...over };
}
