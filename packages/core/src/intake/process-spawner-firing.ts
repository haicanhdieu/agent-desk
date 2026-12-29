import { and, eq, notInArray, sql } from 'drizzle-orm';
import {
  can,
  FINAL_RUN_STATUSES,
  parseTriggerConfig,
  runTriggerConfigColumns,
  toScheduledFor,
  type RulePausedReason,
  type RuleTriggerType,
} from '@agentdesk/contracts';
import {
  agents,
  connections,
  organization,
  projects,
  rules,
  runs,
  user,
  withOrg,
  type Db,
  type Tx,
} from '@agentdesk/db';
import { loadAccess } from '../access/load-access';
import type { RunPodConfig } from '../kube/job-spec';
import { loadPromptTemplate } from '../prompt-template-store';
import { effectiveRunnerSize, intakeRunner } from '../runners/resolve';
import { ConnectionUnavailableError } from '../providers/errors';
import type { PluginHost } from '../providers/host';
import type { ProviderRegistry } from '../providers/registry';
import { connectionHealth } from '../providers/to-dto';
import type { IntakeLogger } from './start-run';

/** One firing of a spawner: a schedule tick (`scheduledFor` set) or a Run now press (`actorUserId` set). */
export interface SpawnerFiringInput {
  orgId: string;
  projectId: string;
  spawnerId: string;
  scheduledFor: Date | null;
  source: 'schedule' | 'manual';
  /** The presser, for Run now only. */
  actorUserId?: string;
}

export type SpawnerFiringOutcome =
  | { outcome: 'started'; runId: string }
  | { outcome: 'skipped'; reason: 'gone' | 'off' | 'not_schedule' | 'active_run' }
  | { outcome: 'paused'; reason: RulePausedReason }
  | { outcome: 'duplicate' };

export interface SpawnerFiringDeps {
  db: Db;
  /** Binds the project's code connection to its plugin: the connection check and the checkout ref need it. */
  host: PluginHost;
  /** Called after the run row is committed. */
  startRun: (orgId: string, runId: string) => Promise<void>;
  /** The run pod limits (`RUN_POD_*`): a run on no runner size is recorded with the size these give it. */
  pod: RunPodConfig;
  log?: IntakeLogger;
}

