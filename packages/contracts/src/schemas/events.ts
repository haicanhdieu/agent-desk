import { z } from 'zod';
import { PauseReason, RunStatus } from '../enums';
import { RunActivitySummary } from './activity';
import { AgentNote, WaitingOn } from './agent-state';
import { Id, Timestamp } from './common';
import { RunEventDto } from './runs';

/** SSE `event: status` on GET /api/runs/:id/events */
export const RunStatusEvent = z.object({
  runId: Id,
  number: z.number().int(),
  status: RunStatus,
  seq: z.number().int(),
  exitCode: z.number().int().nullable(),
  failureReason: z.string().nullable(),
  waitingOn: WaitingOn.nullable(),
  agentNote: AgentNote.nullable(),
  pausedAt: Timestamp.nullable(),
  sessionExpiresAt: Timestamp.nullable(),
  sessionEndingAt: Timestamp.nullable(),
  pauseReason: PauseReason.nullable(),
  reopenedAt: Timestamp.nullable(),
  idleEndsAt: Timestamp.nullable(),
  sessionExtensionsLeft: z.number().int().min(0).max(2),
  blockedSiteCount: z.number().int().min(0),
});
export type RunStatusEvent = z.infer<typeof RunStatusEvent>;

/** SSE `event: event` on GET /api/runs/:id/events */
export const RunEventMessage = RunEventDto;
export type RunEventMessage = z.infer<typeof RunEventMessage>;

/** SSE `event: run` on GET /api/projects/:id/events */
export const ProjectRunEvent = z.object({
  runId: Id,
  number: z.number().int(),
  status: RunStatus,
  seq: z.number().int(),
  agentNote: AgentNote.nullable(),
  activity: RunActivitySummary.nullable(),
  activityRev: z.number().int().min(0),
});
export type ProjectRunEvent = z.infer<typeof ProjectRunEvent>;
