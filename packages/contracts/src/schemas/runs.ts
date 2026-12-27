import { z } from 'zod';
import {
  PauseReason,
  Provider,
  ProviderId,
  RuleKind,
  RunListFilter,
  RunStatus,
  RuleTriggerType,
  TicketKind,
  TicketSide,
  TriggerSource,
} from '../enums';
import { RunActivitySummary } from './activity';
import { AgentNote, WaitingOn } from './agent-state';
import { AgentEffort } from './agents';
import { Id, Timestamp } from './common';
import { PageQuery, pageOf } from './page';
import { RunnerSizeSchema, WaitReasonSchema } from './resources';
import { RunUsageDetail, RunUsageSummary } from './usage';

export const TicketDto = z.object({
  ref: z.string(),
  kind: TicketKind,
  title: z.string(),
  url: z.string(),
  labels: z.array(z.object({ name: z.string(), color: z.string() })),
});
export type TicketDto = z.infer<typeof TicketDto>;

/** The command trigger snapshot frozen on a run (the jsonb of `runs.trigger_config`; no `type` key). */
export const CommandRunTriggerConfig = z.strictObject({ command: z.string(), args: z.string().optional() });
export type CommandRunTriggerConfig = z.infer<typeof CommandRunTriggerConfig>;

/** The schedule trigger snapshot frozen on a run; `scheduledFor` is absent for Run now. */
export const ScheduleRunTriggerConfig = z.strictObject({
  cron: z.string(),
  timeZone: z.string(),
  scheduledFor: z
    .string()
    .regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
    .optional(),
});
export type ScheduleRunTriggerConfig = z.infer<typeof ScheduleRunTriggerConfig>;

export const RunTriggerConfig = z.discriminatedUnion('type', [
  CommandRunTriggerConfig.extend({ type: z.literal('command') }),
  ScheduleRunTriggerConfig.extend({ type: z.literal('schedule') }),
]);
export type RunTriggerConfig = z.infer<typeof RunTriggerConfig>;

/** Reads a stored run's `trigger_type` and `trigger_config`; throws a ZodError on a bad row. */
export function parseRunTriggerConfig(type: string, config: unknown): RunTriggerConfig {
  const body = typeof config === 'object' && config !== null && !Array.isArray(config) ? config : {};
  return RunTriggerConfig.parse({ ...body, type });
}

/** The two columns to write for a run's trigger snapshot. */
export function runTriggerConfigColumns(t: RunTriggerConfig): {
  triggerType: RuleTriggerType;
  triggerConfig: CommandRunTriggerConfig | ScheduleRunTriggerConfig;
} {
  if (t.type === 'command') {
    return {
      triggerType: 'command',
      triggerConfig: t.args === undefined ? { command: t.command } : { command: t.command, args: t.args },
    };
  }
  return {
    triggerType: 'schedule',
    triggerConfig:
      t.scheduledFor === undefined
        ? { cron: t.cron, timeZone: t.timeZone }
        : { cron: t.cron, timeZone: t.timeZone, scheduledFor: t.scheduledFor },
  };
}

