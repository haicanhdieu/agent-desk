import { z } from 'zod';

export const RunStatus = z.enum([
  'queued',
  'starting',
  'running',
  'idle',
  'done',
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'paused',
  'expired',
]);
export type RunStatus = z.infer<typeof RunStatus>;

export const FINAL_RUN_STATUSES = [
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'expired',
] as const satisfies readonly RunStatus[];
export const ACTIVE_RUN_STATUSES = ['starting', 'running', 'idle', 'done'] as const satisfies readonly RunStatus[];
/** Statuses a person may Finish (needs you, the agent declared done, or paused). */
export const FINISHABLE_RUN_STATUSES = ['idle', 'done', 'paused'] as const satisfies readonly RunStatus[];
/** Statuses whose live session a person may stop (with no session end under way). */
export const STOPPABLE_RUN_STATUSES = ['running', 'idle', 'done'] as const satisfies readonly RunStatus[];

/** Why a run is paused: the idle timer stopped the pod, the pod was lost or crashed, or a person stopped the session. */
export const PauseReason = z.enum(['idle_timeout', 'pod_lost', 'agent_crashed', 'stopped']);
export type PauseReason = z.infer<typeof PauseReason>;

/** How a reopened session was closed: a person, the idle timer, a crashed pod or agent, or the time limit (ADR 0032). */
export const SessionClosedHow = z.enum(['person', 'idle', 'crash', 'time_limit']);
export type SessionClosedHow = z.infer<typeof SessionClosedHow>;

export const TriggerMode = z.enum(['webhook', 'polling']);
export type TriggerMode = z.infer<typeof TriggerMode>;

export const POLL_INTERVALS = [300, 600, 900, 1800] as const;
export const PollInterval = z.union([z.literal(300), z.literal(600), z.literal(900), z.literal(1800)]);
export type PollInterval = z.infer<typeof PollInterval>;

export const WebhookRegistrationStatus = z.enum(['registered', 'failed', 'skipped', 'not_applicable', 'pending']);
export type WebhookRegistrationStatus = z.infer<typeof WebhookRegistrationStatus>;

export const WebhookReason = z.enum([
  'no_permission',
  'key_not_deployment',
  'secret_missing',
  'deployment_not_ready',
  'reauth',
  'unavailable',
  'rate_limited',
  'not_found',
  'conflict',
]);
export type WebhookReason = z.infer<typeof WebhookReason>;

export const WebhookDelivery = z.enum(['per_target', 'app_level', 'none']);
export type WebhookDelivery = z.infer<typeof WebhookDelivery>;

/** A provider plugin id: lowercase, starts with a letter, 2 to 32 characters of letters, digits and dashes. */
export const Provider = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/);
export type Provider = z.infer<typeof Provider>;
export const ProviderId = Provider;
export type ProviderId = Provider;

/** Whether a connection works, needs a person to reconnect it, or its provider is not installed or reachable. */
export const ConnectionHealth = z.enum(['working', 'needs_reconnect', 'unavailable']);
export type ConnectionHealth = z.infer<typeof ConnectionHealth>;

/** Which side of a project a ticket came from: the board connection or the code connection. */
export const TicketSide = z.enum(['board', 'code']);
export type TicketSide = z.infer<typeof TicketSide>;

export const TicketKind = z.enum(['issue', 'pr']);
export type TicketKind = z.infer<typeof TicketKind>;

export const RuleKind = z.enum(['skill', 'prompt']);
export type RuleKind = z.infer<typeof RuleKind>;

export const RuleTarget = z.enum(['issue', 'pr', 'any']);
export type RuleTarget = z.infer<typeof RuleTarget>;

export const TriggerSource = z.enum(['webhook', 'polling', 'manual']);
export type TriggerSource = z.infer<typeof TriggerSource>;

export const SetupStep = z.enum(['agent', 'setup', 'skills', 'rules', 'ready']);
export type SetupStep = z.infer<typeof SetupStep>;

export const RunListFilter = z.enum(['needs_you', 'active', 'queued', 'ended', 'all']);
export type RunListFilter = z.infer<typeof RunListFilter>;

export const AgentKind = z.enum(['claude', 'codex', 'opencode']);
export type AgentKind = z.infer<typeof AgentKind>;

export const CredentialType = z.enum(['oauth_token', 'api_key', 'auth_json']);
export type CredentialType = z.infer<typeof CredentialType>;

export const PrState = z.enum(['open', 'draft', 'merged', 'closed']);
export type PrState = z.infer<typeof PrState>;

export const OrgStatus = z.enum(['active', 'suspended']);
export type OrgStatus = z.infer<typeof OrgStatus>;
