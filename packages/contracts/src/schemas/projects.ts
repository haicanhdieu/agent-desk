import { z } from 'zod';
import {
  ConnectionHealth,
  PollInterval,
  Provider,
  SetupStep,
  TicketKind,
  TriggerMode,
  WebhookNotReady,
} from '../enums';
import {
  AGENT_AUTO_RESUME_MAX_MAX,
  AGENT_AUTO_RESUME_MAX_MIN,
  AGENT_DONE_KEEP_SECONDS_MAX,
  AGENT_DONE_KEEP_SECONDS_MIN,
  AGENT_IDLE_END_MESSAGE,
  AGENT_IDLE_END_SECONDS_MAX,
  AGENT_IDLE_END_SECONDS_MIN,
  AGENT_PAUSED_KEEP_SECONDS_MAX,
  AGENT_PAUSED_KEEP_SECONDS_MIN,
  AGENT_TIMEOUT_SECONDS_MAX,
  AGENT_TIMEOUT_SECONDS_MIN,
} from './agents';
import { Id, Timestamp } from './common';
import { RunnerSizeSchema } from './resources';

export const ProjectDto = z.object({
  id: Id,
  name: z.string(),
  /** The repository path on its provider; null when the project has no repository. */
  repoPath: z.string().nullable(),
  /** The connected repository's home URL in a browser; null when the provider gave no safe URL. */
  repoUrl: z.string().url().nullable(),
  /** Provider-built URL prefix ending at the default branch's file path, to which a skill path is appended; null when unknown. */
  skillFileBaseUrl: z.string().url().nullable(),
  /** The repo's default branch as recorded when the project was created; null for projects that predate it. */
  defaultBranch: z.string().nullable(),
  /** Provider of the code connection that grants access to the repo; null when the connection is missing. */
  codeProvider: Provider.nullable(),
  /** The connection of the repository side; null when the project has no repository. */
  codeConnectionId: Id.nullable(),
  /** The connection of the board side; null when the project has no board. */
  boardConnectionId: Id.nullable(),
  /** Provider of the board connection; null when the connection is missing. */
  boardProvider: Provider.nullable(),
  /** The board's path on its provider (the repository path when the board is the code host's own). */
  boardPath: z.string().nullable(),
  /** The board's display name on its provider, readable with project:read; null when there is no board or it is unknown. */
  boardName: z.string().nullable(),
  codeHealth: ConnectionHealth,
  boardHealth: ConnectionHealth,
  /** Account name of the board connection; null when unknown. */
  boardAccountName: z.string().nullable(),
  /** Account name of the code connection; null when unknown. */
  codeAccountName: z.string().nullable(),
  /** Trigger mode of the board side. */
  triggerMode: TriggerMode,
  pollIntervalSeconds: PollInterval,
  /** Trigger mode of the code side. */
  codeTriggerMode: TriggerMode,
  codePollIntervalSeconds: PollInterval,
  /** Derived from the runner size and the effective maximum; null when no effective maximum is unlimited. */
  maxConcurrentRuns: z.number().int().nullable(),
  /** What one run reserves; null means the platform default. */
  runnerSize: RunnerSizeSchema.nullable(),
  /** What one run reserves when `runnerSize` is null: the platform default (the RUN_POD_* limits). */
  defaultRunnerSize: RunnerSizeSchema,
  maxRunsPerTicket: z.number().int(),
  timeoutSeconds: z.number().int(),
  pausedKeepSeconds: z.number().int(),
  doneKeepSeconds: z.number().int(),
  idleEndSeconds: z.number().int(),
  autoResumeMax: z.number().int(),
  /** Finished runs whose session is kept; 0 is unlimited. */
  keptDoneSessionsMax: z.number().int().min(0),
  /** Whether a run at its time limit gets more time, or requeues when another run waits for a pod. */
  autoRequeue: z.boolean(),
  setupStep: SetupStep,
  createdAt: Timestamp,
  counts: z.object({ needsYou: z.number().int(), running: z.number().int(), queued: z.number().int() }),
  lastRunAt: Timestamp.nullable(),
  /** The board connection was deleted (a person-method connection removed with the OAuth apps). */
  boardConnectionMissing: z.boolean().default(false),
  /** The code connection was deleted (a person-method connection removed with the OAuth apps). */
  codeConnectionMissing: z.boolean().default(false),
});
export type ProjectDto = z.infer<typeof ProjectDto>;

export const CreateProjectRequest = z.object({
  name: z.string().min(1).optional(),
  triggerMode: TriggerMode.optional(),
  pollIntervalSeconds: PollInterval.optional(),
  codeTriggerMode: TriggerMode.optional(),
  codePollIntervalSeconds: PollInterval.optional(),
});
export type CreateProjectRequest = z.infer<typeof CreateProjectRequest>;

const RUNS_PER_TICKET_MESSAGE = 'Runs per ticket must be a whole number from 0 to 50 (0 is unlimited)';

/** A project side: a connection of the project and a path on its provider. */
export const SideTarget = z.object({ connectionId: Id, path: z.string().min(1) });
export type SideTarget = z.infer<typeof SideTarget>;

/** The most finished sessions a project can be told to keep: what the integer column holds. */
export const PROJECT_KEPT_DONE_SESSIONS_MAX = 2_147_483_647;

