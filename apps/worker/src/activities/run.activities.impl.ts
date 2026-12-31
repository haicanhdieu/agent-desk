import { freshSignIn, refreshAgentSignInFile, signInPlan } from './agent-signin-refresh.activity';
import { log } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  DEFAULT_SCHEDULE_PROMPT_TEMPLATE,
  DEFAULT_TICKET_PROMPT_TEMPLATE,
  CredentialType,
  ProviderId,
  RunStatus,
  TicketKind,
  parseRunTriggerConfig,
  toAgentNote,
  type AgentState,
  type AllocationLimits,
  type ResourceVector,
  NetworkProfile,
  type RunnerNetworkAccess,
  type RunnerNetworkProfiles,
} from '@agentdesk/contracts';
import {
  BROKER_CA_KEY,
  BROKER_PROXY_URL_KEY,
  BUILTIN_AGENT_PACKAGES,
  agentPluginConfig,
  type AgentPluginConfig,
  createAgentRegistry,
  createRunCa,
  compileGrant,
  grantHosts,
  grantSecretName,
  hashProxyKey,
  isPlaceholder,
  newCollectKey,
  newPlaceholder,
  newProxyKey,
  PodAccessInvalidError,
  parsePodAccess,
  refusesUnverifiedSignIn,
  withAdvisoryLock,
  END_COMMAND,
  END_REASONS,
  ProjectEnvClashError,
  EXEC_NOT_FOUND,
  IDLE_END_SECONDS,
  REPO_URL_KEY,
  SIGNAL,
  WORKSPACE_TOKEN_KEY,
  TMUX_KILL,
  buildPrompt,
  classifyKubeError,
  collects,
  collectsChangeRequests,
  promptSourceOf,
  buildRunJob,
  credentialMatchesAddress,
  type WorkflowStarter,
  credentialSecretName,
  parseCredentialSecret,
  parseLogLine,
  launchLineOrigin,
  redact,
  runJobName,
  runLabels,
  runPodConfigFrom,
  effectiveRunnerSize,
  runRunner,
  poolFromConfig,
  loadRunAuthorSources,
  resolveRunAuthor,
  resumeNoteText,
  usablePodReason,
  runVolumeName,
  ConnectionUnavailableError,
  ProviderReauthRequiredError,
  type AgentRegistry,
  type BoundCode,
  type BoundConnection,
  type Grant,
  type GrantReader,
  type GrantWriter,
  type PluginAvailability,
  type PluginHost,
  type ResumeNoteInput,
  type Clock,
  type EndReason,
  type LogLineKind,
  type BrokerInput,
  type Config,
  type KubeGateway,
  type SecretStore,
  MIN_SECRET_LENGTH,
  NETWORK_POLICY_KEY,
  ROOM_FAILED_EXIT_CODE,
  alwaysReachable,
  fitsSecret,
  lockedContainers,
  networkPolicyOf,
  networkProfilesOfRunner,
  type ContainerProfiles,
} from '@agentdesk/core';
import {
  agents,
  connections,
  notifyRunStatus,
  organization,
  platformOrgAllocations,
  projects,
  resourceAllocations,
  runEvents,
  runs,
  setupScriptVersions,
  withOrg,
  type Db,
  type Tx,
} from '@agentdesk/db';
import { alias } from 'drizzle-orm/pg-core';
import { createAuthorizedByWriter, type AuthorizedByWriter } from './authorized-by';
import { gatewayAccessOf, loadProjectEnv, refuseForbiddenExposed, setupOnlyKey } from './project-env';
import { ERROR_MESSAGE_MAX, guarded, oneLine, safeError, secretValues, sleep } from './activity-utils';
import {
  clusterRefused,
  followPodLog,
  noteRefreshedSecret,
  createSecretAccumulator,
  outputBudget,
  storeLineEvent as storeLineEventIn,
  type FollowPass,
  type LineEventTable,
} from './follow-core';
import {
  TOKEN_REFRESH_RETRY_SECONDS,
  nextRefreshDelaySeconds,
  type RunStartPlan,
  type TokenRefreshPlan,
} from '../workflows/token-refresh';
import { followBlockedSites, runBlockedSiteSink } from './blocked-sites';
import { storeCommentClaims, type CommentClaimDeps } from './comment-claims';
import type { CommentCollector } from './comment-collector';
import { createReportedLinks, isHttpsLink, storeRunChangeRequests, type ChangeRequestRow } from './run-change-requests';
import { appendRunEvent, currentSeq } from './run-events';
import { setRunStatusTx } from './run-status.activity';
import { createSessionActivities } from './session.activity';
import { createTranscriptSink } from './transcript-store';
import { createUsageSink } from './usage-store';
import { createActivitySink } from './activity-store';
import {
  NETWORK_LIMIT_REASON,
  NETWORK_LIMIT_REFUSED,
  type CommentKind,
  type FinishDetails,
  type FollowPodLogsResult,
  type RunActivities,
  type RunContext,
} from './run.activities';

/** The run status a protocol state maps to. */
function mapAgentState(state: AgentState): { status: 'running' | 'idle' | 'done'; waitingOn: 'background' | null } {
  switch (state) {
    case 'working':
      return { status: 'running', waitingOn: null };
    case 'waiting':
      return { status: 'running', waitingOn: 'background' };
    case 'needs_input':
      return { status: 'idle', waitingOn: null };
    case 'done':
      return { status: 'done', waitingOn: null };
  }
}

/** Sends a signal to `run-{runId}`; a closed or missing workflow is not an error (activities may outlive it). */
export interface RunSignaller {
  signalRun(runId: string, signal: string, arg?: string): Promise<void>;
}

export type RunActivityConfig = Pick<
  Config,
  | 'RUNNER_IMAGE'
  | 'BOT_NAME'
  | 'BOT_EMAIL'
  | 'RUN_SETUP_TIMEOUT_SECONDS'
  | 'PUBLIC_ORIGIN'
  | 'RUN_RECONNECT_WINDOW_SECONDS'
  | 'RUN_POD_CPU_REQUEST'
  | 'RUN_POD_CPU_LIMIT'
  | 'RUN_POD_MEMORY_REQUEST'
  | 'RUN_POD_MEMORY_LIMIT'
  | 'RUN_POD_EPHEMERAL_STORAGE_LIMIT'
  | 'RUN_POD_WORKSPACE_SIZE_LIMIT'
  | 'RUN_POD_NODE_SELECTOR'
  | 'RUN_POD_TOLERATIONS'
  | 'RUN_POD_RUNTIME_CLASS'
  | 'RUN_POD_USER_NAMESPACE'
  | 'NODE_ENV'
  | 'RUN_ALLOW_UNVERIFIED_SIGNIN'
  | 'RUN_CREDENTIAL_BROKER'
  | 'BROKER_PROXY_URL'
  | 'BROKER_COLLECT_URL'
  | 'RUN_EGRESS_ALLOW_CIDRS'
  | 'RUN_VOLUME_STORAGE_CLASS'
  | 'RUN_IDLE_END_SECONDS'
  | 'RUN_ENDING_DEADLINE_SECONDS'
  | 'RUN_LEASE_TTL_SECONDS'
  | 'RESOURCE_POOL_CPU_MILLICORES'
  | 'RESOURCE_POOL_MEMORY_MIB'
  | keyof AgentPluginConfig
>;

export interface RunActivityTiming {
  /** Pod Pending limit (2 min). */
  pendingLimitMs?: number;
  /** Poll interval while waiting for the pod / its exit code. */
  pollMs?: number;
  /** followPodLogs heartbeat interval (10 s). */
  heartbeatMs?: number;
  /** How long a buffered transcript entry waits for the next log line before it is stored (250 ms). */
  transcriptFlushMs?: number;
  /** Pause between two reads of the broker's comment ids (5 s). */
  collectMs?: number;
  /** How long the cluster may stay unreachable before the follower gives up (default: `RUN_RECONNECT_WINDOW_SECONDS`). */
  reconnectWindowMs?: number;
}

export interface RunActivityDeps {
  db: Db;
  kube: KubeGateway;
  /** The connections' plugins: the code part mints, clones and finds change requests; the board part comments. */
  host: PluginHost;
  secrets: SecretStore;
  signaller: RunSignaller;
  clock: Clock;
  config: RunActivityConfig;
  timing?: RunActivityTiming;
  /** The installed agent plugins; every built-in one when unset. */
  agents?: AgentRegistry;
  /**
   * Whether a plugin is enabled for an org. A new run start asks it for the pinned agent's plugin; a resume does not.
   * Required: a worker with no check fails every new run closed.
   */
  availability: PluginAvailability;
  /**
   * Starts a run's workflow when a posted comment claim settles a held bot command. Without it the claim is stored and
   * the held command waits for the sweep.
   */
  starter?: WorkflowStarter;
  /**
   * The credential broker's grant store (ADR 0107): where a run's real credentials live while the pod holds
   * placeholders. Needed when `RUN_CREDENTIAL_BROKER` is on; a run with no grant behaves as before.
   */
  grants?: GrantWriter;
  /** Reads grants back, for redaction and the token refresh. */
  grantReader?: GrantReader;
  /** Reads the comment ids the broker saw (ADR 0107). Unset: nothing is collected and no claim waits for it. */
  commentCollector?: CommentCollector;
  /** Where a structured warning goes (default: the activity's logger, a no-op outside an activity). */
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
}

/** The capability plugin id of an agent (`<id>-agent`), as the plugin SDK names it. */
export const agentPluginIdOf = (agentId: string): string => `${agentId}-agent`;

export type RunActivityImpls = Omit<RunActivities, 'requestSlot' | 'setRunStatus'>;

const PENDING_LIMIT_MS = 2 * 60 * 1000;
/** The longest account name a refusal message quotes (the message is posted to the ticket). */
const ACCOUNT_NAME_MAX = 100;
const POLL_MS = 1000;
const HEARTBEAT_MS = 10_000;
const COLLECT_MS = 5000;
/** How long to wait for the container's exit code after its log stream ended. */
const EXIT_WAIT_MS = 60_000;
const EXEC_CLOSE_WAIT_MS = 30_000;
const SCROLLBACK_MAX_CHARS = 1_000_000;
const SCROLLBACK_TAIL_CHARS = 4000;
const TEXT_TAIL_LINES = 50;
/** How many pushed branches one follow of a pod asks the code host about. */
const MAX_BRANCH_LOOKUPS = 60;
/** Of those, kept for the last lookup when the log ends. */
const FINAL_BRANCH_LOOKUPS = 20;
/** The longest wait before the gateway log of a locked pod is read again. */
const GATEWAY_LOG_RETRY_MAX_MS = 5000;
/** How long the gateway log may take to end after the follow of its pod did. */
const GATEWAY_LOG_END_WAIT_MS = 30_000;
/** A project with no runner row has no setting: its pods are as before. A deleted runner gives None instead. */
const FULL_NETWORK: RunnerNetworkAccess = { level: 'full', allowedRules: [], allowPackageManagers: false };
// fromEntries loses the key type; the keys are exactly the profiles.
const UNSET_NETWORK = Object.fromEntries(
  NetworkProfile.options.map((profile) => [profile, FULL_NETWORK]),
) as RunnerNetworkProfiles;
const networkRefused = (): ApplicationFailure =>
  ApplicationFailure.nonRetryable(NETWORK_LIMIT_REASON, NETWORK_LIMIT_REFUSED);
/** How often a branch with no change request is asked about while the log streams, until a change request is reported. */
const MAX_BRANCH_MISSES = 3;
/** The runner entrypoint's exit code for a failed (or timed out) setup in a real run. */
const SETUP_FAILED_EXIT_CODE = 78;
/** The runner entrypoint's exit code for a resume with no saved session on the volume. */
const RESUME_FAILED_EXIT_CODE = 79;
const COMMENT_TAIL_CHARS = 2000;
const COMMENT_REASON_CHARS = 500;
/** The agent's note in the question comment is cut here (the note is the agent's own words: bound what the ticket gets). */
const QUESTION_NOTE_CHARS = 500;
/** Every line terminator a quoted note is split at (CR, LF, U+2028, U+2029). */
const QUOTE_LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/;
const REPLY_HINT = 'To answer, comment `/reply <your answer>` on this ticket.';
/** The history line of an auto requeue: fixed text only. */
const AUTO_REQUEUE_TEXT = 'Requeued automatically: the pod was freed at the time limit for a waiting run.';
/** The run CA cannot be renewed in a running pod (ADR 0107), so it outlives any run that keeps extending its limit. */
const RUN_CA_VALID_MS = 30 * 24 * 3600 * 1000;

/** A run limit as the run page writes it: "30 min", "24 h", "2 d 3 h" (days from two days on). */
function limitText(seconds: number): string {
  if (seconds < 60) return `${Math.floor(seconds)} s`;
  let minutes = Math.round(seconds / 60);
  const parts: string[] = [];
  if (minutes >= 2 * 24 * 60) {
    parts.push(`${Math.floor(minutes / (24 * 60))} d`);
    minutes %= 24 * 60;
  }
  if (minutes >= 60) parts.push(`${Math.floor(minutes / 60)} h`);
  if (minutes % 60 > 0) parts.push(`${minutes % 60} min`);
  return parts.join(' ');
}

/** Why a run on a change request from a fork does not start (ADR 0107); posted to the ticket as the failure reason. */
export const FORK_REFUSED_MESSAGE =
  "runs on a pull request from a fork are refused: its code would run with this project's credentials";

/** The change request's head is in a fork (or the code host cannot say): the run is refused before a pod exists. */
class ForkChangeRequestError extends Error {
  constructor() {
    super(FORK_REFUSED_MESSAGE);
    this.name = 'ForkChangeRequestError';
  }
}

const SetupMarkerPayload = z.object({
  kind: z.string(),
  exitCode: z.number().int().optional(),
});
/** A stored `session_ended` event: only an enum value and a number are ever kept from the runner's end line. */
const EndMarkerPayload = z.object({ reason: z.enum(END_REASONS), code: z.number().int() });
/** The `finish` outbox marker; `status` is absent on markers written before it was recorded. */
const FinishMarker = z.object({ status: z.string().optional() });

const isFinal = (s: RunStatus): boolean =>
  s === 'succeeded' || s === 'failed' || s === 'cancelled' || s === 'timed_out';

/**
 * The lines of one final-scrollback block, keeping only the newest `maxChars` (a window over an array with a moving
 * head and a running character count, so each line costs O(1) amortised). `markEnd` records the last end marker;
 * `text()` is everything before it (or everything, when the block never closed).
 */
/**
 * Whether the open scrollback block takes this line. Everything does, except a `session_ended` line after the block's
 * end marker: the runner prints it right after the block, and it must reach the parser (a pane line that merely looks
 * like it, before the end marker, stays scrollback).
 */
export function blockTakesLine(block: ScrollbackBlock, kind: LogLineKind): boolean {
  return !(block.closed && kind === 'session_ended');
}

export class ScrollbackBlock {
  private lines: string[] = [];
  private head = 0;
  private chars = 0;
  /** Lines pushed / dropped since the block began (absolute counts, unaffected by compaction). */
  private pushed = 0;
  private dropped = 0;
  private endAt: number | null = null;
  truncated = false;

  constructor(
    readonly begin: number,
    private readonly maxChars: number,
  ) {}

  get closed(): boolean {
    return this.endAt !== null;
  }

  markEnd(): void {
    this.endAt = this.pushed;
  }

  push(line: string): void {
    const l = line.length > this.maxChars ? line.slice(-this.maxChars) : line;
    if (l !== line) this.truncated = true;
    this.lines.push(l);
    this.pushed += 1;
    this.chars += l.length + 1;
    while (this.chars > this.maxChars && this.lines.length - this.head > 1) {
      this.chars -= (this.lines[this.head]?.length ?? 0) + 1;
      this.head += 1;
      this.dropped += 1;
      this.truncated = true;
    }
    if (this.head > 1024 && this.head * 2 > this.lines.length) {
      this.lines = this.lines.slice(this.head);
      this.head = 0;
    }
  }

  text(): string {
    const window = this.lines.slice(this.head);
    const keep = this.endAt === null ? window.length : Math.max(0, this.endAt - this.dropped);
    return window.slice(0, keep).join('\n');
  }
}

