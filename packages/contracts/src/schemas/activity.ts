import { z } from 'zod';
import { Timestamp } from './common';

/** Limits shared by the runner, the worker sink and the API. */
export const ACTIVITY_CAPS = { itemsPerKind: 100, textChars: 200, opsPerLine: 20, wireChars: 8000 } as const;

/** An item id as an agent reports it: opaque, ASCII, bounded. */
export const ACTIVITY_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export const ActivityKind = z.enum(['task', 'subagent', 'background', 'focus', 'action']);
export type ActivityKind = z.infer<typeof ActivityKind>;

export const ActivityStatus = z.enum(['running', 'completed', 'failed', 'cancelled']);
export type ActivityStatus = z.infer<typeof ActivityStatus>;

/** declared: the agent's own plan; delegated: its helpers; observed: what its last tool call did. */
export const ActivitySource = z.enum(['declared', 'delegated', 'observed']);
export type ActivitySource = z.infer<typeof ActivitySource>;

/** `unknown` is derived by the API when no state row exists; it is never stored. */
export const ActivityCapability = z.enum(['reported', 'unsupported', 'unknown']);
export type ActivityCapability = z.infer<typeof ActivityCapability>;

export const StoredCapability = z.enum(['reported', 'unsupported']);
export type StoredCapability = z.infer<typeof StoredCapability>;

const ActivityId = z.string().regex(ACTIVITY_ID_RE);

export const ActivityItem = z.object({
  id: ActivityId,
  text: z.string(),
  status: ActivityStatus,
  source: ActivitySource,
  startedAt: Timestamp.nullable(),
  endedAt: Timestamp.nullable(),
});
export type ActivityItem = z.infer<typeof ActivityItem>;

export const CurrentTask = z.object({ text: z.string(), source: ActivitySource });
export type CurrentTask = z.infer<typeof CurrentTask>;

/** What the run page shows; has no focus row (focus only feeds `currentTask`). */
export const AgentActivity = z.strictObject({
  currentTask: CurrentTask.nullable(),
  tasks: z.array(ActivityItem),
  subagents: z.array(ActivityItem),
  background: z.array(ActivityItem),
  capabilities: z.object({
    tasks: ActivityCapability,
    subagents: ActivityCapability,
    background: ActivityCapability,
  }),
  capReached: z.boolean(),
  rev: z.number().int().min(0),
});
export type AgentActivity = z.infer<typeof AgentActivity>;

export const ActivityOp = z.object({
  kind: ActivityKind,
  id: ActivityId,
  text: z.string().optional(),
  status: ActivityStatus,
  source: ActivitySource.optional(),
  seq: z.number().int().min(0),
  startedAt: Timestamp.optional(),
  endedAt: Timestamp.optional(),
});
export type ActivityOp = z.infer<typeof ActivityOp>;

/** The decoded JSON of an `agentdesk: activity <base64>` line. */
export const ActivityWireLine = z.object({
  v: z.literal(1),
  caps: z.object({ tasks: StoredCapability, subagents: StoredCapability, background: StoredCapability }).optional(),
  ops: z.array(ActivityOp).max(ACTIVITY_CAPS.opsPerLine),
});
export type ActivityWireLine = z.infer<typeof ActivityWireLine>;

/** The summary on a run: the current task and how many helpers are running. */
export const RunActivitySummary = z.object({
  currentTask: CurrentTask.nullable(),
  activeHelpers: z.number().int().min(0),
});
export type RunActivitySummary = z.infer<typeof RunActivitySummary>;

/** SSE `event: activity` frame. */
export const RunActivityEvent = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('snapshot'), activity: AgentActivity }),
  z.object({
    mode: z.literal('patch'),
    rev: z.number().int().min(0),
    items: z.array(ActivityItem.extend({ kind: z.enum(['task', 'subagent', 'background']) })),
    currentTask: CurrentTask.nullable(),
    capReached: z.boolean(),
    /** The run's capabilities at `rev`: a stream opened before the first report starts from `unknown`, and an item in an `unknown` group is not shown. */
    capabilities: AgentActivity.shape.capabilities.optional(),
  }),
]);
export type RunActivityEvent = z.infer<typeof RunActivityEvent>;