export const UpdateProjectRequest = z.object({
  name: z.string().min(1).optional(),
  triggerMode: TriggerMode.optional(),
  pollIntervalSeconds: PollInterval.optional(),
  codeTriggerMode: TriggerMode.optional(),
  codePollIntervalSeconds: PollInterval.optional(),
  runnerSize: RunnerSizeSchema.optional(),
  maxRunsPerTicket: z
    .number()
    .int({ message: RUNS_PER_TICKET_MESSAGE })
    .min(0, { message: RUNS_PER_TICKET_MESSAGE })
    .max(50, { message: RUNS_PER_TICKET_MESSAGE })
    .optional(),
  timeoutSeconds: z
    .number()
    .int()
    .min(AGENT_TIMEOUT_SECONDS_MIN, { message: 'The run time limit must be at least 1 minute' })
    .max(AGENT_TIMEOUT_SECONDS_MAX, { message: 'The run time limit can be at most 7 days' })
    .optional(),
  pausedKeepSeconds: z
    .number()
    .int()
    .min(AGENT_PAUSED_KEEP_SECONDS_MIN, { message: 'A paused run must be kept between 1 hour and 30 days' })
    .max(AGENT_PAUSED_KEEP_SECONDS_MAX, { message: 'A paused run must be kept between 1 hour and 30 days' })
    .optional(),
  doneKeepSeconds: z
    .number()
    .int()
    .min(AGENT_DONE_KEEP_SECONDS_MIN, { message: "A finished run's session can be kept for at most 7 days" })
    .max(AGENT_DONE_KEEP_SECONDS_MAX, { message: "A finished run's session can be kept for at most 7 days" })
    .optional(),
  idleEndSeconds: z
    .number()
    .int({ message: AGENT_IDLE_END_MESSAGE })
    .min(AGENT_IDLE_END_SECONDS_MIN, { message: AGENT_IDLE_END_MESSAGE })
    .max(AGENT_IDLE_END_SECONDS_MAX, { message: AGENT_IDLE_END_MESSAGE })
    .optional(),
  autoResumeMax: z
    .number()
    .int()
    .min(AGENT_AUTO_RESUME_MAX_MIN, { message: 'Automatic resumes must be between 0 and 10' })
    .max(AGENT_AUTO_RESUME_MAX_MAX, { message: 'Automatic resumes must be between 0 and 10' })
    .optional(),
  keptDoneSessionsMax: z.number().int().min(0).max(PROJECT_KEPT_DONE_SESSIONS_MAX).optional(),
  autoRequeue: z.boolean().optional(),
  setupStep: SetupStep.optional(),
  /** Set, switch or (null) clear the repository side. */
  repository: SideTarget.nullable().optional(),
  /** Set, switch or (null) clear the board side. */
  board: SideTarget.nullable().optional(),
});
export type UpdateProjectRequest = z.infer<typeof UpdateProjectRequest>;

/** Machine code of the 400 for switching a side to Webhook on a connection whose webhook is not set up. */
export const WEBHOOK_NOT_CONFIGURED = 'webhook_not_configured';

export const WebhookReadyDto = z.object({ ready: z.boolean(), reason: WebhookNotReady.nullable() });
export type WebhookReadyDto = z.infer<typeof WebhookReadyDto>;

const SideWebhookDto = z.object({
  lastEventAt: Timestamp.nullable(),
  lastEventAction: z.string().nullable(),
  /**
   * Present when both sides use one webhook (one connection, and for per-repository hooks one repository): the newest
   * delivery of either side, which shows that the hook works for both. Left out until it has delivered.
   */
  sharedLastEventAt: Timestamp.optional(),
});
const SidePollingDto = z.object({
  intervalSeconds: PollInterval,
  lastCheckedAt: Timestamp.nullable(),
  lastError: z.string().nullable(),
  pausedReason: z.string().nullable(),
  nextPollAt: Timestamp.nullable(),
});

export const TriggerSideDto = z.object({
  mode: TriggerMode,
  modes: z.array(TriggerMode).min(1),
  /** Whether the side's connection can take Webhook now: its webhook is set up by hand. */
  webhookReady: WebhookReadyDto,
  webhook: SideWebhookDto.nullable(),
  polling: SidePollingDto.nullable(),
});
export type TriggerSideDto = z.infer<typeof TriggerSideDto>;

export const ProjectConnectionDto = z.object({
  mode: TriggerMode,
  modes: z.array(TriggerMode).min(1),
  /** Whether the side's connection can take Webhook now: its webhook is set up by hand. */
  webhookReady: WebhookReadyDto,
  webhook: SideWebhookDto.nullable(),
  polling: SidePollingDto.nullable(),
  /** The code side when it differs from the board side (own mode, health and counters); null when one side covers both. */
  code: TriggerSideDto.nullable(),
});
export type ProjectConnectionDto = z.infer<typeof ProjectConnectionDto>;

export const IgnoredEventDto = z.object({
  id: Id,
  receivedAt: Timestamp,
  ticketRef: z.string().nullable(),
  ticketKind: TicketKind.nullable(),
  command: z.string().nullable(),
  author: z.string().nullable(),
  outcome: z.string(),
  detail: z.string().nullable(),
  pendingTriggerId: Id.nullable(),
});
export type IgnoredEventDto = z.infer<typeof IgnoredEventDto>;