/** A fire time as stored in `scheduledFor`: UTC, whole seconds. */
export function toScheduledFor(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export const FailureStage = z.enum(['setup', 'agent']);
export type FailureStage = z.infer<typeof FailureStage>;

/** Why a run failed, as a code a screen can act on; null when none applies. Extensible. */
export const FailureCode = z.enum(['no_credential', 'run_exceeds_allocation', 'plugin_disabled']);
export type FailureCode = z.infer<typeof FailureCode>;

/** A change request a run created, as its provider gives the ref (https URL only). */
const ChangeRequestLink = z.object({
  ref: z.string().min(1),
  url: z
    .string()
    .url()
    .refine((u) => u.startsWith('https://'), 'must be an https URL'),
  provider: Provider,
});

export const RunDto = z.object({
  id: Id,
  number: z.number().int(),
  projectId: Id,
  ruleId: Id.nullable(),
  /** The command that started the run, read from its trigger config; null for a run a schedule or Run now started. */
  command: z.string().nullable(),
  /** The spawner's name frozen on the run; null for a run no spawner started. */
  ruleName: z.string().nullable(),
  ruleKind: RuleKind,
  skillName: z.string().nullable(),
  prompt: z.string().nullable(),
  finalPrompt: z.string().nullable(),
  /** `id` and `provider` are the run's agent; null when the agent row is gone. */
  agent: z.object({ id: Id.nullable(), name: z.string(), model: z.string(), provider: ProviderId.nullable() }),
  /** The reasoning effort frozen on the run when it was routed; null when the rule set none. */
  effort: AgentEffort.nullable(),
  /** The ticket the run works on; null for a run a spawner started on a schedule or by Run now. */
  ticket: TicketDto.nullable(),
  args: z.string().nullable(),
  status: RunStatus,
  triggerSource: TriggerSource,
  triggeredBy: z.string().nullable(),
  /** Agent Desk user who owns the run (an id only, never an email); null for runs from before ownership. */
  ownerUserId: z.string().nullable(),
  queuedAt: Timestamp,
  startedAt: Timestamp.nullable(),
  finishedAt: Timestamp.nullable(),
  exitCode: z.number().int().nullable(),
  failureReason: z.string().nullable(),
  /** Phase that failed; null when the run did not fail or the phase is unknown. */
  failureStage: FailureStage.nullable(),
  /** Structured failure kind (`no_credential`: the agent had no credential at start); null when none applies. */
  failureCode: FailureCode.nullable(),
  /** Setup script version the run used; null when the project had no script. */
  setupScriptVersion: z.number().int().nullable(),
  /** The runner the run used (id null once deleted; name frozen at queue time); size is what the run was given (set at queue time, replaced by the size reserved at start), null only for a run from before the size was recorded. Null for a run from before runners. */
  runner: z.strictObject({ id: Id.nullable(), name: z.string(), size: RunnerSizeSchema.nullable() }).nullable(),
  /** Runs at once at the size of the runner the run used (its current size; the default runner's once it is deleted); null for a run from before runners. */
  runnerMaxConcurrentRuns: z.number().int().nullable(),
  costUsd: z.number().nullable(),
  /** The run time limit: the value the run started with (the project's until then, and for older runs). */
  timeoutSeconds: z.number().int(),
  /** How long an idle run waits unattended before it pauses: the value the run started with (the project's until then). */
  idleEndSeconds: z.number().int(),
  /** The agent's paused keep time: how long a paused or stopped run can be resumed. */
  pausedKeepSeconds: z.number().int(),
  idleSince: Timestamp.nullable(),
  /** When the run pauses or ends for lack of activity; null while the idle time is not counting. */
  idleEndsAt: Timestamp.nullable(),
  /** "Keep session" uses left in a row. */
  sessionExtensionsLeft: z.number().int().min(0).max(2),
  /** Set while the run is Running only because background work is pending. */
  waitingOn: WaitingOn.nullable(),
  /** Latest one-line note from the agent, if any. */
  agentNote: AgentNote.nullable(),
  /** What the agent is working on and how many helpers run; null when it reported nothing. */
  activity: RunActivitySummary.nullable(),
  /** When the idle timer last stopped the pod; null otherwise. */
  pausedAt: Timestamp.nullable(),
  /** When the run's live pod started; null while no pod is up. The live "Last run" time counts from here. */
  podStartedAt: Timestamp.nullable(),
  /** Seconds the run's stopped pods were up, summed; the live pod is not in it, nor is any time between pods. */
  podSeconds: z.number().int().min(0),
  /** Seconds the most recent stopped pod was up. */
  lastPodSeconds: z.number().int().min(0),
  /** While a session is kept (paused or succeeded), when it is deleted; null otherwise. */
  sessionExpiresAt: Timestamp.nullable(),
  /** When the live session is scheduled to end; null when none is. */
  sessionEndingAt: Timestamp.nullable(),
  /** Why the run is paused; null when it is not paused (or paused before this was recorded). */
  pauseReason: PauseReason.nullable(),
  /** While a person has the session of a succeeded run reopened; null otherwise. The result stays succeeded (ADR 0108). */
  reopenedAt: Timestamp.nullable(),
  /** Token usage and estimated cost; null when the run recorded none. */
  usage: RunUsageDetail.nullable(),
  /** Why a queued run waits or is blocked; null when it is not waiting for capacity. */
  waitReason: WaitReasonSchema.nullable(),
  /** 1 + older queued runs in the same project while the run is queued; null otherwise. */
  queuePosition: z.number().int().min(1).nullable(),
  /** Which of the project's connections the ticket came from. */
  ticketSide: TicketSide,
  /** The provider of the connection the ticket came from (the board's or the code host's, by `ticketSide`). */
  ticketProvider: Provider,
  /** The first change request the run created; null when it created none. */
  changeRequest: ChangeRequestLink.nullable(),
  /** Every change request the run created, in the order they were stored (not always the order created). */
  changeRequests: z.array(ChangeRequestLink),
  /** Sites the run's network limit blocked, counted once each. */
  blockedSiteCount: z.number().int().min(0),
});
export type RunDto = z.infer<typeof RunDto>;

/** Another ticket of a run's merged group (ADR-0106): the lead issue, or a PR led by that issue. */
export const LinkedTicketDto = z.object({
  ref: z.string(),
  kind: TicketKind,
  title: z.string(),
  url: z.string(),
  labels: TicketDto.shape.labels,
  /** Which side the ticket is on: a ref is only unique within a side. */
  ticketSide: TicketSide,
  /** Runs this ticket has had in the project, all statuses. */
  ticketRunCount: z.number().int().min(1),
});
export type LinkedTicketDto = z.infer<typeof LinkedTicketDto>;

/** A run in a list: the detail shape without what only run detail shows (the prompt texts, up to ~4 KB each, and the blocked sites). */
export const RunListItem = RunDto.omit({ prompt: true, finalPrompt: true, usage: true, blockedSiteCount: true }).extend(
  {
    /** Usage totals without the per-model split. */
    usage: RunUsageSummary.nullable(),
    /** Runs this ticket has had in the project, all statuses. */
    ticketRunCount: z.number().int().min(1),
    /** The other tickets of this run's merged group: the lead issue first, then PRs by ref (digits in natural order); [] when none. */
    linkedTickets: z.array(LinkedTicketDto),
  },
);
export type RunListItem = z.infer<typeof RunListItem>;

const count = z.number().int().min(0);

export const RunStatsQuery = z.object({ since: Timestamp });
export type RunStatsQuery = z.infer<typeof RunStatsQuery>;

/** The Run list's numbers, served by the API so they do not depend on how many runs a page holds. */
export const RunStatsDto = z.object({
  counts: z.object({ needs_you: count, active: count, queued: count, ended: count, all: count, ignored: count }),
  today: z.object({ total: count, failed: count }),
  idleRun: RunListItem.nullable(),
  nextQueuedNumber: z.number().int().nullable(),
  /** The project's CPU and RAM (in use of the lower of the project and org maximums; pool figures never appear) and, per enabled spawner, how many more runs fit at its runner's size, bounded by the room at the project, org and pool. */
  capacity: z.object({
    cpuMillicores: z.object({ used: count, total: count }),
    memoryMiB: z.object({ used: count, total: count }),
    free: z.array(z.object({ id: Id, name: z.string(), count })),
  }),
});
export type RunStatsDto = z.infer<typeof RunStatsDto>;

/** Longest search text the Run list accepts. */
export const RUN_SEARCH_MAX = 200;

// Strict: the retired `cursor` and `limit` parameters are a 400, not silently ignored.
export const RunListQuery = PageQuery.extend({
  filter: RunListFilter.optional(),
  /** Exact ticket ref as its provider gives it (`#12`, `FB-12`): the runs on that one ticket. ANDed with `q`. */
  ticket: z.string().optional(),
  /** Free-text search over the run's identifying fields and its (linked) tickets; matched on the server. */
  q: z.string().trim().max(RUN_SEARCH_MAX).optional(),
}).strict();
export type RunListQuery = z.infer<typeof RunListQuery>;

export const RunListResponse = pageOf(RunListItem);
export type RunListResponse = z.infer<typeof RunListResponse>;

export const RunEventDto = z.object({
  seq: z.number().int(),
  ts: Timestamp,
  type: z.enum(['lifecycle', 'status', 'scrollback', 'comment']),
  payload: z.record(z.string(), z.unknown()),
});
export type RunEventDto = z.infer<typeof RunEventDto>;

export const RunLogResponse = z.object({ items: z.array(RunEventDto) });
export type RunLogResponse = z.infer<typeof RunLogResponse>;
