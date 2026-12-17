import type {
  ActivityCapability,
  ActivityItem,
  AgentActivity,
  RunActivitySummary,
  RunStatus,
} from '@agentdesk/contracts';
import type { ActivityGroupView, ActivityItemView, ActivitySource, RunActivityView } from '@/mocks/types';
import { clockOrDateTime } from './map';

/** What the run header chip draws: the lead word, the plain task text and where the task came from. */
export interface ChipView {
  lead: 'Working on' | 'Still on';
  text: string;
  source: ActivitySource;
}

function itemView(item: ActivityItem, now: Date, nameless?: string): ActivityItemView {
  return {
    id: item.id,
    text: item.text.trim() === '' && nameless !== undefined ? nameless : item.text,
    status: item.status,
    ...(item.startedAt !== null && { startedAt: clockOrDateTime(item.startedAt, now) }),
    ...(item.startedAt !== null &&
      !Number.isNaN(Date.parse(item.startedAt)) && { startedMs: Date.parse(item.startedAt) }),
    ...(item.endedAt !== null && { endedAt: clockOrDateTime(item.endedAt, now) }),
  };
}

/**
 * One group by its capability: `unsupported` is the provider's own statement ("Not reported by this provider"),
 * `unknown` is a run from before the feature ("No activity reported yet"), `reported` lists the items (an empty list
 * reads "None yet"). Agent text stays a plain string; the component renders it as a text node.
 */
function groupView(
  capability: ActivityCapability,
  items: ActivityItem[],
  now: Date,
  nameless?: (n: number) => string,
): ActivityGroupView {
  if (capability === 'unsupported') return { supported: false };
  if (capability === 'unknown') return { supported: false, legacy: true };
  return { supported: true, items: items.map((i, n) => itemView(i, now, nameless?.(n + 1))) };
}

/** The run page's activity as the screen draws it. `stale` is the stream's to set, never the GET's. */
export function mapActivity(dto: AgentActivity, now: Date): RunActivityView {
  const { capabilities } = dto;
  const subagents = groupView(capabilities.subagents, dto.subagents, now, (n) => `Subagent ${n}`);
  const background = groupView(capabilities.background, dto.background, now);
  return {
    state: 'ready',
    currentTask: dto.currentTask,
    // The same count as the API's run summary: running subagents and running background jobs.
    activeHelpers: [subagents, background].reduce(
      (n, g) => n + (g.supported ? g.items.filter((i) => i.status === 'running').length : 0),
      0,
    ),
    subagents,
    tasks: groupView(capabilities.tasks, dto.tasks, now),
    background,
    capReached: dto.capReached,
    stale: false,
  };
}

/**
 * Whether the side panel's "Current task" line shows: while the run runs, or while it is idle with an active helper
 * and a task that is not the observed action. An idle run with no helper keeps its tasks as history only.
 */
export function showsCurrentTask(status: RunStatus, activity: RunActivityView): boolean {
  if (activity.state !== 'ready') return false;
  if (status === 'running') return true;
  return status === 'idle' && activity.activeHelpers > 0 && activity.currentTask?.source !== 'observed';
}

/**
 * The header chip (BR-1 to BR-4, BR-25): "Working on" while the run runs, "Still on" while it is idle with an active
 * helper, nothing otherwise. The loaded activity wins over the run's summary, so a live change reaches the chip; until
 * it loads (or when it failed) the summary on the run paints the first frame.
 */
export function mapRunChip(
  run: { status: RunStatus; activity: RunActivitySummary | null },
  activity: RunActivityView | undefined,
): ChipView | null {
  const from = activity?.state === 'ready' ? activity : run.activity;
  if (from === null || from.currentTask === null) return null;
  const { text, source } = from.currentTask;
  if (run.status === 'running') return { lead: 'Working on', text, source };
  // The observed action shows only while the run runs; an idle run keeps a chip for its helpers only.
  if (run.status === 'idle' && from.activeHelpers > 0 && source !== 'observed')
    return { lead: 'Still on', text, source };
  return null;
}