/** The project's code side: what a ticketless run needs and what the connection check reads. */
async function loadCodeSide(tx: Tx, projectId: string) {
  const [row] = await tx
    .select({
      defaultBranch: projects.defaultBranch,
      codeConnectionId: projects.codeConnectionId,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!row || row.codeConnectionId === null) return null;
  const [conn] = await tx
    .select({ provider: connections.provider, status: connections.status, capabilities: connections.capabilities })
    .from(connections)
    .where(eq(connections.id, row.codeConnectionId))
    .limit(1);
  return conn ? { defaultBranch: row.defaultBranch, connection: conn } : null;
}

/**
 * Why a spawner cannot start a run now, or null. Derived, never stored: the org is suspended, the code connection
 * needs reconnecting or its plugin is gone, or (schedule kind only) the owner is null or lacks `run:create` here.
 */
export async function spawnerPauseReason(
  tx: Tx,
  s: {
    orgId: string;
    projectId: string;
    triggerType: RuleTriggerType;
    ownerUserId: string | null;
    registry: ProviderRegistry;
  },
): Promise<RulePausedReason | null> {
  const [org] = await tx
    .select({ status: organization.status })
    .from(organization)
    .where(eq(organization.id, s.orgId))
    .limit(1);
  if (org?.status === 'suspended') return 'org_suspended';
  const side = await loadCodeSide(tx, s.projectId);
  if (!side || connectionHealth(side.connection, s.registry) !== 'working') return 'connection';
  if (s.triggerType === 'schedule') {
    if (s.ownerUserId === null) return 'owner_cannot_run';
    if (!can(await loadAccess(tx, s.ownerUserId), 'run:create', { projectId: s.projectId })) return 'owner_cannot_run';
  }
  return null;
}

/**
 * Starts a ticketless run for one firing of a schedule spawner, or says why not. The whole decision runs in one
 * transaction holding the spawner's row lock, so a tick, a retry and a Run now press never start two runs.
 */
export async function processSpawnerFiring(
  deps: SpawnerFiringDeps,
  input: SpawnerFiringInput,
): Promise<SpawnerFiringOutcome> {
  const { orgId, projectId, spawnerId } = input;
  const scheduledFor = input.scheduledFor === null ? null : toScheduledFor(input.scheduledFor);
  const result = await withOrg(deps.db, orgId, (tx) => decide(deps, tx, input, scheduledFor));
  const fields = { orgId, projectId, spawnerId, scheduledFor };
  if (result.outcome === 'started') {
    deps.log?.info?.({ ...fields, outcome: 'started', runId: result.runId }, 'spawner fired');
    await deps.startRun(orgId, result.runId);
  } else {
    const detail = 'reason' in result ? { reason: result.reason } : {};
    deps.log?.info?.({ ...fields, outcome: result.outcome, ...detail }, 'spawner firing skipped');
  }
  return result;
}

async function decide(
  deps: SpawnerFiringDeps,
  tx: Tx,
  input: SpawnerFiringInput,
  scheduledFor: string | null,
): Promise<SpawnerFiringOutcome> {
  const { orgId, projectId, spawnerId } = input;
  // The row lock serialises every firing of this spawner until commit.
  const [rule] = await tx
    .select()
    .from(rules)
    .where(and(eq(rules.id, spawnerId), eq(rules.orgId, orgId), eq(rules.projectId, projectId)))
    .for('update')
    .limit(1);
  if (!rule || rule.triggerConfig === null) return { outcome: 'skipped', reason: 'gone' };
  if (rule.triggerType !== 'schedule') return { outcome: 'skipped', reason: 'not_schedule' };
  const trigger = parseTriggerConfig(rule.triggerType, rule.triggerConfig);
  if (trigger.type !== 'schedule') return { outcome: 'skipped', reason: 'not_schedule' };
  // Run now on an Off spawner proceeds; a tick on one is skipped, never caught up.
  if (!rule.enabled && input.source === 'schedule') return { outcome: 'skipped', reason: 'off' };

  // Run now is the presser's run: they replace the owner for the check, the run and the frozen name.
  const runnerId = input.source === 'manual' ? (input.actorUserId ?? null) : rule.ownerUserId;
  const paused = await spawnerPauseReason(tx, {
    orgId,
    projectId,
    triggerType: trigger.type,
    ownerUserId: runnerId,
    registry: deps.host.registry,
  });
  if (paused) return { outcome: 'paused', reason: paused };
  if (runnerId === null) return { outcome: 'paused', reason: 'owner_cannot_run' };

  // A retried tick finds its own run: the same fire time is a duplicate even while that run is still active.
  if (scheduledFor !== null) {
    const [same] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.ruleId, spawnerId), sql`${runs.triggerConfig}->>'scheduledFor' = ${scheduledFor}`))
      .limit(1);
    if (same) return { outcome: 'duplicate' };
  }
  const [active] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.ruleId, spawnerId), notInArray(runs.status, [...FINAL_RUN_STATUSES])))
    .limit(1);
  if (active) return { outcome: 'skipped', reason: 'active_run' };

  const side = await loadCodeSide(tx, projectId);
  const codePart = side && deps.host.registry.get(side.connection.provider)?.runtime().code;
  if (!side || !codePart) throw new ConnectionUnavailableError('no installed plugin serves code for this project');
  const checkoutRef = codePart.checkoutRef({
    kind: 'issue',
    ref: '',
    ...(side.defaultBranch !== null ? { defaultBranch: side.defaultBranch } : {}),
  });

  // Freeze the agent (the spawner's, else the project's default as it is now), its name, the model and the effort.
  const [agent] = await tx
    .select({ id: agents.id, name: agents.name, model: agents.model })
    .from(agents)
    .where(
      and(
        eq(agents.projectId, projectId),
        rule.agentId === null ? eq(agents.isDefault, true) : eq(agents.id, rule.agentId),
      ),
    )
    .limit(1);
  if (!agent)
    throw new Error('no agent to run on: the spawner agent is not in this project or the project has no default');
  // Freeze the runner (the spawner's, else the project's default as it is now) and its name.
  const runner = await intakeRunner(tx, { projectId, runnerId: rule.runnerId });
  const [person] = await tx.select({ name: user.name }).from(user).where(eq(user.id, runnerId)).limit(1);
  const promptTemplate = await loadPromptTemplate(tx, 'schedule');

  const [run] = await tx
    .insert(runs)
    .values({
      orgId,
      projectId,
      ruleId: rule.id,
      agentId: agent.id,
      agentName: agent.name,
      runnerId: runner?.id ?? null,
      runnerName: runner?.name ?? null,
      runnerSize: runner ? effectiveRunnerSize(runner.size, deps.pod) : null,
      model: rule.model ?? agent.model,
      effort: rule.effort ?? null,
      ...runTriggerConfigColumns({
        type: 'schedule',
        cron: trigger.cron,
        timeZone: trigger.timeZone,
        ...(scheduledFor === null ? {} : { scheduledFor }),
      }),
      ruleName: rule.name,
      command: null,
      args: null,
      skillName: rule.skillName,
      prompt: rule.prompt,
      // The worker builds the prompt from this snapshot, so a later template save changes only later runs.
      promptTemplate,
      ticketRef: null,
      ticketKind: null,
      ticketSide: 'code',
      ticketLabels: [],
      checkoutRef,
      status: 'queued',
      triggerSource: input.source,
      triggeredBy: person?.name ?? null,
      triggeredByExternalId: null,
      ownerUserId: runnerId,
    })
    .returning({ id: runs.id });
  if (!run) throw new Error('run insert returned no row');
  return { outcome: 'started', runId: run.id };
}