interface RunDetails {
  number: number;
  status: RunStatus;
  /** The command from the run's `trigger_config` snapshot; null for a schedule or Run now run, or with no snapshot. */
  command: string | null;
  skillName: string | null;
  prompt: string | null;
  /** The ticket prompt template snapshotted at intake; null means the built-in default. */
  promptTemplate: string | null;
  ticketUrl: string | null;
  /** Null for a ticketless run (a schedule or Run now run). */
  ticketRef: string | null;
  ticketKind: TicketKind | null;
  checkoutRef: string;
  args: string;
  outbox: Record<string, unknown>;
  startedAt: Date | null;
  finishedAt: Date | null;
  repoPath: string;
  defaultBranch: string | null;
  /** The project's runner size; null means the RUN_POD_* defaults. */
  runnerSize: ResourceVector | null;
  orgSlug: string | null;
  /** The project's connections: the plugins behind them do the provider work. */
  /** Null when the project has no repository connected. */
  codeConnectionId: string | null;
  /** Null when the project has no board connected. */
  boardConnectionId: string | null;
  /** The repository the run first started in (code connection and path); null until the first start (BR-10). */
  startedIn: { codeConnectionId: string; repoPath: string } | null;
  /** Where tickets live on the board connection. */
  boardPath: string;
  /** Which connection the ticket came from: results and status comments go there. */
  ticketSide: 'board' | 'code';
  maxTurns: number | null;
  /** The model the run was queued with, else the agent's default; empty when neither exists (agent gone, old run). */
  model: string;
  /** The reasoning effort frozen on the run; null follows the agent's default. */
  effort: string | null;
  /** The agent's kind; null when the agent was deleted after queueing. */
  agentKind: ProviderId | null;
  agentName: string | null;
  /** When the agent's credential was last replaced (the version marker of a file credential); null if never. */
  credentialUpdatedAt: Date | null;
  /** The agent's custom API address now (read fresh on a resume); null means the provider's own. */
  baseUrl: string | null;
  /** `runs.agent_id` now (null when the agent was deleted); resume reads it fresh instead of trusting a RunContext. */
  agentId: string | null;
  /** The person the run belongs to (null when unowned); their mapping and name credit the run's commits. */
  ownerUserId: string | null;
  /** The organization's status now: a suspended organization's run is not started (a resume still is); a live run is stopped and posts nothing. */
  orgStatus: 'active' | 'suspended';
  /** The agent's last note (already capped and redacted when stored) and when the run last became idle; null when unset. */
  agentNote: string | null;
  idleSince: Date | null;
  pausedAt: Date | null;
}

/** Env names of a pasted credentials file and its version marker (the runner reads both; see images/runner/entrypoint.sh). */
const CREDENTIAL_FILE_KEY = 'AGENT_CREDENTIAL_FILE';
const CREDENTIAL_VERSION_KEY = 'AGENT_CREDENTIAL_VERSION';
/** Sent when the agent has no update time: never empty, since an empty version counts as changed on every start. */
const CREDENTIAL_VERSION_FALLBACK = 'unversioned';

/**
 * The per-run Secret keys that carry the pinned agent's credential: its adapter env name, or, for a credential the
 * kind takes as a file, the file's exact text plus its version marker. No credential means no keys.
 */
/** The project's runner size, or null when it has none (the RUN_POD_* limits then apply). */
function runnerSizeOf(p: {
  runnerCpuMillicores: number | null;
  runnerMemoryMib: number | null;
}): ResourceVector | null {
  return p.runnerCpuMillicores === null || p.runnerMemoryMib === null
    ? null
    : { cpuMillicores: p.runnerCpuMillicores, memoryMiB: p.runnerMemoryMib };
}

/** The runner size a context reserved; undefined for a context recorded before the resource gate (no allocation). */
function reservedRunnerSize(allocation: RunContext['allocation'] | undefined): ResourceVector | undefined {
  return allocation?.runner;
}

/** Allocation rows to limits; a dimension with no row reads as 0/0. */
export function limitsFrom(
  rows: readonly { dimension: string; guaranteed: number; maximum: number }[],
): AllocationLimits {
  const of = (dimension: string) => {
    const r = rows.find((x) => x.dimension === dimension);
    return { guaranteed: r?.guaranteed ?? 0, maximum: r?.maximum ?? 0 };
  };
  return { cpu: of('cpu'), memory: of('memory') };
}

/** The newest `updated_at` of limit rows (epoch ms); undefined for no rows. */
export function newestUpdate(rows: readonly { updatedAt: Date }[]): number | undefined {
  return rows.length === 0 ? undefined : Math.max(...rows.map((r) => r.updatedAt.getTime()));
}

/**
 * The command a run was started with, read from its `trigger_config` snapshot (the old `command` column is never
 * read). Null for a schedule or Run now run, and for a row with no or an unreadable snapshot.
 */
function commandOf(triggerType: string, triggerConfig: unknown): string | null {
  if (triggerConfig === null) return null;
  try {
    const trigger = parseRunTriggerConfig(triggerType, triggerConfig);
    return trigger.type === 'command' ? trigger.command : null;
  } catch {
    return null;
  }
}

function credentialSecretKeys(
  adapter: { credentialEnv(type: CredentialType): string | null },
  stored: { type: CredentialType; value: string } | null,
  updatedAt: Date | null,
): Record<string, string> {
  if (!stored) return {};
  const envName = adapter.credentialEnv(stored.type);
  if (envName !== null) return { [envName]: stored.value };
  return {
    [CREDENTIAL_FILE_KEY]: stored.value,
    [CREDENTIAL_VERSION_KEY]: updatedAt ? updatedAt.toISOString() : CREDENTIAL_VERSION_FALLBACK,
  };
}

export function createRunActivities(deps: RunActivityDeps): RunActivityImpls {
  const { db, kube, clock } = deps;
  const pendingLimitMs = deps.timing?.pendingLimitMs ?? PENDING_LIMIT_MS;
  const pollMs = deps.timing?.pollMs ?? POLL_MS;
  const heartbeatMs = deps.timing?.heartbeatMs ?? HEARTBEAT_MS;
  const collectMs = deps.timing?.collectMs ?? COLLECT_MS;
  const reconnectWindowMs = deps.timing?.reconnectWindowMs ?? deps.config.RUN_RECONNECT_WINDOW_SECONDS * 1000;
  const now = (): string => clock.now().toISOString();
  const warn =
    deps.log?.warn ??
    ((message: string, meta?: Record<string, unknown>): void => {
      try {
        log.warn(message, meta);
      } catch {
        // Not inside an activity (a direct call): there is no logger to write to.
      }
    });
  const claimDeps: CommentClaimDeps = {
    db,
    host: deps.host,
    clock,
    config: deps.config,
    starter: deps.starter,
    // The activity's own logger. A direct call has none: the claim must still be stored and resolved.
    log: {
      info: (message, meta) => {
        try {
          log.info(message, meta);
        } catch {
          // Not inside an activity.
        }
      },
      warn: (message, meta) => {
        try {
          log.warn(message, meta);
        } catch {
          // Not inside an activity.
        }
      },
    },
  };
  const agentRegistry =
    deps.agents ??
    createAgentRegistry({
      enabled: BUILTIN_AGENT_PACKAGES.map((p) => agentPluginIdOf(p.manifest.id)),
      packages: BUILTIN_AGENT_PACKAGES,
      log: { warn: () => undefined },
    });

  /**
   * A new run needs its agent's plugin installed and enabled for the org. Otherwise the run is marked `plugin_disabled`
   * and the start fails for good: no Secret, no Job. The workflow ends the run as failed with this reason.
   */
  async function assertAgentPluginEnabled(ctx: RunContext, agentId: string): Promise<void> {
    const usable =
      agentRegistry.get(agentId) !== undefined &&
      // Fails closed: a worker built without an availability check starts no new run.
      deps.availability !== undefined &&
      (await deps.availability.isEnabled(ctx.orgId, agentPluginIdOf(agentId)));
    if (usable) return;
    await withOrg(db, ctx.orgId, (tx) =>
      tx
        .update(runs)
        .set({ failureCode: 'plugin_disabled' })
        .where(and(eq(runs.id, ctx.runId), eq(runs.orgId, ctx.orgId))),
    );
    throw ApplicationFailure.nonRetryable('plugin disabled', 'PluginDisabled');
  }

  async function details(tx: Tx, orgId: string, runId: string): Promise<RunDetails | null> {
    const code = alias(connections, 'code');
    const board = alias(connections, 'board');
    const [r] = await tx
      .select({
        number: runs.number,
        status: runs.status,
        triggerType: runs.triggerType,
        triggerConfig: runs.triggerConfig,
        skillName: runs.skillName,
        prompt: runs.prompt,
        promptTemplate: runs.promptTemplate,
        ticketUrl: runs.ticketUrl,
        ticketRef: runs.ticketRef,
        ticketKind: runs.ticketKind,
        checkoutRef: runs.checkoutRef,
        args: runs.args,
        outbox: runs.outbox,
        startedAt: runs.startedAt,
        finishedAt: runs.finishedAt,
        repoPath: projects.repoPath,
        defaultBranch: projects.defaultBranch,
        runnerCpuMillicores: projects.runnerCpuMillicores,
        runnerMemoryMib: projects.runnerMemoryMib,
        codeConnectionId: code.id,
        boardConnectionId: board.id,
        stampedConnectionId: runs.codeConnectionId,
        stampedRepoPath: runs.repoPath,
        boardPath: projects.boardPath,
        ticketSide: runs.ticketSide,
        maxTurns: agents.maxTurns,
        runModel: runs.model,
        runEffort: runs.effort,
        agentModel: agents.model,
        agentKind: agents.provider,
        agentName: agents.name,
        baseUrl: agents.baseUrl,
        credentialUpdatedAt: agents.credentialUpdatedAt,
        agentId: runs.agentId,
        ownerUserId: runs.ownerUserId,
        agentNote: runs.agentNote,
        idleSince: runs.idleSince,
        pausedAt: runs.pausedAt,
      })
      .from(runs)
      .innerJoin(projects, eq(projects.id, runs.projectId))
      // A project may have no repository or no board: its run still loads, and what needs the missing side refuses.
      .leftJoin(code, eq(code.id, projects.codeConnectionId))
      .leftJoin(board, eq(board.id, projects.boardConnectionId))
      .leftJoin(agents, eq(agents.id, runs.agentId))
      .where(eq(runs.id, runId));
    if (!r) return null;
    let agentKind: ProviderId | null = null;
    if (r.agentKind !== null) {
      const kind = ProviderId.safeParse(r.agentKind);
      if (!kind.success) throw ApplicationFailure.nonRetryable('unknown agent kind');
      agentKind = kind.data;
    }
    const [o] = await tx
      .select({ slug: organization.slug, status: organization.status })
      .from(organization)
      .where(eq(organization.id, orgId));
    return {
      number: r.number,
      status: RunStatus.parse(r.status),
      command: commandOf(r.triggerType, r.triggerConfig),
      skillName: r.skillName,
      prompt: r.prompt,
      promptTemplate: r.promptTemplate,
      ticketUrl: r.ticketUrl,
      ticketRef: r.ticketRef,
      ticketKind: r.ticketKind === null ? null : TicketKind.parse(r.ticketKind),
      checkoutRef: r.checkoutRef,
      args: r.args ?? '',
      outbox: r.outbox,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      repoPath: r.repoPath,
      defaultBranch: r.defaultBranch,
      runnerSize: runnerSizeOf(r),
      orgSlug: o?.slug ?? null,
      orgStatus: o?.status === 'suspended' ? 'suspended' : 'active',
      codeConnectionId: r.codeConnectionId,
      boardConnectionId: r.boardConnectionId,
      startedIn:
        r.stampedConnectionId !== null && r.stampedRepoPath !== null
          ? { codeConnectionId: r.stampedConnectionId, repoPath: r.stampedRepoPath }
          : null,
      boardPath: r.boardPath,
      ticketSide: r.ticketSide === 'code' ? 'code' : 'board',
      maxTurns: r.maxTurns,
      model: r.runModel ?? r.agentModel ?? '',
      effort: r.runEffort,
      agentKind,
      baseUrl: r.baseUrl,
      credentialUpdatedAt: r.credentialUpdatedAt,
      agentName: r.agentName,
      agentId: r.agentId,
      ownerUserId: r.ownerUserId,
      agentNote: r.agentNote,
      idleSince: r.idleSince,
      pausedAt: r.pausedAt,
    };
  }

  const mustDetails = async (orgId: string, runId: string): Promise<RunDetails> => {
    const d = await withOrg(db, orgId, (tx) => details(tx, orgId, runId));
    if (!d) throw ApplicationFailure.nonRetryable('run not found');
    return d;
  };

  /**
   * What the run's commit author is built from: the owner's oldest mapping on the code connection and the owner's name
   * and email, read in the org's scope. Called at pod start and on resume, so a follow-up run gets the same author.
   */
  const ownerAuthor = async (orgId: string, d: RunDetails) => {
    const { mapping, user } = await withOrg(db, orgId, (tx) =>
      loadRunAuthorSources(tx, { ownerUserId: d.ownerUserId, codeConnectionId: d.codeConnectionId }),
    );
    return { mapping: mapping === null ? null : { login: mapping.label, externalId: mapping.providerUserId }, user };
  };

  const codeConnectionOf = async (orgId: string, d: RunDetails): Promise<BoundConnection> => {
    if (d.codeConnectionId === null) throw ApplicationFailure.nonRetryable('no repository connected');
    const connection = await deps.host.load(orgId, d.codeConnectionId);
    if (!connection) throw ApplicationFailure.nonRetryable('the code connection of the project was not found');
    return connection;
  };

  const codeOf = async (orgId: string, d: RunDetails): Promise<BoundCode> => (await codeConnectionOf(orgId, d)).code();

  /** The facts a plugin's route templates are filled from: the board's only for a ticket that is a board card. */
  const podAccessRunOf = (d: RunDetails) => ({
    repoPath: d.repoPath === '' ? null : d.repoPath,
    ticketRef: d.ticketRef,
    boardPath: d.ticketSide === 'board' && d.boardPath !== '' ? d.boardPath : null,
  });

  /** Whether the run's ticket is a card on a board connection of its own (a code-side ticket gets no board route). */
  const boardCardConnectionOf = (d: RunDetails): string | null =>
    d.ticketSide === 'board' &&
    d.ticketRef !== null &&
    d.boardConnectionId !== null &&
    d.boardConnectionId !== d.codeConnectionId
      ? d.boardConnectionId
      : null;

  /**
   * What the board plugin lets the pod reach (null: no card, no plugin access, or a board needing a reconnect). A plugin
   * with no pod access gives the pod nothing: there is no fallback to its credentials (ADR 0107).
   */
  const boardPodAccessOf = async (
    orgId: string,
    d: RunDetails,
  ): Promise<Awaited<ReturnType<BoundConnection['boardPodAccess']>>> => {
    const connectionId = boardCardConnectionOf(d);
    if (connectionId === null) return null;
    try {
      const bound = await deps.host.load(orgId, connectionId);
      return (await bound?.boardPodAccess({ run: podAccessRunOf(d) })) ?? null;
    } catch (err) {
      if (err instanceof ProviderReauthRequiredError || err instanceof ConnectionUnavailableError) return null;
      if (err instanceof PodAccessInvalidError) {
        throw ApplicationFailure.nonRetryable(
          'the board plugin gave a malformed pod access declaration',
          'PodAccessInvalid',
        );
      }
      throw err;
    }
  };

  /**
   * One structured warning per run for each plugin that still defines `podEnv` but no `podAccess`: the pod gets nothing
   * from it (ADR 0107). It names the plugin id only, never a variable or a value.
   */
  const warnPodEnvSkipped = async (
    orgId: string,
    runId: string,
    d: RunDetails,
    code: BoundConnection,
  ): Promise<void> => {
    const rows = [code.row];
    const boardId = d.boardConnectionId;
    if (boardId !== null && boardId !== d.codeConnectionId) {
      try {
        const board = await deps.host.load(orgId, boardId);
        if (board) rows.push(board.row);
      } catch {
        // Only a log line depends on this load: any failure of it must not abort the run start.
      }
    }
    const ids = new Set(rows.flatMap((row) => deps.host.podEnvSkipped(row)?.pluginId ?? []));
    for (const pluginId of ids) {
      warn('plugin defines podEnv but no podAccess: the pod gets none of its variables', { runId, pluginId });
    }
  };

  /**
   * A plugin failure as the activity error it should be. A rejected credential (reauth) or a plugin that is gone never
   * clears by retrying, so those fail for good; everything else keeps the redacted, retryable form.
   */
  const pluginFailure = (err: unknown, secrets: string[], what: string): Error => {
    if (err instanceof ProviderReauthRequiredError) {
      return ApplicationFailure.nonRetryable(
        `${what}: the connection needs to be reconnected`,
        'ProviderReauthRequired',
      );
    }
    if (err instanceof ConnectionUnavailableError) {
      return ApplicationFailure.nonRetryable(
        `${what}: no installed plugin serves the connection`,
        'ConnectionUnavailable',
      );
    }
    return safeError(err, secrets, what);
  };

  /**
   * The agent credential Secret as stored, whatever address it was saved for: for redaction and the launch. The name is
   * derived from (org, agent), never read from the database. A store error propagates (it must not look like "no credential").
   */
  async function readCredentialSecret(
    ctx: RunContext,
    opts: { strict?: boolean } = {},
  ): Promise<ReturnType<typeof parseCredentialSecret>> {
    if (!ctx.agentId) return null;
    const name = credentialSecretName(ctx.orgId, ctx.agentId);
    let stored: Record<string, string> | null;
    try {
      stored = await deps.secrets.get(name);
    } catch (err) {
      // A store error may quote stored content (a parse error over a corrupt value): keep only its name.
      throw ApplicationFailure.retryable('credential store read failed', err instanceof Error ? err.name : 'Error');
    }
    const parsed = parseCredentialSecret(stored);
    // At the launch a Secret that is there but unreadable is never "no credential": a kind that runs without one must not start bare.
    if (opts.strict && stored !== null && parsed === null) {
      throw ApplicationFailure.nonRetryable('the agent credential is unreadable');
    }
    return parsed;
  }

  /** The credential values to redact (values only; the runner env names are not needed). */
  async function credentialValues(ctx: RunContext): Promise<string[]> {
    const cred = await readCredentialSecret(ctx);
    return cred ? [cred.value] : [];
  }

  const runGrantName = (ctx: RunContext): string => grantSecretName(ctx.orgId, 'run', ctx.runId);

  /** Removes the run's grant (a missing one is fine); the real credentials leave the broker with the run. */
  async function removeGrant(ctx: RunContext): Promise<void> {
    // With the broker off there is no grant store: no lock, no database transaction.
    if (!deps.grants) return;
    const grants = deps.grants;
    // Under the lock a refresh writes the grant with: one that read the grant before this cannot write it back after.
    await lock(`grant:${ctx.runId}`, async () => {
      await grants.remove(ctx.orgId, 'run', ctx.runId);
    });
  }

  /** What the broker collects for the run, and the key that reads it. */
  interface Collection {
    key: string;
    comments: boolean;
    links: boolean;
  }

  /**
   * Null when nothing is collected (no collector, or a grant without a key), undefined when the grant is missing or
   * cannot be read.
   */
  async function readCollection(ctx: RunContext): Promise<Collection | null | undefined> {
    if (!deps.commentCollector || !deps.grantReader) return null;
    try {
      const grant = await deps.grantReader.readFresh(runGrantName(ctx));
      if (grant === null) return undefined;
      return grant.collectKey === undefined
        ? null
        : { key: grant.collectKey, comments: collects(grant), links: collectsChangeRequests(grant) };
    } catch {
      return undefined;
    }
  }

  /** One read of every broker replica; stores the ids not in `stored` yet as broker claims. Never throws. */
  async function collectClaims(ctx: RunContext, collectKey: string, stored: Set<string>): Promise<void> {
    if (!deps.commentCollector) return;
    try {
      const run = { orgId: ctx.orgId, projectId: ctx.projectId, runId: ctx.runId };
      const ids = (await deps.commentCollector.collect(run, collectKey)).filter((id) => !stored.has(id));
      if (ids.length === 0) return;
      await storeCommentClaims(claimDeps, ctx, ids, { source: 'broker' });
      for (const id of ids) stored.add(id);
    } catch {
      claimDeps.log.warn('comment claim collect failed', { runId: ctx.runId });
    }
  }

  /** The run's repository; null when the project moved to another one since the run started. */
  const runRepoMoved = (d: RunDetails): boolean =>
    d.startedIn !== null &&
    (d.codeConnectionId !== d.startedIn.codeConnectionId || d.repoPath !== d.startedIn.repoPath);

  const storeChangeRequests = async (
    ctx: RunContext,
    found: ChangeRequestRow[],
    source: 'broker' | 'hook',
  ): Promise<void> => {
    const { dropped } = await storeRunChangeRequests(db, ctx, found, source);
    if (dropped > 0) log.warn('change requests over the per-run cap dropped', { runId: ctx.runId, dropped });
  };

  /**
   * One read of every broker replica; stores the links not in `stored` yet that name a change request of the run's own
   * repository. Never throws, and logs no link.
   */
  async function collectLinks(ctx: RunContext, collectKey: string, stored: Set<string>): Promise<void> {
    if (!deps.commentCollector) return;
    try {
      const run = { orgId: ctx.orgId, projectId: ctx.projectId, runId: ctx.runId };
      const links = (await deps.commentCollector.collectLinks(run, collectKey)).filter((l) => !stored.has(l));
      if (links.length === 0) return;
      const d = await mustDetails(ctx.orgId, ctx.runId);
      if (runRepoMoved(d)) return;
      const code = await codeOf(ctx.orgId, d);
      const found = links.flatMap((url) => {
        const ref = isHttpsLink(url) ? code.changeRequestRefOf?.({ repoPath: d.repoPath, text: url }) : null;
        return ref ? [{ url, ref }] : [];
      });
      await storeChangeRequests(ctx, found, 'broker');
      for (const link of links) stored.add(link);
    } catch {
      log.warn('change request collect failed', { runId: ctx.runId });
    }
  }

  /** The last read, once the pod is gone: with the key read while the grant still existed. */
  async function collectLast(ctx: RunContext, from: Collection | null | undefined): Promise<void> {
    if (!from) return;
    if (from.comments) await collectClaims(ctx, from.key, new Set());
    if (from.links) await collectLinks(ctx, from.key, new Set());
  }

  /**
   * Collects the run's comment ids and change request links while its pod is followed, one pass at a time, and tries
   * the run's own reported links again. `stop` waits for the pass under way and makes a last one, so a comment or change
   * request made just before the end is not lost.
   */
  function startCollection(ctx: RunContext): {
    awaitsBroker(): Promise<boolean>;
    reportCreated(links: string[]): Promise<void>;
    stop(): Promise<void>;
  } {
    let read: Collection | null | undefined;
    const storedIds = new Set<string>();
    const storedLinks = new Set<string>();
    // Read once; a missing or unreadable grant is read again on the next call.
    const collection = async (): Promise<Collection | null | undefined> => {
      if (read === undefined) {
        const now = await readCollection(ctx);
        if (read === undefined) read = now;
      }
      return read;
    };
    const reported = createReportedLinks({
      collected: async () => {
        const c = await collection();
        return c === undefined ? undefined : (c?.links ?? false);
      },
      load: async () => {
        const d = await mustDetails(ctx.orgId, ctx.runId);
        if (d.orgStatus === 'suspended' || runRepoMoved(d) || !d.startedAt) return null;
        return { repoPath: d.repoPath, startedAt: d.startedAt, code: await codeOf(ctx.orgId, d) };
      },
      botLogin: deps.config.BOT_NAME,
      store: (found) => storeChangeRequests(ctx, found, 'hook'),
      warn: () => log.warn('reported change request not checked', { runId: ctx.runId }),
    });
    const collect = async (): Promise<void> => {
      const found = await collection();
      if (found?.comments) await collectClaims(ctx, found.key, storedIds);
      if (found?.links) await collectLinks(ctx, found.key, storedLinks);
    };
    const pass = async (): Promise<void> => {
      await collect();
      await reported.retry();
    };
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    let running: Promise<void>;
    const tick = (): void => {
      running = pass().then(() => {
        if (!stopped) timer = setTimeout(tick, collectMs);
      });
    };
    tick();
    return {
      // An unknown grant counts as collected: a hook claim used too early could start the command as the wrong person.
      awaitsBroker: async () => {
        const c = await collection();
        return c === undefined || (c?.comments ?? false);
      },
      reportCreated: (links) => reported.report(links),
      stop: async () => {
        stopped = true;
        clearTimeout(timer);
        // Asked first: its time limit then covers a check already under way too.
        const lastCheck = reported.retry({ last: true });
        await running;
        await collect();
        await lastCheck;
      },
    };
  }

  /**
   * Values to redact from run output. Fails closed: a missing Secret or credential means "no values", but any read
   * error propagates (retryable), so nothing is ever persisted redacted only by the generic patterns.
   */
  async function redactionList(ctx: RunContext): Promise<string[]> {
    const runSecret = await kube.readSecret(runJobName(ctx.runId));
    // The credential version is a timestamp, not a secret: masking it would corrupt any output that prints it.
    // The run CA's certificate is public and not a secret either. The network policy holds host names and paths, no
    // credential: masking it would hide the blocked host from the person watching the run.
    const masked = Object.fromEntries(
      Object.entries(runSecret ?? {}).filter(
        ([k]) => k !== CREDENTIAL_VERSION_KEY && k !== BROKER_CA_KEY && k !== NETWORK_POLICY_KEY,
      ),
    );
    // The real values of a broker run live in its grant, not in the run Secret (which holds placeholders).
    const grant = deps.grantReader ? await deps.grantReader.read(runGrantName(ctx)) : null;
    return [
      ...new Set([
        ...secretValues(masked),
        ...secretValues(grant?.values),
        ...(grant?.collectKey === undefined ? [] : [grant.collectKey]),
        ...(await credentialValues(ctx)),
      ]),
    ];
  }

  // ---- loadRun

  /** The project's setting. RUN_IDLE_END_SECONDS is a test seam: only a value away from its default overrides it. */
  const idleSecondsFor = (projectSeconds: number): number =>
    deps.config.RUN_IDLE_END_SECONDS !== IDLE_END_SECONDS ? deps.config.RUN_IDLE_END_SECONDS : projectSeconds;

  async function loadRun(orgId: string, runId: string): Promise<RunContext> {
    const row = await withOrg(db, orgId, async (tx) => {
      const [r] = await tx
        .select({
          projectId: runs.projectId,
          agentId: runs.agentId,
          status: runs.status,
          maxConcurrentRuns: projects.maxConcurrentRuns,
          timeoutSeconds: projects.timeoutSeconds,
          idleEndSeconds: projects.idleEndSeconds,
          autoResumeMax: projects.autoResumeMax,
          runnerCpuMillicores: projects.runnerCpuMillicores,
          runnerMemoryMib: projects.runnerMemoryMib,
          runnerId: runs.runnerId,
          runnerName: runs.runnerName,
        })
        .from(runs)
        .innerJoin(projects, eq(projects.id, runs.projectId))
        .where(eq(runs.id, runId));
      if (!r) return undefined;
      // The run's runner (a run with none recorded takes the current default and keeps it). Without one (a project
      // with no runner row, or the runner was deleted) the size is the projects.runner_* mirror of the default.
      const runner = await runRunner(tx, {
        id: runId,
        projectId: r.projectId,
        runnerId: r.runnerId,
        runnerName: r.runnerName,
      });
      const projectRows = await tx
        .select({
          dimension: resourceAllocations.dimension,
          guaranteed: resourceAllocations.guaranteed,
          maximum: resourceAllocations.maximum,
          updatedAt: resourceAllocations.updatedAt,
        })
        .from(resourceAllocations)
        .where(and(eq(resourceAllocations.orgId, orgId), eq(resourceAllocations.projectId, r.projectId)));
      // Platform data without RLS: only this org's rows are read.
      const orgRows = await tx
        .select({
          dimension: platformOrgAllocations.dimension,
          guaranteed: platformOrgAllocations.guaranteed,
          maximum: platformOrgAllocations.maximum,
          updatedAt: platformOrgAllocations.updatedAt,
        })
        .from(platformOrgAllocations)
        .where(eq(platformOrgAllocations.targetOrgId, orgId));
      // The run keeps the idle time and time limit it starts with, so its page must say those after the project
      // settings change. The first recorded value stays: a second execution of the run reads it back.
      const [kept] = await tx
        .update(runs)
        .set({
          idleEndSeconds: sql`coalesce(${runs.idleEndSeconds}, ${idleSecondsFor(r.idleEndSeconds)}::int)`,
          timeoutSeconds: sql`coalesce(${runs.timeoutSeconds}, ${r.timeoutSeconds}::int)`,
        })
        .where(and(eq(runs.id, runId), eq(runs.projectId, r.projectId)))
        .returning({ idleEndSeconds: runs.idleEndSeconds, timeoutSeconds: runs.timeoutSeconds });
      return {
        ...r,
        idleEndSeconds: kept?.idleEndSeconds ?? idleSecondsFor(r.idleEndSeconds),
        timeoutSeconds: kept?.timeoutSeconds ?? r.timeoutSeconds,
        runner,
        projectRows,
        orgRows,
      };
    });
    if (!row) throw ApplicationFailure.nonRetryable('run not found');
    const runner = effectiveRunnerSize(row.runner ? row.runner.size : runnerSizeOf(row), runPodConfigFrom(deps.config));
    const orgVersion = newestUpdate(row.orgRows);
    const projectVersion = newestUpdate(row.projectRows);
    return {
      orgId,
      runId,
      projectId: row.projectId,
      agentId: row.agentId,
      status: RunStatus.parse(row.status),
      timeoutSeconds: row.timeoutSeconds,
      maxConcurrentRuns: row.maxConcurrentRuns,
      idleEndSeconds: row.idleEndSeconds,
      autoResumeMax: row.autoResumeMax,
      endingDeadlineSeconds: deps.config.RUN_ENDING_DEADLINE_SECONDS,
      leaseTtlSeconds: deps.config.RUN_LEASE_TTL_SECONDS,
      allocation: {
        // No row for a project means it inherits the org's limits; an org with no row has 0/0.
        project: row.projectRows.length === 0 ? null : limitsFrom(row.projectRows),
        org: limitsFrom(row.orgRows),
        pool: poolFromConfig(deps.config),
        runner,
        ...(orgVersion === undefined ? {} : { orgVersion }),
        ...(projectVersion === undefined ? {} : { projectVersion }),
      },
    };
  }

  // ---- createRunSecretAndJob

  /**
   * The setup script body this run's Job gets. The version is recorded on the run once (only while still null), then
   * the body is loaded by that recorded version, so a retry after a newer save still gets the original script. The
   * body stays inside this activity: it is never returned, logged or part of Temporal history.
   */
  async function recordedSetupScript(ctx: RunContext, runnerId: string | null): Promise<string | null> {
    // A project with no runner row keeps its versions with no runner.
    const ofRunner =
      runnerId === null ? isNull(setupScriptVersions.runnerId) : eq(setupScriptVersions.runnerId, runnerId);
    return withOrg(db, ctx.orgId, async (tx) => {
      const [run] = await tx.select({ v: runs.setupScriptVersion }).from(runs).where(eq(runs.id, ctx.runId));
      let version = run?.v ?? null;
      if (version === null) {
        const [current] = await tx
          .select({ version: setupScriptVersions.version, body: setupScriptVersions.body })
          .from(setupScriptVersions)
          .where(and(eq(setupScriptVersions.projectId, ctx.projectId), ofRunner))
          .orderBy(desc(setupScriptVersions.version))
          .limit(1);
        if (!current || current.body === '') return null;
        await tx
          .update(runs)
          .set({ setupScriptVersion: current.version })
          .where(and(eq(runs.id, ctx.runId), isNull(runs.setupScriptVersion)));
        // A concurrent attempt may have recorded first; the stored value wins.
        const [after] = await tx.select({ v: runs.setupScriptVersion }).from(runs).where(eq(runs.id, ctx.runId));
        version = after?.v ?? null;
        if (version === null) return null;
      }
      const [row] = await tx
        .select({ body: setupScriptVersions.body })
        .from(setupScriptVersions)
        .where(
          and(eq(setupScriptVersions.projectId, ctx.projectId), ofRunner, eq(setupScriptVersions.version, version)),
        );
      return row && row.body !== '' ? row.body : null;
    });
  }

  /**
   * The runner this run is on, recording the project default on a run that has none yet, and the network profiles a new
   * pod of the run takes. The id is null when the project has no runner row or the run's runner was deleted: the run
   * then reads what no runner owns.
   */
  async function runnerOf(ctx: RunContext) {
    return withOrg(db, ctx.orgId, async (tx) => {
      const [r] = await tx
        .select({ runnerId: runs.runnerId, runnerName: runs.runnerName })
        .from(runs)
        .where(and(eq(runs.id, ctx.runId), eq(runs.projectId, ctx.projectId)));
      if (!r) return { id: null, networkProfiles: networkProfilesOfRunner(null) };
      const runner = await runRunner(tx, { id: ctx.runId, projectId: ctx.projectId, ...r });
      return {
        id: runner?.id ?? null,
        networkProfiles: runner === null && r.runnerName === null ? UNSET_NETWORK : networkProfilesOfRunner(runner),
      };
    });
  }

  async function refreshWorkspaceToken(ctx: RunContext): Promise<TokenRefreshPlan | undefined> {
    const d = await mustDetails(ctx.orgId, ctx.runId);
    if (isFinal(d.status)) return undefined;
    // A live run of a suspended organization gets no new token; the workflow stops the run on this failure.
    if (d.orgStatus === 'suspended') {
      throw ApplicationFailure.nonRetryable('the organization is suspended', 'OrgSuspended');
    }
    const name = runJobName(ctx.runId);
    let known: string[] = [];
    try {
      const codeHost = await codeOf(ctx.orgId, d);
      // The token stays inside this activity (ruling R19); a failure message must not carry it either.
      const { token, expiresAt } = await codeHost.mintWorkspaceToken({ repoPath: d.repoPath });
      known = [token];
      const current = await kube.readSecret(name);
      if (current === null) {
        throw ApplicationFailure.nonRetryable('the run Secret is gone, so there is nothing to refresh');
      }
      // Built before the lock: it needs a database connection of its own, and the lock holds one for its whole callback.
      const access =
        deps.grantReader && deps.grants
          ? await (
              await codeConnectionOf(ctx.orgId, d)
            ).codePodAccess({
              run: podAccessRunOf(d),
              workspaceToken: token,
            })
          : null;
      // The sign-in refresh writes the same grant: read and write it under one lock, so neither undoes the other.
      await lock(`grant:${ctx.runId}`, async () => {
        const grant = deps.grantReader ? await deps.grantReader.readFresh(runGrantName(ctx)) : null;
        if (grant !== null && deps.grants) {
          // A broker run: the pod holds a placeholder for ever, so the new token goes into the grant only.
          // A plugin with no pod access for this run put nothing of its own in the grant: there is nothing to swap.
          if (access !== null) {
            const values = { ...grant.values };
            for (const c of access.credentials) {
              if (Object.hasOwn(values, `code:${c.id}`)) values[`code:${c.id}`] = c.value;
            }
            await deps.grants.write({ ...grant, values });
          }
        } else if (isPlaceholder(current[WORKSPACE_TOKEN_KEY])) {
          // Fenced at start (the code plugin declares pod access but had none for this run): the pod holds a
          // placeholder, never a token. A run started with the switch off holds a real token and falls through.
        } else {
          await kube.replaceSecretData(name, { [WORKSPACE_TOKEN_KEY]: token });
        }
      });
      // The follower of this run's Job redacts the new token at once, not at its next Secret re-read.
      noteRefreshedSecret(name, token);
      return { nextRefreshSeconds: nextRefreshDelaySeconds(new Date(expiresAt), clock.now()) };
    } catch (err) {
      throw pluginFailure(err, known, 'refresh workspace token');
    }
  }

  const lock = <T>(key: string, fn: () => Promise<T>): Promise<T> => withAdvisoryLock(deps.db, key, fn);

  /** The agent's runtime, as the run start and the sign-in refresh use it. */
  const agentRuntimeOf = (agentPackage: NonNullable<ReturnType<typeof agentRegistry.get>>) =>
    agentPackage.create({
      config: agentPluginConfig(deps.config, agentPackage.configKeys),
      fetch: globalThis.fetch,
      now: () => clock.now(),
      publicOrigin: deps.config.PUBLIC_ORIGIN,
      log: { warn: (fields, message) => warn(message, fields) },
    });

  async function refreshAgentSignIn(ctx: RunContext): Promise<TokenRefreshPlan> {
    const d = await mustDetails(ctx.orgId, ctx.runId);
    if (isFinal(d.status)) return {};
    // A live run of a suspended organization gets no new token.
    if (d.orgStatus === 'suspended') {
      throw ApplicationFailure.nonRetryable('the organization is suspended', 'OrgSuspended');
    }
    const agentPackage = d.agentKind === null ? undefined : agentRegistry.get(d.agentKind);
    const { grants, grantReader } = deps;
    if (!agentPackage || d.agentKind === null || !d.agentId || !grants || !grantReader) return {};
    return refreshAgentSignInFile(
      { secrets: deps.secrets, grants, grantReader, clock, warn, lock },
      { orgId: ctx.orgId, runId: ctx.runId, agentId: d.agentId, baseUrl: d.baseUrl },
      agentRuntimeOf(agentPackage),
      agentPluginIdOf(d.agentKind),
    );
  }

  async function createRunSecretAndJob(
    ctx: RunContext,
    opts: { resume?: boolean; deadlineSeconds?: number; note?: ResumeNoteInput } = {},
  ): Promise<RunStartPlan | undefined> {
    const resume = opts.resume === true;
    const d = await mustDetails(ctx.orgId, ctx.runId);
    if (isFinal(d.status)) return undefined;
    // Only the first start is refused: a resume belongs to a run already in progress, and a paused run stays paused.
    if (!resume && d.orgStatus === 'suspended') {
      throw ApplicationFailure.nonRetryable('the organization is suspended', 'OrgSuspended');
    }
    // A started run resumes only on the repository it started in: a switched or disconnected one refuses, before any
    // token is minted (BR-10). A run that never started has no stamp and so no check.
    if (
      resume &&
      d.startedIn !== null &&
      (d.codeConnectionId !== d.startedIn.codeConnectionId || d.repoPath !== d.startedIn.repoPath)
    ) {
      throw ApplicationFailure.nonRetryable("this run's repository is no longer the project's");
    }
    // A run starts and resumes on a repository: a project whose repository was removed refuses both.
    if (d.codeConnectionId === null) throw ApplicationFailure.nonRetryable('no repository connected');
    // The first start renders the ticket prompt, which needs the ticket URL and the repository. A resume builds no
    // prompt (the pod resumes its session), so an older run without a URL still resumes.
    // A ticketless run (a schedule or Run now) has no ticket URL: its prompt names only the repository.
    const ticketless = d.ticketRef === null;
    if (!resume && ((!ticketless && !d.ticketUrl) || !d.repoPath)) {
      throw ApplicationFailure.nonRetryable(
        !ticketless && !d.ticketUrl
          ? 'the run has no ticket URL, so its prompt cannot be built'
          : 'the project has no repository path',
      );
    }
    // The first start records the repository once (only while unset); a retry of it keeps the first stamp.
    if (!resume) {
      await withOrg(db, ctx.orgId, (tx) =>
        tx
          .update(runs)
          .set({ codeConnectionId: d.codeConnectionId, repoPath: d.repoPath })
          .where(and(eq(runs.id, ctx.runId), isNull(runs.codeConnectionId))),
      );
    }
    // Only a new run asks: a run already in progress, paused or stopped resumes even after its plugin was disabled.
    if (!resume && d.agentKind !== null) await assertAgentPluginEnabled(ctx, d.agentKind);
    // A resume happens long after `ctx` was loaded: the agent and its credential are read fresh (the agent may be gone).
    const credCtx = resume ? { ...ctx, agentId: d.agentId } : ctx;
    let saved: Awaited<ReturnType<typeof readCredentialSecret>> = null;
    if (d.agentKind !== null) {
      try {
        saved = await readCredentialSecret(credCtx, { strict: true });
      } catch (err) {
        // On a resume an unreadable credential is "no credential": the workflow hands the run to a person.
        if (resume && err instanceof ApplicationFailure && err.nonRetryable) {
          throw ApplicationFailure.create({
            type: 'NoAgentCredential',
            nonRetryable: true,
            message: 'the agent or its credential is missing',
          });
        }
        throw err;
      }
    }
    const stored = saved && credentialMatchesAddress(saved, d.baseUrl) ? saved : null;
    // A kind that can run without a credential starts with none, but a credential that is saved and does not fit the
    // agent's address is a stale one: that is an error, never a silent start without it.
    const agentPackage = d.agentKind === null ? undefined : agentRegistry.get(d.agentKind);
    const optional = agentPackage?.manifest.capabilities.credentialOptional ?? false;
    if (d.agentKind === null || (!stored && !(optional && saved === null))) {
      throw resume
        ? ApplicationFailure.create({
            type: 'NoAgentCredential',
            nonRetryable: true,
            message: 'the agent or its credential is missing',
          })
        : ApplicationFailure.nonRetryable('the agent has no credential set', 'NoAgentCredential');
    }
    const name = runJobName(ctx.runId);
    if (resume) {
      // Park deleted the Job, but a foreground delete may still be in progress, and `ensureJob` would not replace a Job
      // that exists. Fail retryably so the activity retry waits it out; if it never clears, the workflow restores the
      // parked run.
      let stillThere: boolean;
      try {
        stillThere = (await kube.getRunPod(name)) !== null;
      } catch (err) {
        throw safeError(err, [], 'create run Job');
      }
      if (stillThere) {
        throw ApplicationFailure.create({
          type: 'RunJobStillPresent',
          nonRetryable: false,
          message: 'create run Job: the parked run Job is still being deleted',
        });
      }
    }
    if (!agentPackage) {
      throw ApplicationFailure.nonRetryable('the agent plugin is not installed', 'AgentPluginMissing');
    }
    const capabilities = agentPackage.manifest.capabilities;
    // An endpoint-type credential needs a model: the endpoint has no default to fall back to.
    if (stored && d.model === '' && capabilities.baseUrl?.requiredFor.includes(stored.type)) {
      throw ApplicationFailure.nonRetryable('choose a model for this endpoint');
    }
    // The effort was checked when the rule was saved, but the agent can have changed kind since: fail the run clearly.
    if (d.effort !== null && !capabilities.effortLevels.includes(d.effort)) {
      const allowed = capabilities.effortLevels.join(', ') || 'none';
      throw ApplicationFailure.nonRetryable(
        `effort ${d.effort} is not supported by ${d.agentKind}; allowed: ${allowed}`,
      );
    }
    const adapter = agentRuntimeOf(agentPackage);
    const signInType = capabilities.credentialTypes.find((c) => c.type === stored?.type && c.signInFile === true);
    // With the broker on, a sign-in file reaches the pod only as the agent's template of it, never as stored.
    const signInBrokered = deps.config.RUN_CREDENTIAL_BROKER === 'on' && signInType !== undefined;
    const cred = credentialSecretKeys(adapter, stored, d.credentialUpdatedAt);
    if (signInBrokered) delete cred[CREDENTIAL_FILE_KEY];
    // The version marker is not a secret: only the credential value (and what is inside it) is masked in errors.
    let known = stored ? [stored.value] : [];
    let plan: TokenRefreshPlan | undefined;
    let agentSignIn: TokenRefreshPlan | undefined;
    let delivered: { name: string; mode: string }[] = [];
    try {
      // The setup script does not run again on resume.
      const { id: runnerId, networkProfiles } = await runnerOf(ctx);
      const setupScript = resume ? null : await recordedSetupScript(ctx, runnerId);
      // Read fresh on every attempt and on resume. A value saved between attempts is picked up only for keys the
      // surviving Secret lacks; keys it already has keep their first value, so the Secret always matches what a live pod
      // already read (and what redaction knows). The values stay in this activity: secrets go into the run Secret,
      // plain values into the Job env.
      const projectEnv = await loadProjectEnv(db, deps.secrets, {
        orgId: ctx.orgId,
        projectId: ctx.projectId,
        runnerId,
      });
      known = [...known, ...secretValues(projectEnv.secrets), ...secretValues(projectEnv.setupOnly)];
      // Plugins install in `setup`, under the Setup profile, only where no Setup only secret is beside them and the
      // agent's install runs no code. Without a script such a fresh start gets that container only when Agent run is not
      // Full: a Full agent installs them itself, and the pod stays the plain one (ADR 0107).
      const pluginsInSetup =
        !resume &&
        adapter.installsPluginsWithoutRunningCode === true &&
        Object.keys(projectEnv.setupOnly).length === 0 &&
        (setupScript !== null || networkProfiles.agent.level !== 'full');
      // Only the containers this pod has: a profile no container runs under locks nothing and stays out of the policy.
      const containers: ContainerProfiles =
        setupScript !== null || pluginsInSetup ? { setup: 'setup', agent: 'agent' } : { agent: 'agent' };
      const lockedProfiles = lockedContainers(containers, networkProfiles);
      const locked = lockedProfiles !== null;
      // The script is untrusted text: keep it out of an error too (the failure reason is posted to the ticket).
      if (setupScript !== null && setupScript.length >= MIN_SECRET_LENGTH) known = [...known, setupScript];
      // Exposed secrets turned off for the org: refused before anything is minted or created, resumes included (BR-19).
      await refuseForbiddenExposed(db, { orgId: ctx.orgId, projectId: ctx.projectId, runnerId });
      const codeBound = await codeConnectionOf(ctx.orgId, d);
      const codeHost = codeBound.code();
      if (signInType && signInType.brokerVerified !== true && refusesUnverifiedSignIn(deps.config)) {
        const agentName = oneLine(d.agentName ?? agentPackage.manifest.displayName).slice(0, ACCOUNT_NAME_MAX);
        throw ApplicationFailure.nonRetryable(
          `Runs can't use the ${agentName} agent's ${signInType.label} sign-in here yet.`,
          'SignInNotVerified',
        );
      }
      // A sign-in near expiry is refreshed before the pod starts; the run keeps it alive from then on.
      let current = stored;
      if (signInBrokered && stored && d.agentId && adapter.signInExpiresAt && adapter.refreshSignIn) {
        agentSignIn = {};
        try {
          const fresh = await freshSignIn(
            { secrets: deps.secrets, clock, warn, lock },
            { orgId: ctx.orgId, agentId: d.agentId, baseUrl: d.baseUrl },
            adapter,
            agentPluginIdOf(d.agentKind),
          );
          if (fresh) {
            current = { ...stored, value: fresh.value };
            known = [...known, fresh.value];
            agentSignIn = signInPlan(fresh.expiresAt, clock);
          }
        } catch (err) {
          // The stored token is used as it is; the run's refresh tries again, soon since it is near expiry.
          if (!(err instanceof ApplicationFailure)) throw err;
          // A sign-in that must be set again and whose access token is expired (or has no known expiry) cannot run
          // an agent: fail the start with a reason the person sees, rather than a pod that fails on a CLI auth error.
          if (err.type === 'AgentSignInReauth') {
            const storedExpiry = adapter.signInExpiresAt({ type: stored.type, value: stored.value });
            if (storedExpiry === null || new Date(storedExpiry).getTime() <= clock.now().getTime()) throw err;
          }
          agentSignIn = { nextRefreshSeconds: TOKEN_REFRESH_RETRY_SECONDS };
        }
      }
      // A fork's head is code from outside the repository: it never runs in a pod that holds the project's credentials
      // (ADR 0107). Checked before anything is minted or created; a resumed pod checks nothing out.
      if (!resume && d.ticketKind === 'pr' && d.ticketRef !== null) {
        const source = codeHost.changeRequestSource
          ? await codeHost.changeRequestSource({ repoPath: d.repoPath, ref: d.ticketRef })
          : 'fork';
        if (source !== 'same_repo') throw new ForkChangeRequestError();
      }
      // The token stays inside this activity: it goes into the run Secret and nowhere else (ruling R19).
      const { token, expiresAt } = await codeHost.mintWorkspaceToken({ repoPath: d.repoPath });
      known = [...known, token];
      plan = { nextRefreshSeconds: nextRefreshDelaySeconds(new Date(expiresAt), clock.now()) };
      await warnPodEnvSkipped(ctx.orgId, ctx.runId, d, codeBound);
      const repoUrl = await codeHost.repoUrl({ repoPath: d.repoPath });
      // Setup only secrets reach the `setup` init container of a fresh start with a setup script, and nothing else.
      const setupOnlyDelivered = !resume && Boolean(setupScript) ? projectEnv.setupOnly : {};
      const setupOnlySecrets = Object.keys(setupOnlyDelivered).map((n) => ({ name: n, key: setupOnlyKey(n) }));
      // A resume delivers none, but what the setup script left on the volume may hold one and the agent can print it:
      // the run Secret, which the redaction list is read from, gets them again (no container references them).
      const setupOnlyData = Object.fromEntries(
        Object.entries(resume ? projectEnv.setupOnly : setupOnlyDelivered).map(([n, v]) => [setupOnlyKey(n), v]),
      );
      // The board's own credentials (ADR 0107): the agent reads the ticket and its comments itself, as they change,
      // through the broker when the board plugin declares pod access. A plugin that does not gets nothing in the pod.
      const brokerOn = deps.config.RUN_CREDENTIAL_BROKER === 'on';
      // A Gateway secret is held by the broker; with no broker it would have to reach the pod: stop instead (ADR 0107).
      if (!brokerOn && projectEnv.gateway.length > 0) {
        throw ApplicationFailure.nonRetryable(
          `the credential broker is off, so Gateway secrets cannot be delivered: ${projectEnv.gateway.map((g) => g.name).join(', ')}`,
          'GatewaySecretNeedsBroker',
        );
      }
      // The gateway of a locked pod reaches the broker's hosts through the broker: with none there is no locked pod.
      if (locked && !brokerOn) throw networkRefused();
      if (brokerOn && (!deps.grants || !deps.grantReader)) {
        throw ApplicationFailure.nonRetryable('the credential broker is on, but this worker has no grant store');
      }
      const run = podAccessRunOf(d);
      const codeAccess = brokerOn
        ? await codeBound.codePodAccess({ run, workspaceToken: token }).catch((err: unknown) => {
            if (!(err instanceof PodAccessInvalidError)) throw err;
            throw ApplicationFailure.nonRetryable(
              'the code plugin gave a malformed pod access declaration',
              'PodAccessInvalid',
            );
          })
        : null;
      const boardAccess = brokerOn ? await boardPodAccessOf(ctx.orgId, d) : null;
      let agentAccess: ReturnType<typeof parsePodAccess> = null;
      if (brokerOn && current) {
        try {
          agentAccess = parsePodAccess(adapter.podAccess?.({ credential: current, baseUrl: d.baseUrl }));
        } catch (err) {
          if (!(err instanceof PodAccessInvalidError)) throw err;
          throw ApplicationFailure.nonRetryable(
            'the agent plugin gave a malformed pod access declaration',
            'PodAccessInvalid',
          );
        }
        // A credential with no route would reach the pod as the real value: stop instead (ADR 0107).
        if (agentAccess === null && (adapter.credentialEnv(current.type) !== null || signInBrokered)) {
          throw ApplicationFailure.nonRetryable(
            'the credential broker is on, but this agent declares no pod access for this credential, so it has no route through the broker (one cause: the API address is not an http(s) URL)',
            'AgentPodAccessMissing',
          );
        }
      }
      const secretData: Record<string, string> = {
        [REPO_URL_KEY]: repoUrl,
        [WORKSPACE_TOKEN_KEY]: token,
        ...cred,
      };
      // With the broker on the real token never reaches the pod: a code plugin with no pod access for this run (none
      // declared, or no repository path) leaves a placeholder that matches nothing in the token file (BR-40).
      if (brokerOn) secretData[WORKSPACE_TOKEN_KEY] = newPlaceholder();
      // The credential broker (ADR 0107): the real values go into a grant the broker reads; the run Secret and the pod
      // hold placeholders, the broker's address (with this run's proxy key) and the run's CA certificate.
      let credentialEnvNames: string[] = [];
      let secretEnvNames: string[] = [];
      let broker: BrokerInput | undefined;
      let grant: Grant | undefined;
      let brokerKeys: Record<string, string> = {};
      let grantKept = false;
      const parts = [
        ...(codeAccess ? [{ partKey: 'code' as const, access: codeAccess }] : []),
        ...(boardAccess ? [{ partKey: 'board' as const, access: boardAccess }] : []),
        ...(agentAccess ? [{ partKey: 'agent' as const, access: agentAccess }] : []),
        ...projectEnv.gateway.map((g) => ({ partKey: `secret.${g.id}` as const, access: gatewayAccessOf(g) })),
      ];
      // A Gateway variable must not share its name with another variable of the pod.
      const taken = new Set([
        ...projectEnv.plain.map((e) => e.name),
        ...Object.keys(projectEnv.secrets),
        ...Object.keys(setupOnlyDelivered),
        ...Object.keys(secretData),
        // What the plugins declare: `compileGrant` would refuse the duplicate with an error that is retried.
        ...[codeAccess, boardAccess, agentAccess]
          .flatMap((a) => (a ? [...a.env, ...(a.vars ?? [])] : []))
          .map((e) => e.name),
      ]);
      for (const g of projectEnv.gateway) if (taken.has(g.name)) throw new ProjectEnvClashError(g.name);
      // A locked pod's gateway needs the broker even when no part of the run has a route.
      if (brokerOn && (parts.length > 0 || locked)) {
        const compiled = compileGrant({ parts, run });
        known = [...known, ...secretValues(compiled.values)];
        // Only when the worker can collect and the code host's plugin says how to read an id: without both, nothing
        // is collected and the grant has neither field (an older broker refuses them).
        const { commentReplies, changeRequestReplies } = compiled;
        const collect =
          deps.config.BROKER_COLLECT_URL !== undefined && commentReplies.length + changeRequestReplies.length > 0
            ? {
                collectKey: newCollectKey(),
                ...(commentReplies.length > 0 ? { commentReplies } : {}),
                ...(changeRequestReplies.length > 0 ? { changeRequestReplies } : {}),
              }
            : undefined;
        if (collect) known = [...known, collect.collectKey];
        const proxyBase = deps.config.BROKER_PROXY_URL;
        if (proxyBase === undefined) {
          throw ApplicationFailure.nonRetryable('the credential broker is on, but BROKER_PROXY_URL is not set');
        }
        const grantName = runGrantName(ctx);
        const proxyKey = newProxyKey();
        const proxyUrl = new URL(proxyBase);
        proxyUrl.username = grantName;
        proxyUrl.password = proxyKey;
        const ca = await createRunCa({ clock, validForMs: RUN_CA_VALID_MS });
        grant = {
          version: 1,
          orgId: ctx.orgId,
          projectId: ctx.projectId,
          subject: 'run',
          subjectId: ctx.runId,
          routes: compiled.routes,
          values: compiled.values,
          placeholders: compiled.placeholders,
          proxyKeySha256: hashProxyKey(proxyKey),
          ca,
          createdAt: now(),
          ...collect,
        };
        // The token file holds the code credential's placeholder, which git sends and the broker swaps. A code part
        // with no route for this run keeps a placeholder that matches nothing.
        const codeEnv = codeAccess?.env[0];
        const codeCredential =
          (codeEnv && !('template' in codeEnv) ? codeEnv.credentialId : undefined) ?? codeAccess?.credentials[0]?.id;
        const tokenPlaceholder =
          (codeCredential === undefined ? undefined : compiled.placeholders[`code:${codeCredential}`]) ??
          newPlaceholder();
        const agentEnvNames = new Set(agentAccess?.env.map((e) => e.name) ?? []);
        const placeholderEnv: { name: string; value: string }[] = [...compiled.vars];
        const swapped: Record<string, string> = {};
        for (const e of compiled.env) {
          // The agent's variable is already a secretKeyRef env: only the Secret's value changes.
          if (agentEnvNames.has(e.name) && Object.hasOwn(cred, e.name)) swapped[e.name] = e.value;
          else placeholderEnv.push(e);
        }
        // Fail closed: an agent credential key still holding its real value (the plugin's pod access names another
        // variable than the adapter's credentialEnv) would reach the pod as a secretKeyRef env (ADR 0105, 0107).
        const agentEnvKey = stored ? adapter.credentialEnv(stored.type) : null;
        // A filled template is a secret: it goes into the run Secret and reaches the pod by secretKeyRef.
        for (const e of compiled.secretEnv) swapped[e.name] = e.value;
        const carried = agentEnvKey ?? (signInBrokered ? CREDENTIAL_FILE_KEY : null);
        if (carried !== null && !Object.hasOwn(swapped, carried)) {
          throw ApplicationFailure.nonRetryable(
            'the credential broker is on, but this agent declares its pod access under another variable than the one that holds its credential, so the real value would reach the pod',
            'PodAccessInvalid',
          );
        }
        brokerKeys = {
          ...(codeAccess ? { [WORKSPACE_TOKEN_KEY]: tokenPlaceholder } : {}),
          ...swapped,
          [BROKER_PROXY_URL_KEY]: proxyUrl.toString(),
          [BROKER_CA_KEY]: ca.certPem,
        };
        const policy = networkPolicyOf(
          Object.fromEntries(Object.values(containers).map((profile) => [profile, networkProfiles[profile]])),
          alwaysReachable(
            parts.map((part) => ({ ...part, via: 'broker' as const })),
            run,
          ),
        );
        if (policy !== null) brokerKeys[NETWORK_POLICY_KEY] = JSON.stringify(policy);
        Object.assign(secretData, brokerKeys);
        broker = {
          placeholderEnv,
          hosts: grantHosts(compiled.routes),
          allowCidrs: deps.config.RUN_EGRESS_ALLOW_CIDRS,
        };
        credentialEnvNames = compiled.env.map((e) => e.name);
        secretEnvNames = compiled.secretEnv.map((e) => e.name);
        // A retry while this run's Job is already there keeps the grant and the Secret its pod was started with.
        grantKept = (await kube.getRunPod(name)) !== null && (await deps.grantReader?.readFresh(grantName)) !== null;
      }
      // A project secret must not overwrite a platform key of the run Secret (it would swap the agent credential).
      for (const key of Object.keys(projectEnv.secrets)) {
        if (Object.hasOwn(secretData, key)) throw new ProjectEnvClashError(key);
      }
      // A ticketless run (a schedule or Run now) has no ticket: its template can only name the repository.
      const prompt =
        d.ticketRef === null || d.ticketKind === null
          ? buildPrompt({
              ...promptSourceOf(d),
              ticket: null,
              repository: d.repoPath,
              template: d.promptTemplate ?? DEFAULT_SCHEDULE_PROMPT_TEMPLATE,
            })
          : buildPrompt({
              ...promptSourceOf(d),
              ticketKind: d.ticketKind,
              template: d.promptTemplate ?? DEFAULT_TICKET_PROMPT_TEMPLATE,
              ticketRef: d.ticketRef,
              ticketUrl: d.ticketUrl ?? '',
              repoPath: d.repoPath,
              args: d.args,
            });
      const job = buildRunJob({
        runId: ctx.runId,
        orgId: ctx.orgId,
        projectId: ctx.projectId,
        image: deps.config.RUNNER_IMAGE,
        prompt,
        checkoutRef: d.checkoutRef,
        // The credential keys become env only through secretKeyRef (never envFrom).
        credentialEnvKeys: [...new Set([...Object.keys(cred), ...secretEnvNames])],
        gitUsername: codeHost.gitCredentialUsername(),
        gitHost: new URL(repoUrl).host,
        cliTokenEnvName: codeHost.cliTokenEnvName(),
        maxTurns: d.maxTurns,
        agentEnv: [
          ...(credentialEnvNames.length > 0
            ? [{ name: 'AGENTDESK_CREDENTIAL_ENV', value: credentialEnvNames.join(',') }]
            : []),
          ...adapter.launchEnv({
            model: d.model,
            effort: d.effort,
            baseUrl: d.baseUrl,
            credentialType: stored?.type ?? null,
          }),
        ],
        ...(broker ? { broker } : {}),
        ...(lockedProfiles
          ? { locked: { allowCidrs: deps.config.RUN_EGRESS_ALLOW_CIDRS.join(','), profiles: lockedProfiles } }
          : {}),
        deadlineSeconds: opts.deadlineSeconds ?? ctx.timeoutSeconds,
        resume,
        ...(opts.note?.kind === 'continue'
          ? { continueTask: true as const }
          : {
              resumeNote: resume && opts.note ? resumeNoteText(opts.note, deps.config.RUN_POD_MEMORY_LIMIT) : undefined,
            }),
        botName: deps.config.BOT_NAME,
        botEmail: deps.config.BOT_EMAIL,
        author: resolveRunAuthor(
          await ownerAuthor(ctx.orgId, d),
          { name: deps.config.BOT_NAME, email: deps.config.BOT_EMAIL },
          codeHost,
        ),
        setupTimeoutSeconds: deps.config.RUN_SETUP_TIMEOUT_SECONDS,
        setupScript,
        runnerTools: codeHost.runnerTools,
        ...(codeHost.commentIdShapes ? { commentIdShapes: codeHost.commentIdShapes } : {}),
        ...(codeHost.changeRequestCommands ? { changeRequestCommands: codeHost.changeRequestCommands } : {}),
        // Reported by the pod only when nothing collects the run's created links, and the plugin can check a report.
        ...(codeHost.changeRequestOrigin && !(grant && collectsChangeRequests(grant))
          ? { reportCreatedChangeRequests: true }
          : {}),
        // Refused in the pod only when nothing collects the run's ids: broker off, or a grant with no collect key.
        ...(codeHost.commentCommands && !(grant && collects(grant))
          ? { commentCommands: codeHost.commentCommands }
          : {}),
        pod: runPodConfigFrom(deps.config),
        // The size the run reserved at the gate (read when it loaded), so the pod never outgrows its reservation. A
        // context recorded before the resource gate has none: it uses the project's current size.
        runnerSize: reservedRunnerSize(ctx.allocation) ?? d.runnerSize,
        projectEnv: { plain: projectEnv.plain, secretNames: Object.keys(projectEnv.secrets) },
        ...(setupOnlySecrets.length > 0 ? { setupOnlySecrets } : {}),
        ...(pluginsInSetup ? { pluginsInSetup } : {}),
      });
      // Asked before anything is written, so a refusal leaves nothing. A pod that is there already keeps its own lock.
      if (locked && !grantKept) {
        if (!(await kube.keepsPodResources(job))) throw networkRefused();
        // The Secret as the writes below leave it: a key that is there keeps its value, this grant's keys replace theirs.
        const there = (await kube.readSecret(name)) ?? {};
        if (!fitsSecret({ ...projectEnv.secrets, ...setupOnlyData, ...secretData, ...there, ...brokerKeys })) {
          throw networkRefused();
        }
      }
      // The repo URL carries no credential. The token is its own key, mounted as a file so a refresh reaches the
      // running pod (ADR 0107); only the repo URL and the agent credential become env vars.
      // Written before anything reads it back (the prompt redaction below) and before the Job exists.
      if (grant && !grantKept) await deps.grants?.write(grant);
      const projectSecretData = { ...projectEnv.secrets, ...setupOnlyData };
      await kube.ensureSecret(name, { ...projectSecretData, ...secretData }, runLabels(ctx));
      // A Secret left by a failed attempt holds that attempt's placeholders and proxy key: this grant's replace them.
      if (grant && !grantKept) await kube.replaceSecretData(name, brokerKeys);
      // A Secret left by a failed attempt keeps its old keys (create is a no-op on 409): add only the project secret
      // keys it lacks, so every secretKeyRef of the Job below finds its key. An existing value is never overwritten (a
      // surviving pod holds it and the redaction list is built from the Secret); platform keys are not touched.
      const existing = (await kube.readSecret(name)) ?? {};
      const missing = Object.fromEntries(
        Object.entries(projectSecretData).filter(([key]) => !Object.hasOwn(existing, key)),
      );
      if (Object.keys(missing).length > 0) await kube.replaceSecretData(name, missing);
      // A policy left by a failed Limited attempt would make this Full pod read as locked. A pod that is there keeps its
      // own lock.
      if (!locked && existing[NETWORK_POLICY_KEY] && (await kube.getRunPod(name)) === null) {
        await kube.replaceSecretData(name, { [NETWORK_POLICY_KEY]: '' });
      }
      // Recorded once (only while null), redacted with the same list as run output. The PROMPT env stays as built.
      const finalPrompt = redact(prompt, await redactionList(ctx));
      await withOrg(db, ctx.orgId, (tx) =>
        tx
          .update(runs)
          .set({ finalPrompt })
          .where(and(eq(runs.id, ctx.runId), isNull(runs.finalPrompt))),
      );
      delivered = [
        ...Object.keys(projectEnv.secrets).map((n) => ({ name: n, mode: 'exposed' })),
        ...Object.keys(setupOnlyDelivered).map((n) => ({ name: n, mode: 'setup_only' })),
        ...projectEnv.gateway.map((g) => ({ name: g.name, mode: 'gateway' })),
      ];
      // The per-run volume holds the workspace and the agent's home; it outlives the pod.
      await kube.ensureVolumeClaim(
        runVolumeName(ctx.runId),
        {
          size: deps.config.RUN_POD_WORKSPACE_SIZE_LIMIT,
          ...(deps.config.RUN_VOLUME_STORAGE_CLASS ? { storageClass: deps.config.RUN_VOLUME_STORAGE_CLASS } : {}),
        },
        runLabels(ctx),
      );
      try {
        await kube.ensureJob(job);
      } catch (err) {
        // Do not leave a Secret with a live token behind; the next attempt recreates it with a fresh token.
        await kube.deleteSecret(name).catch(() => undefined);
        if (!grantKept) await removeGrant(ctx).catch(() => undefined);
        throw err;
      }
    } catch (err) {
      if (err instanceof ForkChangeRequestError) {
        // Refused for good: the change request's head stays in its fork. Nothing was created yet.
        throw ApplicationFailure.nonRetryable(FORK_REFUSED_MESSAGE, 'ForkChangeRequest');
      }
      if (err instanceof ProjectEnvClashError) {
        // A name clash never clears by retrying. Only the variable name is in the message.
        await kube.deleteSecret(name).catch(() => undefined);
        await removeGrant(ctx).catch(() => undefined);
        throw ApplicationFailure.nonRetryable(
          `project env variable ${err.envName} clashes with a platform variable or another entry; rename it`,
          'ProjectEnvClash',
        );
      }
      throw pluginFailure(err, known, 'create run Job');
    }
    // Names and modes only, never a value; the union across the run's pod starts (a resume adds, never drops).
    await withOrg(db, ctx.orgId, async (tx) => {
      const [row] = await tx.select({ d: runs.deliveredSecrets }).from(runs).where(eq(runs.id, ctx.runId));
      const union = new Map((row?.d ?? []).map((e) => [`${e.mode}:${e.name}`, e]));
      for (const e of delivered) union.set(`${e.mode}:${e.name}`, e);
      await tx
        .update(runs)
        .set({ jobName: name, deliveredSecrets: [...union.values()] })
        .where(eq(runs.id, ctx.runId));
    });
    return agentSignIn ? { ...plan, agentSignIn } : plan;
  }

  // ---- postComment

  function runLink(ctx: RunContext, d: RunDetails): string {
    const origin = deps.config.PUBLIC_ORIGIN.replace(/\/+$/, '');
    return d.orgSlug
      ? `${origin}/o/${encodeURIComponent(d.orgSlug)}/p/${ctx.projectId}/runs/${d.number}`
      : `${origin}/api/runs/${ctx.runId}`;
  }

  function duration(d: RunDetails): string | null {
    if (!d.startedAt) return null;
    const end = d.finishedAt ?? clock.now();
    const s = Math.max(0, Math.round((end.getTime() - d.startedAt.getTime()) / 1000));
    const m = Math.floor(s / 60);
    return m > 0 ? `${m} min ${s % 60} s` : `${s} s`;
  }

  function commentText(
    ctx: RunContext,
    d: RunDetails,
    kind: CommentKind,
    fd: FinishDetails | undefined,
    secrets: string[],
  ) {
    const link = runLink(ctx, d);
    if (kind === 'queued') {
      return `Agent Desk queued run #${d.number} (\`/${oneLine(d.command ?? '')}\`): every execution slot for this project is in use. It will start as soon as one is free.\n\nFollow it here: ${link}`;
    }
    if (kind === 'start') {
      const via = d.prompt !== null ? 'custom prompt' : `skill \`${oneLine(d.skillName ?? '')}\``;
      return `Agent Desk started run #${d.number} (\`/${oneLine(d.command ?? '')}\`, ${via}).\n\nFollow it here: ${link}`;
    }
    if (kind === 'paused' && fd?.timeLimit) {
      const limit = limitText(ctx.timeoutSeconds);
      return fd.timeLimit.agentWaiting
        ? `Agent Desk run #${d.number} is paused: the agent is waiting for an answer, and its pod was stopped at the ${limit} time limit.\n\n${REPLY_HINT}\n\nOr resume it here: ${link}`
        : `Agent Desk run #${d.number} is paused: it reached the ${limit} time limit before the agent finished.\n\nResume it here: ${link}`;
    }
    if (kind === 'paused') {
      return `Agent Desk run #${d.number} is paused: the agent is waiting for an answer, and its pod was stopped after the idle time.\n\n${REPLY_HINT}\n\nOr resume it here: ${link}`;
    }
    if (kind === 'reply_failed') {
      return `Agent Desk run #${d.number} could not resume from your reply: its pod did not start. The run is still waiting for an answer.\n\nTry \`/reply\` again later, or resume it here: ${link}`;
    }
    if (kind === 'question') {
      // Fixed first line (never a command). The agent's note is quoted line by line so no line of it can start with `/`,
      // and every `@` gets a zero-width space after it so the quote cannot mention (ping) anyone from the bot account.
      // Capped by code points, so a surrogate pair is never split.
      const note = [...redact(d.agentNote ?? '', secrets)]
        .slice(0, QUESTION_NOTE_CHARS)
        .join('')
        .trim()
        .replace(/@/g, `@${String.fromCharCode(0x200b)}`);
      const quoted = note === '' ? [] : [...note.split(QUOTE_LINE_BREAK).map((l) => `> ${l}`.trimEnd()), ''];
      return [
        `Agent Desk run #${d.number} is waiting for your answer.`,
        '',
        ...quoted,
        `To answer, comment \`/reply <your answer>\` on this ticket, or open the run: ${link}`,
      ].join('\n');
    }
    const status = fd?.status ?? d.status;
    const took = duration(d);
    const setupFailed = fd?.failureStage === 'setup';
    const lines = setupFailed
      ? [`Agent Desk run #${d.number} failed during workspace setup; the agent did not start.`, '']
      : [`Agent Desk run #${d.number} finished: **${status}**${took ? ` after ${took}` : ''}.`, ''];
    if (fd?.exitCode !== undefined && !setupFailed) lines.push(`Exit code: ${fd.exitCode}`);
    if (fd?.failureReason) {
      lines.push(`Reason: ${oneLine(redact(fd.failureReason, secrets)).slice(0, COMMENT_REASON_CHARS)}`);
    }
    if (fd?.scrollbackTail) {
      const tail = redact(fd.scrollbackTail, secrets)
        .slice(-COMMENT_TAIL_CHARS)
        .replace(/`{3,}/g, (m) => m.split('').join('\u200b'));
      lines.push('', '<details><summary>Last output</summary>', '', '```', tail, '```', '', '</details>');
    }
    lines.push('', `Run: ${link}`);
    return lines.join('\n');
  }

  async function postComment(ctx: RunContext, kind: CommentKind, fd?: FinishDetails): Promise<void> {
    const d = await mustDetails(ctx.orgId, ctx.runId);
    // A suspended organization's tickets get nothing from its runs.
    if (d.orgStatus === 'suspended') return;
    // A ticketless run (a schedule or Run now run) has no ticket to comment on, in any comment kind (BR-23).
    if (d.ticketRef === null) return;
    const ticketRef = d.ticketRef;
    // The finish comment names the end status, so a re-opened run that ends differently posts again; the same status
    // does not. Marker without a status (written before statuses were recorded) counts as posted.
    const status = kind === 'finish' ? (fd?.status ?? d.status) : undefined;
    // A question is posted once per Needs-you entry: its marker is keyed by when the run became idle.
    // A failed reply resume is told every time (the earlier paused marker would silence it), keyed by when it failed.
    const key =
      kind === 'question'
        ? `question:${d.idleSince?.toISOString() ?? ''}`
        : kind === 'reply_failed'
          ? `reply_failed:${now()}`
          : kind === 'paused' && fd?.timeLimit
            ? // Its own marker per pause (each park stamps paused_at): neither an earlier idle pause nor an earlier time
              // limit of the run silences this one, and a retry of the same pause posts nothing twice.
              `paused:time_limit:${d.pausedAt?.toISOString() ?? ''}`
            : kind;
    const stored = d.outbox[key];
    if (stored !== undefined) {
      const storedStatus = FinishMarker.safeParse(stored).data?.status;
      if (status === undefined || storedStatus === undefined || storedStatus === status) return; // already posted
    }
    const secrets = await credentialValues(ctx);
    const text = commentText(ctx, d, kind, fd, secrets);
    let commentId: string;
    try {
      // The result goes where the ticket came from: the board connection, or on the code one the change request or the
      // repository issue (through that plugin's board part).
      if (d.ticketSide === 'code' && d.ticketKind === 'issue') {
        const connection = await codeConnectionOf(ctx.orgId, d);
        ({ commentId } = await connection.board().comment({ boardPath: d.repoPath, ref: ticketRef, text }));
      } else if (d.ticketSide === 'code') {
        const code = await codeOf(ctx.orgId, d);
        ({ commentId } = await code.commentOnChangeRequest({ repoPath: d.repoPath, ref: ticketRef, text }));
      } else {
        if (d.boardConnectionId === null) {
          throw ApplicationFailure.nonRetryable('the board connection of the project was not found');
        }
        const connection = await deps.host.load(ctx.orgId, d.boardConnectionId);
        if (!connection) throw ApplicationFailure.nonRetryable('the board connection of the project was not found');
        ({ commentId } = await connection.board().comment({ boardPath: d.boardPath, ref: ticketRef, text }));
      }
    } catch (err) {
      throw pluginFailure(err, secrets, `post ${kind} comment`);
    }
    // At least once: a crash between the post and this write posts again on retry.
    await withOrg(db, ctx.orgId, async (tx) => {
      const marker = JSON.stringify({ [key]: { commentId, at: now(), ...(status !== undefined && { status }) } });
      // Write only if nothing is stored yet, or (finish) the stored status is recorded and differs: a concurrent
      // retry of the same status loses this race and does not append a second event.
      const notYetPosted =
        status === undefined
          ? sql`not (${runs.outbox} ? ${key})`
          : sql`(not (${runs.outbox} ? ${key}) or ${runs.outbox} -> ${key} ->> 'status' is distinct from ${status} and ${runs.outbox} -> ${key} ? 'status')`;
      const updated = await tx
        .update(runs)
        .set({ outbox: sql`${runs.outbox} || ${marker}::jsonb` })
        .where(and(eq(runs.id, ctx.runId), notYetPosted))
        .returning({ id: runs.id });
      if (updated.length > 0) {
        await appendRunEvent(tx, ctx.orgId, { runId: ctx.runId, type: 'comment', payload: { kind, commentId } });
      }
    });
  }

  // ---- followPodLogs

  /** The run's events as the shared line-event store sees them. */
  const runEventTable = (ctx: RunContext, floor: number): LineEventTable<'lifecycle' | 'scrollback'> => ({
    lock: async (tx) => {
      await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, ctx.runId)).for('update');
    },
    hasLine: async (tx, types, line) => {
      const [dup] = await tx
        .select({ seq: runEvents.seq })
        .from(runEvents)
        .where(
          and(
            eq(runEvents.runId, ctx.runId),
            inArray(runEvents.type, [...types]),
            // A resumed pod's log starts again at line 1: only events since the latest start can be duplicates.
            gt(runEvents.seq, floor),
            sql`(${runEvents.payload} ->> 'line')::int = ${line}`,
          ),
        )
        .limit(1);
      return dup !== undefined;
    },
    append: async (tx, type, payload) =>
      (await appendRunEvent(tx, ctx.orgId, { runId: ctx.runId, type, payload })) !== null,
  });

  /** Inserts a lifecycle/scrollback row for log line `line` (since `floor`) unless one exists. Returns whether it inserted. */
  const storeLineEvent = (
    tx: Tx,
    ctx: RunContext,
    floor: number,
    type: 'lifecycle' | 'scrollback',
    line: number,
    payload: Record<string, unknown>,
  ): Promise<boolean> =>
    storeLineEventIn(tx, runEventTable(ctx, floor), ['lifecycle', 'scrollback'], type, line, payload);

  /**
   * Stores the origin of the agent's saved address, once per pod, so the run log shows it (BR-8). A launch line in the
   * pod's log only says when: any process there can print one (a setup script even before the runner does), so the
   * address is never taken from it. A run with no saved address stores nothing.
   */
  async function storeProviderAddress(ctx: RunContext, floor: number, line: number, secrets: string[]): Promise<void> {
    await withOrg(db, ctx.orgId, async (tx) => {
      await runEventTable(ctx, floor).lock(tx);
      const [first] = await tx
        .select({ seq: runEvents.seq })
        .from(runEvents)
        .where(
          and(
            eq(runEvents.runId, ctx.runId),
            eq(runEvents.type, 'lifecycle'),
            gt(runEvents.seq, floor),
            sql`${runEvents.payload} ->> 'kind' = 'provider_address'`,
          ),
        )
        .limit(1);
      if (first) return;
      const address = (await details(tx, ctx.orgId, ctx.runId))?.baseUrl;
      if (!address || !URL.canParse(address)) return;
      await storeLineEvent(tx, ctx, floor, 'lifecycle', line, {
        kind: 'provider_address',
        text: redact(`Provider address: ${new URL(address).origin}`, secrets),
      });
    });
  }

  /**
   * Seq of the run's latest `starting` status event: where the current pod's story begins (the first start, or the
   * latest resume). Log line numbers restart with every pod, so line dedupe and the `session_started` check only look
   * at events after it. 0 when none is stored.
   */
  async function latestStartSeq(ctx: RunContext): Promise<number> {
    const [row] = await withOrg(db, ctx.orgId, (tx) =>
      tx
        .select({ seq: sql<number>`coalesce(max(${runEvents.seq}), 0)::int` })
        .from(runEvents)
        .where(
          and(
            eq(runEvents.runId, ctx.runId),
            eq(runEvents.type, 'status'),
            sql`${runEvents.payload} ->> 'status' = 'starting'`,
          ),
        ),
    );
    return row?.seq ?? 0;
  }

  /**
   * What the stored run events say about the pre-agent phase: whether `session_started` was stored and, if not, whether
   * setup failed (a `setup_failed` / `setup_timed_out` event, or the runner's dedicated exit code 78). Reading the
   * database (not this attempt's memory) keeps the answer stable across activity retries.
   */
  async function findSetupState(
    ctx: RunContext,
    exitCode: number,
    floor: number,
  ): Promise<{ agentStarted: boolean; setup: { exitCode?: number } | null }> {
    const rows = await withOrg(db, ctx.orgId, (tx) =>
      tx
        .select({ payload: runEvents.payload })
        .from(runEvents)
        .where(
          and(
            eq(runEvents.runId, ctx.runId),
            eq(runEvents.type, 'lifecycle'),
            gt(runEvents.seq, floor),
            sql`${runEvents.payload} ->> 'kind' in ('setup_failed', 'setup_timed_out', 'session_started')`,
          ),
        )
        .orderBy(runEvents.seq),
    );
    const kinds = rows.map((r) => SetupMarkerPayload.safeParse(r.payload));
    if (kinds.some((k) => k.success && k.data.kind === 'session_started')) return { agentStarted: true, setup: null };
    const failed = kinds.find(
      (k) => k.success && (k.data.kind === 'setup_failed' || k.data.kind === 'setup_timed_out'),
    );
    if (failed?.success) {
      return {
        agentStarted: false,
        setup: failed.data.exitCode !== undefined ? { exitCode: failed.data.exitCode } : {},
      };
    }
    // The runner exits 78 on a setup failure; honour it even if the marker was lost.
    if (exitCode === SETUP_FAILED_EXIT_CODE) return { agentStarted: false, setup: { exitCode } };
    return { agentStarted: false, setup: null };
  }

  // The agent shares the container and can print a forged end line: the result is a hint, never authority.
  /**
   * The reason of the newest stored `session_ended` event after `floor`, if any. The entrypoint exits with the code it
   * prints, so a line whose code differs from the pod's real exit code (`exitCode`, when known) is not the runner's and
   * is ignored.
   */
  async function findEndReason(ctx: RunContext, floor: number, exitCode?: number): Promise<EndReason | undefined> {
    const [row] = await withOrg(db, ctx.orgId, (tx) =>
      tx
        .select({ payload: runEvents.payload })
        .from(runEvents)
        .where(
          and(
            eq(runEvents.runId, ctx.runId),
            eq(runEvents.type, 'lifecycle'),
            gt(runEvents.seq, floor),
            sql`${runEvents.payload} ->> 'kind' = 'session_ended'`,
          ),
        )
        .orderBy(desc(runEvents.seq))
        .limit(1),
    );
    const parsed = EndMarkerPayload.safeParse(row?.payload);
    if (!parsed.success) return undefined;
    if (exitCode !== undefined && parsed.data.code !== exitCode) return undefined;
    return parsed.data.reason;
  }

  /** Output already stored for the run (all passes and attempts): characters spent and whether it was truncated. */
  async function storedOutputBudget(ctx: RunContext): Promise<{ chars: number; truncated: boolean }> {
    const rows = await withOrg(db, ctx.orgId, (tx) =>
      tx
        .select({ payload: runEvents.payload })
        .from(runEvents)
        .where(
          and(
            eq(runEvents.runId, ctx.runId),
            eq(runEvents.type, 'lifecycle'),
            sql`${runEvents.payload} ->> 'kind' in ('setup_output', 'plugin_output')`,
          ),
        ),
    );
    return outputBudget(rows.map((r) => r.payload));
  }

  /** The branch lookups of one follow: a branch found once is not asked again, and a pod cannot drive more calls. */
  interface BranchLookups {
    left: number;
    found: Map<string, { url: string; ref: string }>;
    /** Lookups so far of a branch with no change request: at most MAX_BRANCH_MISSES each, so other branches still get a turn. */
    missed: Map<string, number>;
    /** The branches of the newest report, asked once more when the log ends. */
    newest: string[];
  }

  /**
   * The agent reported pushed branches (ADR 0108): every one the code plugin knows a change request for gets the
   * "Authorized by" line, and nothing else. A pushed branch never says who created a change request (ADR 0106). The
   * checkout ref is skipped (the branch the run started from is not its own work).
   * A plugin answer that is not an https URL is ignored, and a failed lookup only loses what was not yet found (the run
   * goes on), so nothing about it reaches the log but a fixed line.
   *
   * With `atLogEnd`, `branches` are asked whatever they missed before, only those with no change request yet, and one found
   * now gets the line only if it has none (the writer's `end`): an older run ending late keeps a newer run's name.
   */
  async function authorizePushedBranches(
    ctx: RunContext,
    branches: string[],
    authorizedBy: AuthorizedByWriter,
    lookups: BranchLookups,
    atLogEnd = false,
  ): Promise<void> {
    const d = await mustDetails(ctx.orgId, ctx.runId);
    let wanted = branches.filter((b) => b !== d.checkoutRef);
    if (atLogEnd) wanted = wanted.filter((b) => !lookups.found.has(b));
    else lookups.newest = wanted;
    if (wanted.length === 0) return;
    const changeRequests: { url: string; ref: string }[] = [];
    try {
      const code = await codeOf(ctx.orgId, d);
      for (const branch of wanted) {
        let known = lookups.found.get(branch);
        if (!known) {
          const missed = lookups.missed.get(branch) ?? 0;
          const spent = atLogEnd
            ? lookups.left === 0
            : lookups.left <= FINAL_BRANCH_LOOKUPS || missed >= MAX_BRANCH_MISSES;
          if (spent) continue;
          lookups.left -= 1;
          lookups.missed.set(branch, missed + 1);
          const found = await code.findChangeRequest({ repoPath: d.repoPath, branch });
          if (found && found.ref !== '' && URL.canParse(found.url) && new URL(found.url).protocol === 'https:') {
            known = { url: found.url, ref: found.ref };
            lookups.found.set(branch, known);
          }
        }
        if (known) changeRequests.push(known);
      }
    } catch {
      log.warn('find change request failed', { runId: ctx.runId });
    }
    for (const ref of new Set(changeRequests.map((c) => c.ref))) {
      if (atLogEnd) authorizedBy.foundAtEnd(ref);
      else await authorizedBy.pushed(ref);
    }
  }

  /** The "Authorized by" line of one follow: the run's owner, repository and code connection, read at each write. */
  const authorizedByWriterOf = (ctx: RunContext): AuthorizedByWriter =>
    createAuthorizedByWriter({
      load: async () => {
        const d = await mustDetails(ctx.orgId, ctx.runId);
        // A project moved to another repository since the run started: the run's change requests are not there.
        const moved =
          d.startedIn !== null &&
          (d.codeConnectionId !== d.startedIn.codeConnectionId || d.repoPath !== d.startedIn.repoPath);
        if (d.orgStatus === 'suspended' || moved) return null;
        const code = await codeOf(ctx.orgId, d);
        const author = resolveRunAuthor(
          await ownerAuthor(ctx.orgId, d),
          { name: deps.config.BOT_NAME, email: deps.config.BOT_EMAIL },
          code,
        );
        return { repoPath: d.repoPath, login: author.authorizedBy, code };
      },
      warn: () => warn('authorized by line not written', { runId: ctx.runId }),
    });

  async function followPodLogs(ctx: RunContext, opts: { resume?: boolean } = {}): Promise<FollowPodLogsResult> {
    const resume = opts.resume === true;
    // Read on first use (after the pod wait), once per attempt.
    let floorRead: Promise<number> | undefined;
    const floorOf = (): Promise<number> => (floorRead ??= latestStartSeq(ctx));
    let scrollbackTail: string | undefined;
    const textTail: string[] = [];
    // The pod's saved address is looked up once: any process there can print a launch-shaped line.
    let addressSought = false;
    let secrets: string[] = [];
    const secretList = createSecretAccumulator();
    // Transcript entries go to their own table, not run_events, so a replayed line is deduped by source id there.
    const transcriptSink = createTranscriptSink({
      db,
      orgId: ctx.orgId,
      runId: ctx.runId,
      now: () => clock.now(),
      warn: (msg, fields) => log.warn(msg, fields),
      ...(deps.timing?.transcriptFlushMs === undefined ? {} : { flushDelayMs: deps.timing.transcriptFlushMs }),
    });
    // Usage entries also go to their own table; a replayed line only raises counters (never lowers) there.
    const usageSink = createUsageSink({
      db,
      orgId: ctx.orgId,
      runId: ctx.runId,
      clock,
      warn: (msg, fields) => log.warn(msg, fields),
      agents: agentRegistry,
    });
    // Activity items go to run_activity (never run_events); the closure reads the secrets accumulated so far.
    const activitySink = createActivitySink({
      db,
      redact: (text) => redact(text, secrets),
      secrets: () => secrets,
      notify: notifyRunStatus,
      now: () => clock.now(),
      warn: (msg, fields) => log.warn(msg, fields),
    });
    const activityCtx = { orgId: ctx.orgId, projectId: ctx.projectId, runId: ctx.runId };
    // A scrollback block is only durable once stored as one row, so `durable` never moves past an unfinished block and
    // a new pass re-reads it from its begin line. The block is per pass.
    let block: ScrollbackBlock | null = null;
    const flushBlock = async (pass: FollowPass, lastIndex: number): Promise<void> => {
      if (!block) return;
      const text = redact(block.text(), secrets);
      const begin = block.begin;
      const truncated = block.truncated || !block.closed;
      const floor = await floorOf();
      await withOrg(db, ctx.orgId, (tx) => storeLineEvent(tx, ctx, floor, 'scrollback', begin, { text, truncated }));
      scrollbackTail = text.slice(-SCROLLBACK_TAIL_CHARS);
      block = null;
      pass.markDurable(lastIndex);
      pass.beat();
    };

    const tailText = (): string | undefined =>
      scrollbackTail ?? (textTail.length > 0 ? textTail.join('\n').slice(-SCROLLBACK_TAIL_CHARS) : undefined);

    const collection = startCollection(ctx);
    const authorizedBy = authorizedByWriterOf(ctx);
    const branchLookups: BranchLookups = {
      left: MAX_BRANCH_LOOKUPS,
      found: new Map(),
      missed: new Map(),
      newest: [],
    };
    const sites = followSites(ctx, () => secrets);
    const followed = followPodLog<FollowPodLogsResult>(
      {
        kube,
        clock,
        pendingLimitMs,
        pollMs,
        heartbeatMs,
        reconnectWindowMs,
      },
      {
        what: 'follow pod logs',
        // Fixed wording plus the classified cause code: never a raw error message.
        contact: {
          lost: (cause, at) =>
            appendContactEvent(ctx, at, `Lost contact with the cluster (${cause}). Retrying.`, 'contact_lost'),
          restored: (downMs, at) =>
            appendContactEvent(
              ctx,
              at,
              `Contact with the cluster restored after ${windowMinutes(downMs)} min.`,
              'contact_restored',
            ),
        },
        onContactLost: async () => {
          const pre = await findSetupState(ctx, -1, resume ? await floorOf() : 0);
          // Without a started agent there is no session to keep: a real failure, not retried.
          if (!pre.agentStarted) {
            throw ApplicationFailure.nonRetryable('lost contact with the cluster before the agent started');
          }
          const tail = tailText();
          return {
            done: {
              exitCode: -1,
              ...(tail !== undefined ? { scrollbackTail: tail } : {}),
              agentStarted: true,
              podLost: true as const,
              contactLost: true as const,
              lostText: `lost contact with the cluster for ${windowMinutes(reconnectWindowMs)} min`,
            },
          };
        },
        jobName: runJobName(ctx.runId),
        secrets: async () => {
          // Accumulates (bounded): a rotated token is added, recent earlier ones stay redacted.
          secrets = secretList.merge(await redactionList(ctx));
          return secrets;
        },
        storedBudget: () => storedOutputBudget(ctx),
        storeLifecycle: async (line, payload) => {
          const floor = await floorOf();
          await withOrg(db, ctx.orgId, (tx) => storeLineEvent(tx, ctx, floor, 'lifecycle', line, payload));
        },
        beginPass: () => {
          block = null;
        },
        onRawLine: async (_pass, line) => {
          if (!block) return false;
          // Everything after the begin marker is scrollback; the last end marker closes it (a pane line that looks
          // like a marker cannot end it early or fake a lifecycle event).
          const kind = parseLogLine(line).kind;
          if (kind === 'scrollback_end') block.markEnd();
          else if (!blockTakesLine(block, kind)) return false;
          block.push(line);
          return true;
        },
        onParsed: async (pass, parsed, line) => {
          const index = pass.index;
          // Transcript entries are stored in batches; any other line first stores the ones buffered before it, so the
          // durable line never passes an entry that is not stored (a retry re-reads from it).
          if (parsed.kind !== 'transcript') await transcriptSink.flush();
          const floor = await floorOf();
          if (parsed.kind === 'session_started') {
            // Only the runner's own marker starts the session; setup/plugin output is prefixed and parses as output.
            // `onlyFrom` keeps a replayed line harmless. A resumed run is not written `running`: the workflow
            // writes the state it was stopped in (`idle` or `done`) when it sees the signal below.
            await withOrg(db, ctx.orgId, async (tx) => {
              await storeLineEvent(tx, ctx, floor, 'lifecycle', index, { kind: parsed.kind, text: parsed.text });
              if (!resume) {
                await setRunStatusTx(
                  tx,
                  { orgId: ctx.orgId, runId: ctx.runId, status: 'running', at: now() },
                  { onlyFrom: ['starting'] },
                );
              }
            });
            // Also on a replayed line (a crash between the write and the signal): the workflow ignores a repeat.
            await deps.signaller.signalRun(ctx.runId, SIGNAL.sessionStarted);
          } else if (parsed.kind === 'session_ended' && parsed.end) {
            // Only the reason and the code are stored (never the line); read back in afterStream, so a retry keeps it.
            await withOrg(db, ctx.orgId, (tx) =>
              storeLineEvent(tx, ctx, floor, 'lifecycle', index, {
                kind: parsed.kind,
                reason: parsed.end?.reason,
                code: parsed.end?.code,
              }),
            );
            // Inside an unfinished scrollback block the durable line must not move (flushBlock does it); the event is
            // keyed by its line, so a replay dedupes.
            if (block) return 'skipDurable';
          } else if (parsed.kind === 'agent_state' && parsed.agent) {
            const agent = parsed.agent;
            const mapped = mapAgentState(agent.state);
            // The note is redacted with the run's secrets before it reaches the status row; the event keeps no note.
            // Redact the whole text first, then cap: cutting first could split a secret and leave a prefix behind.
            const agentNote = agent.note !== undefined ? toAgentNote(redact(agent.note, secrets)) : undefined;
            const { inserted, status } = await withOrg(db, ctx.orgId, async (tx) => {
              const ins = await storeLineEvent(tx, ctx, floor, 'lifecycle', index, {
                kind: 'agent_state',
                state: agent.state,
                source: agent.source ?? null,
                waitingOn: agent.waitingOn ?? null,
              });
              const [before] = await tx
                .select({ status: runs.status, waitingOn: runs.waitingOn })
                .from(runs)
                .where(eq(runs.id, ctx.runId));
              // A `working` line while already plainly running changes nothing: no duplicate status event.
              const unchanged =
                mapped.status === 'running' && before?.status === 'running' && before.waitingOn === mapped.waitingOn;
              if (ins && !unchanged) {
                await setRunStatusTx(
                  tx,
                  {
                    orgId: ctx.orgId,
                    runId: ctx.runId,
                    status: mapped.status,
                    waitingOn: mapped.waitingOn,
                    ...(agentNote !== undefined ? { agentNote } : {}),
                    at: now(),
                  },
                  { onlyFrom: ['starting', 'running', 'idle', 'done'] },
                );
              }
              const [cur] = await tx.select({ status: runs.status }).from(runs).where(eq(runs.id, ctx.runId));
              return { inserted: ins, status: cur?.status };
            });
            // A replayed line (crash after the write, before the signal) re-signals only while the run still shows
            // the status this line mapped to; the workflow ignores a signal that does not apply to its phase.
            if (inserted || status === mapped.status)
              await deps.signaller.signalRun(ctx.runId, SIGNAL.agentState, agent.state);
          } else if (parsed.kind === 'pushed_branches' && parsed.pushedBranches) {
            await authorizePushedBranches(ctx, parsed.pushedBranches, authorizedBy, branchLookups);
          } else if (parsed.kind === 'change_requests' && parsed.changeRequestRefs?.length) {
            // A change request was just created or edited: a pushed branch may have one now.
            branchLookups.missed.clear();
            await authorizedBy.reported(parsed.changeRequestRefs);
          } else if (parsed.kind === 'created_change_requests' && parsed.createdChangeRequestLinks?.length) {
            await collection.reportCreated(parsed.createdChangeRequestLinks);
          } else if (parsed.kind === 'posted_comments' && parsed.postedCommentIds?.length) {
            await storeCommentClaims(claimDeps, ctx, parsed.postedCommentIds, {
              source: 'hook',
              commandDigests: parsed.postedCommandDigests,
              awaitsBroker: await collection.awaitsBroker(),
            });
          } else if (parsed.kind === 'scrollback_begin') {
            block = new ScrollbackBlock(index, SCROLLBACK_MAX_CHARS);
            return 'skipDurable';
          } else if (parsed.kind === 'transcript' && parsed.transcript) {
            // Redacted and stored by the sink in batches (never written to run_events, logs or workflow history). While
            // entries wait in the buffer this line is not durable.
            await transcriptSink.buffer(parsed.transcript, secrets);
            if (transcriptSink.pending > 0) return 'skipDurable';
          } else if (parsed.kind === 'usage' && parsed.usage) {
            // Token counts only: stored by the sink, never written to run_events.
            await usageSink.store(parsed.usage, secrets);
          } else if (parsed.kind === 'activity' && parsed.line) {
            // Redacted, capped and stored by the sink; a replayed or older line is a no-op there.
            await activitySink.apply(activityCtx, parsed.line);
          } else if (parsed.kind === 'activity-dropped') {
            await activitySink.dropped(activityCtx);
          } else if (parsed.kind === 'text') {
            textTail.push(redact(line, secrets));
            if (textTail.length > TEXT_TAIL_LINES) textTail.shift();
            if (!addressSought && launchLineOrigin(line) !== undefined) {
              await storeProviderAddress(ctx, floor, index, secrets);
              addressSought = true;
            }
          }
          return undefined;
        },
        afterStream: async (pass) => {
          await pass.throwIfCancelled();
          await transcriptSink.flush();
          const exit = await waitForExit(ctx, pass.signal, pass.cluster);
          await pass.throwIfCancelled();
          // The log stream dropped while the container still runs: re-attach. An unfinished block is not stored; the
          // next pass re-reads it from its begin line (`durable` never passed it).
          if (exit === 'running') return 'reattach';
          const exitCode = 'code' in exit ? exit.code : exit;
          const podReason = exit.podReason;
          const networkFailed =
            'code' in exit &&
            (exit.lockStepFailed === true || (exit.code === ROOM_FAILED_EXIT_CODE && (await isLocked(ctx))));
          await flushBlock(pass, pass.index);
          await pass.flushPending();
          pass.markDurable(pass.index);
          pass.beat();
          // A change request may have been opened after the last report of its branch.
          // A failure here must not cost the last line check: a retry does not read these lines again.
          try {
            await authorizePushedBranches(ctx, branchLookups.newest, authorizedBy, branchLookups, true);
          } catch {
            log.warn('find change request failed', { runId: ctx.runId });
          }
          await authorizedBy.end();
          const pre = await findSetupState(
            ctx,
            typeof exitCode === 'object' ? -1 : exitCode,
            resume ? await floorOf() : 0,
          );
          const tail = tailText();
          if (typeof exitCode === 'object') {
            // A pod that vanished before the agent began is a real failure: keep it loud and not retryable.
            if (!pre.agentStarted) {
              throw ApplicationFailure.nonRetryable(exitCode.gone);
            }
            const lost = await findEndReason(ctx, resume ? await floorOf() : 0);
            return {
              done: {
                exitCode: -1,
                ...(tail !== undefined ? { scrollbackTail: tail } : {}),
                agentStarted: true,
                podLost: true as const,
                lostText: exitCode.gone,
                ...(podReason !== undefined ? { podReason } : {}),
                ...(lost ? { endReason: lost } : {}),
              },
            };
          }
          const endReason = await findEndReason(ctx, resume ? await floorOf() : 0, exitCode);
          // The runner exits 79 when the volume holds no started session: nothing to continue (not a setup failure).
          const resumeFailed = resume && exitCode === RESUME_FAILED_EXIT_CODE && !pre.agentStarted;
          return {
            done: {
              exitCode,
              ...(endReason ? { endReason } : {}),
              ...(podReason !== undefined ? { podReason } : {}),
              ...(networkFailed ? { networkFailed: true as const } : {}),
              ...(tail !== undefined ? { scrollbackTail: tail } : {}),
              agentStarted: pre.agentStarted,
              ...(resumeFailed ? { resumeFailed: true as const } : {}),
              ...(pre.setup && !resumeFailed ? { failureStage: 'setup' as const } : {}),
              ...(pre.setup?.exitCode !== undefined && !resumeFailed ? { setupExitCode: pre.setup.exitCode } : {}),
            },
          };
        },
      },
    );
    let podMayStillRun = true;
    try {
      const result = await followed;
      podMayStillRun = result.contactLost === true;
      return result;
    } catch (err) {
      // The pod runs without the limit it was built with: it must not run on.
      if (err instanceof ApplicationFailure && err.type === NETWORK_LIMIT_REFUSED) {
        await kube.deleteJob(runJobName(ctx.runId)).catch(() => {
          log.warn('delete unlimited run Job failed', { runId: ctx.runId });
        });
      }
      throw err;
    } finally {
      // A cancel, contact loss or error ends the pass without `afterStream`: store what is buffered before the activity
      // ends, instead of leaving it to the timer.
      try {
        await transcriptSink.flush();
      } finally {
        try {
          await sites.stop(podMayStillRun);
        } finally {
          await collection.stop();
        }
      }
    }
  }

  /** Whether the run's pod was started locked: only then does its Secret hold a network policy. */
  async function isLocked(ctx: RunContext): Promise<boolean> {
    return Boolean((await kube.readSecret(runJobName(ctx.runId)))?.[NETWORK_POLICY_KEY]);
  }

  /**
   * Reads the gateway log of a locked pod beside the follow of the pod. A read that fails or ends early is made again,
   * and the last one begins after the pod's follow ended: every line is in the table then. `stop(true)` gives up at
   * once, for a pod that may still run; the next follow reads the log from its start.
   */
  function followSites(ctx: RunContext, secrets: () => string[]): { stop(now: boolean): Promise<void> } {
    const abort = new AbortController();
    const ended = new AbortController();
    const sink = runBlockedSiteSink(db, { orgId: ctx.orgId, projectId: ctx.projectId, runId: ctx.runId });
    const read = async (): Promise<void> => {
      let wait = pollMs;
      while (!abort.signal.aborted) {
        const last = ended.signal.aborted;
        try {
          // A Full pod has no gateway, and this pod never gets one: there is nothing to come back for.
          if (!(await isLocked(ctx))) return;
          const pod = await kube.getRunPod(runJobName(ctx.runId));
          if (pod) {
            // Loaded before a line is read: the follow of the pod may not have its list yet. A failed load stores nothing.
            const loaded = await redactionList(ctx);
            await followBlockedSites({
              kube,
              podName: pod.name,
              signal: abort.signal,
              sink,
              redact: (text) => redact(text, [...new Set([...loaded, ...secrets()])]),
            });
          }
        } catch {
          // Never the error: it may quote the log. The run goes on; only its list of blocked sites is late.
          warn('read blocked sites failed', { runId: ctx.runId });
        }
        if (last) return;
        await sleep(wait, AbortSignal.any([abort.signal, ended.signal]));
        wait = Math.min(wait * 2, GATEWAY_LOG_RETRY_MAX_MS);
      }
    };
    const reading = read();
    return {
      async stop(now) {
        if (now) abort.abort();
        ended.abort();
        const timer = setTimeout(() => abort.abort(), GATEWAY_LOG_END_WAIT_MS);
        try {
          await reading;
        } finally {
          clearTimeout(timer);
        }
      },
    };
  }

  /**
   * The container's exit code once its log ended; 'running' when it still runs (the stream merely dropped);
   * `{ gone }` (the failure text) when the pod no longer exists or ended with no exit code. The caller decides whether
   * that is a failure (before `session_started`) or a lost pod.
   */
  async function waitForExit(
    ctx: RunContext,
    signal: AbortSignal,
    cluster: FollowPass['cluster'],
  ): Promise<
    { code: number; podReason?: string; lockStepFailed?: true } | 'running' | { gone: string; podReason?: string }
  > {
    const deadline = clock.now().getTime() + EXIT_WAIT_MS;
    // The kill reason of the last pod read, kept beside the code (and beside `gone`) when it is a plain word.
    let reason: string | undefined;
    for (;;) {
      const pod = await cluster(() => kube.getRunPod(runJobName(ctx.runId)));
      if (pod) reason = usablePodReason(pod.reason);
      const podReason = reason !== undefined ? { podReason: reason } : {};
      if (!pod) return { gone: 'the run pod disappeared before it reported an exit code', ...podReason };
      if (pod.exitCode !== null) return { code: pod.exitCode, ...podReason };
      // The containers behind a failed start step never run, so no exit code comes.
      if ((pod.lock?.failed === 'gateway' || pod.lock?.failed === 'tools') && pod.phase !== 'Running') {
        return { code: -1, lockStepFailed: true, ...podReason };
      }
      if (clock.now().getTime() > deadline) {
        if (pod.phase === 'Running') return 'running';
        const why = pod.reason ? `: ${oneLine(pod.reason).slice(0, ERROR_MESSAGE_MAX)}` : '';
        return { gone: `the run pod ended (${pod.phase}) without an exit code${why}`, ...podReason };
      }
      if (signal.aborted) return 'running';
      await sleep(pollMs, signal);
    }
  }

  // ---- endSession, deleteJob, ensureJobGone

  /** Runs a fixed argv in the pod and resolves with its exit code, or 0 when it did not close in time (nothing to learn). */
  async function execAndWait(podName: string, command: string[]): Promise<number> {
    const session = await kube.exec(podName, command, { tty: false });
    return new Promise<number>((resolve) => {
      const t = setTimeout(() => {
        session.close();
        resolve(0);
      }, EXEC_CLOSE_WAIT_MS);
      // The code is returned as is. For `agentdesk-end`, any non-zero code other than 127 means the request may not have
      // been made; this is not retried here, and the `ending` deadline (the Job is deleted) covers it.
      session.onClose((code) => {
        clearTimeout(t);
        resolve(code);
      });
    });
  }

  async function endSession(ctx: RunContext): Promise<void> {
    // Before the exec, so the page can say the session is ending as soon as the end begins. The first moment is kept on
    // a retry, and the status write that parks or finishes the run clears it.
    await withOrg(db, ctx.orgId, async (tx) => {
      const changed = await tx
        .update(runs)
        .set({ sessionEndingAt: clock.now() })
        .where(and(eq(runs.id, ctx.runId), isNull(runs.sessionEndingAt)))
        .returning({ id: runs.id });
      // No status or event changes, so the page would never hear of "pausing": wake the open streams (like every status
      // write does), in this same transaction and only when the column changed.
      if (changed.length > 0)
        await notifyRunStatus(tx, { orgId: ctx.orgId, runId: ctx.runId, seq: await currentSeq(tx, ctx.runId) });
    });
    try {
      const pod = await kube.getRunPod(runJobName(ctx.runId));
      if (!pod || pod.phase !== 'Running') return; // nothing to end
      // The fixed in-image command asks the runner to end the session. Exit 127 means an old pod image without it: then
      // (once) the old tmux kill. Remove the fallback 7 days after the new image is live.
      const code = await execAndWait(pod.name, [...END_COMMAND]);
      if (code === EXEC_NOT_FOUND) await execAndWait(pod.name, [...TMUX_KILL]);
    } catch (err) {
      throw clusterError(err, 'end session');
    }
  }

  /**
   * The failure for a cluster call (the Job delete, session end and cleanup run under an unlimited retry policy): an
   * HTTP 4xx other than 429 is permanent, so it must not be retried for ever; anything else is today's retryable error.
   */
  function clusterError(err: unknown, what: string): Error {
    const kind = classifyKubeError(err);
    return kind.kind === 'permanent' ? clusterRefused(what, kind.status) : safeError(err, [], what);
  }

  async function deleteJob(ctx: RunContext): Promise<void> {
    const name = runJobName(ctx.runId);
    // Read while the grant still exists: the last read of the broker's ids comes after the pod is gone.
    const collection = await readCollection(ctx);
    try {
      // The grant goes first: the broker stops serving the run's credentials before its pod is gone. A refused grant
      // removal still deletes the Job (the pod must not run to its deadline), then the error is thrown.
      try {
        await removeGrant(ctx);
      } finally {
        await kube.deleteJob(name);
        await kube.deleteSecret(name);
      }
    } catch (err) {
      throw clusterError(err, 'delete run Job');
    } finally {
      await collectLast(ctx, collection);
    }
  }

  /** Whole minutes of a duration, at least 1 (the contact event texts and the parked-run text). */
  function windowMinutes(ms: number): number {
    return Math.max(1, Math.round(ms / 60_000));
  }

  /** A `lifecycle` event about the cluster connection: fixed text, no line key (not tied to a log line). */
  async function appendContactEvent(
    ctx: RunContext,
    at: Date,
    text: string,
    kind: 'contact_lost' | 'contact_restored',
  ): Promise<void> {
    await withOrg(db, ctx.orgId, async (tx) => {
      const ev = await appendRunEvent(tx, ctx.orgId, {
        runId: ctx.runId,
        type: 'lifecycle',
        payload: { kind, text },
        ts: at,
      });
      if (!ev) throw ApplicationFailure.nonRetryable('run not found');
    });
  }

  async function recordEndingDeadline(ctx: RunContext, input: { scrollbackSaved: boolean; at: string }): Promise<void> {
    const ts = new Date(input.at);
    if (Number.isNaN(ts.getTime())) throw ApplicationFailure.nonRetryable('invalid timestamp');
    const text = `The session did not end in time; the pod was stopped.${input.scrollbackSaved ? '' : ' Final scrollback not saved.'}`;
    await withOrg(db, ctx.orgId, async (tx) => {
      const ev = await appendRunEvent(tx, ctx.orgId, {
        runId: ctx.runId,
        type: 'lifecycle',
        payload: { kind: 'ending_deadline', text },
        ts,
      });
      if (!ev) throw ApplicationFailure.nonRetryable('run not found');
    });
  }

  async function ensureJobGone(ctx: RunContext): Promise<void> {
    const name = runJobName(ctx.runId);
    const collection = await readCollection(ctx);
    try {
      try {
        await removeGrant(ctx);
      } finally {
        const pod = await kube.getRunPod(name);
        // A finished Job stays (ttlSecondsAfterFinished) for debugging; one still running is deleted.
        if (pod && pod.exitCode === null && pod.phase !== 'Succeeded' && pod.phase !== 'Failed')
          await kube.deleteJob(name);
        await kube.deleteSecret(name);
      }
    } catch (err) {
      throw clusterError(err, 'clean up run Job');
    } finally {
      await collectLast(ctx, collection);
    }
  }

  /** Deletes the run's volume claim; missing → success. Only the workflow's cleanup calls this. */
  async function deleteRunVolume(ctx: RunContext): Promise<void> {
    try {
      await kube.deleteVolumeClaim(runVolumeName(ctx.runId));
    } catch (err) {
      throw safeError(err, [], 'delete run volume');
    }
  }

  async function setIdleDeadline(
    ctx: RunContext,
    input: { idleEndsAt: string | null; extensionsUsed: number },
  ): Promise<void> {
    const idleEndsAt = input.idleEndsAt === null ? null : new Date(input.idleEndsAt);
    if (idleEndsAt && Number.isNaN(idleEndsAt.getTime())) {
      throw ApplicationFailure.nonRetryable('invalid timestamp');
    }
    await withOrg(db, ctx.orgId, async (tx) => {
      const written = await tx
        .update(runs)
        .set({ idleEndsAt, sessionExtensionsUsed: input.extensionsUsed })
        .where(and(eq(runs.id, ctx.runId), eq(runs.projectId, ctx.projectId)))
        .returning({ id: runs.id });
      if (written.length === 0) throw ApplicationFailure.nonRetryable('run not found');
      await notifyRunStatus(tx, { orgId: ctx.orgId, runId: ctx.runId, seq: await currentSeq(tx, ctx.runId) });
    });
  }

  async function extendTimeLimit(ctx: RunContext, input: { limits: number }): Promise<{ extended: boolean }> {
    const [project] = await withOrg(db, ctx.orgId, (tx) =>
      tx.select({ autoRequeue: projects.autoRequeue }).from(projects).where(eq(projects.id, ctx.projectId)),
    );
    if (!project?.autoRequeue) return { extended: false };
    try {
      // An absolute value counted from the pod start, so a retry changes nothing.
      await kube.setJobDeadline(runJobName(ctx.runId), input.limits * ctx.timeoutSeconds + 120);
    } catch (err) {
      // The cluster refuses for good: the run parks at its limit, files kept.
      if (classifyKubeError(err).kind === 'permanent') return { extended: false };
      throw safeError(err, [], 'extend time limit');
    }
    return { extended: true };
  }

  async function recordAutoRequeue(ctx: RunContext, input: { at: string }): Promise<void> {
    const ts = new Date(input.at);
    if (Number.isNaN(ts.getTime())) throw ApplicationFailure.nonRetryable('invalid timestamp');
    await withOrg(db, ctx.orgId, async (tx) => {
      const ev = await appendRunEvent(tx, ctx.orgId, {
        runId: ctx.runId,
        type: 'lifecycle',
        payload: { kind: 'auto_requeue', text: AUTO_REQUEUE_TEXT },
        ts,
      });
      if (!ev) throw ApplicationFailure.nonRetryable('run not found');
    });
  }

  const session = createSessionActivities({
    db,
    config: deps.config,
    signaller: deps.signaller,
    redactionValues: credentialValues,
  });

  return {
    loadRun: guarded('load run', loadRun),
    createRunSecretAndJob: guarded('create run Job', createRunSecretAndJob),
    refreshWorkspaceToken: guarded('refresh workspace token', refreshWorkspaceToken),
    refreshAgentSignIn: guarded('refresh agent sign-in', refreshAgentSignIn),
    postComment: guarded('post comment', postComment),
    followPodLogs: guarded('follow pod logs', followPodLogs),
    endSession: guarded('end session', endSession),
    deleteJob: guarded('delete run Job', deleteJob),
    recordEndingDeadline: guarded('record ending deadline', recordEndingDeadline),
    setIdleDeadline: guarded('set idle deadline', setIdleDeadline),
    extendTimeLimit: guarded('extend time limit', extendTimeLimit),
    recordAutoRequeue: guarded('record auto requeue', recordAutoRequeue),
    recordAutoResume: guarded('record auto resume', session.recordAutoResume),
    recordTicketReply: guarded('record ticket reply', session.recordTicketReply),
    ensureJobGone: guarded('clean up run Job', ensureJobGone),
    deleteRunVolume: guarded('delete run volume', deleteRunVolume),
    parkRun: guarded('park run', session.parkRun),
    endKeptSession: guarded('end kept session', session.endKeptSession),
    restoreParked: guarded('restore parked run', session.restoreParked),
  };
}
