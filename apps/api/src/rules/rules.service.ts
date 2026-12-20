import { ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Client } from '@temporalio/client';
import { and, asc, eq, gte, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { agents, projects, rules, runners, runs, withOrg, type Db, type Tx } from '@agentdesk/db';
import {
  DEFAULT_TICKET_PROMPT_TEMPLATE,
  PROMPT_PREVIEW_VALUES,
  nextFireTimes,
  pageWindow,
  parseTriggerConfig,
  toPage,
  triggerConfigColumns,
  type Page,
  type ListRulesQuery,
  type PromptPreviewDto,
  type CreateRuleRequest,
  type RuleDto,
  type RunNowResponse,
  type RulePausedReason,
  type TriggerConfig,
  type UpdateRuleRequest,
} from '@agentdesk/contracts';
import {
  loadTicketPromptTemplate,
  processSpawnerFiring,
  renderPromptTemplate,
  runPodConfigFrom,
  SkillNotFoundError,
  spawnerPauseReason,
  startRunWorkflow,
  type AgentRegistry,
  type PluginHost,
  type SpawnerFiringDeps,
} from '@agentdesk/core';
import { recordAuditChange } from '../audit/audit-changes';
import type { OrgContext } from '../auth/org-context';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { foreignKeyViolationConstraint, isUniqueViolation, uniqueViolationConstraint } from '../common/pg-errors';
import { ConflictProblemException, UnprocessableProblemException } from '../common/zod-validation';
import { AGENT_REGISTRY } from '../plugins/plugins.module';
import { PLUGIN_HOST } from '../providers/plugin-host.module';
import { SkillsService } from '../skills/skills.service';
import { TEMPORAL_CLIENT } from '../temporal/temporal-client.module';
import { SpawnerSchedules } from './spawner-schedules';

type RuleRow = typeof rules.$inferSelect;

/** The rules -> agents foreign key (packages/db migration 0000): the one 23503 that means the agent was deleted. */
const RULE_AGENT_FK = 'rules_agent_id_agents_id_fk';
/** The rules -> runners foreign key (migration 0081): the one 23503 that means the runner was deleted. */
const RULE_RUNNER_FK = 'rules_runner_id_runners_id_fk';
const RULE_NAME_KEY = 'rules_project_name_lower_key';

const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** The text a Paused spawner gives when Run now is refused (the reason code rides in the error pointer). */
const PAUSE_DETAIL: Record<RulePausedReason, string> = {
  org_suspended: 'The organization is suspended.',
  connection: "The project's connection needs attention.",
  owner_cannot_run: 'The spawner owner can no longer start runs.',
};

/**
 * The old trigger columns, still written for the previous app version and read by no new code. A schedule spawner has
 * no command: the column is null and `target` / `label_filter` keep their defaults.
 */
function legacyColumns(
  t: TriggerConfig,
): Pick<typeof rules.$inferInsert, 'command' | 'labelFilter' | 'target'> | { command: null } {
  return t.type === 'command'
    ? { command: t.command, labelFilter: t.labelFilter, target: t.target }
    : { command: null };
}

/** The command of a command spawner; '' for a schedule one (it is named by its own name). */
function commandOf(t: TriggerConfig): string {
  return t.type === 'command' ? t.command : '';
}

/** True while the spawner has a Temporal Schedule: schedule kind and On. */
function hasSchedule(trigger: TriggerConfig | null, enabled: boolean): boolean {
  return trigger?.type === 'schedule' && enabled;
}

/** 409 for a unique violation: a taken name points at /name, anything else (a command, old or new key) at the command. */
function duplicateOf(err: unknown): ConflictProblemException {
  if (uniqueViolationConstraint(err) === RULE_NAME_KEY) {
    return new ConflictProblemException('Name already used', [{ pointer: '/name', detail: 'Name already used' }]);
  }
  return new ConflictProblemException('Command already used', [
    { pointer: '/trigger/command', detail: 'Command already used' },
  ]);
}

@Injectable()
export class RulesService {
  private readonly log = new Logger(RulesService.name);
  private readonly firing: SpawnerFiringDeps;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(SkillsService) private readonly skills: SkillsService,
    @Inject(AGENT_REGISTRY) private readonly registry: AgentRegistry,
    @Inject(PLUGIN_HOST) private readonly host: PluginHost,
    @Inject(TEMPORAL_CLIENT) temporal: Client,
    @Inject(SpawnerSchedules) private readonly schedules: SpawnerSchedules,
    @Inject(CONFIG) config: Config,
  ) {
    const log = {
      warn: (obj: object, msg: string) => this.log.warn(`${msg} ${JSON.stringify(obj)}`),
      info: (obj: object, msg: string) => this.log.log(`${msg} ${JSON.stringify(obj)}`),
    };
    this.firing = {
      db,
      host,
      log,
      pod: runPodConfigFrom(config),
      startRun: async (orgId, runId) => void (await startRunWorkflow(temporal.workflow, db, orgId, runId, log)),
    };
  }

  /** Schedule sync is best effort: a Temporal failure never fails the save (the firing re-reads the row). */
  private async bestEffort(what: string, spawnerId: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.log.warn(`${what} failed for spawner ${spawnerId}: ${err instanceof Error ? err.name : 'unknown error'}`);
    }
  }

  /**
   * Makes the Temporal Schedule match the saved spawner, after commit. No call when it had none and has none (an Off
   * spawner edited, a command spawner saved).
   */
  private async syncSchedule(
    org: OrgContext,
    saved: Pick<RuleDto, 'id' | 'projectId' | 'enabled' | 'trigger'>,
    hadSchedule: boolean,
  ): Promise<void> {
    if (!hadSchedule && !hasSchedule(saved.trigger, saved.enabled)) return;
    const trigger = saved.trigger;
    await this.bestEffort('sync schedule', saved.id, () =>
      this.schedules.sync({
        orgId: org.orgId,
        projectId: saved.projectId,
        spawnerId: saved.id,
        triggerType: trigger.type,
        enabled: saved.enabled,
        cron: trigger.type === 'schedule' ? trigger.cron : null,
        timeZone: trigger.type === 'schedule' ? trigger.timeZone : null,
      }),
    );
  }

  /**
   * Why each spawner cannot start a run now, or null. Derived on every read. The org, connection and owner access are
   * read once per distinct project and owner, not once per row.
   */
  private async pausedFor(
    tx: Tx,
    items: { row: RuleRow; trigger: TriggerConfig }[],
  ): Promise<Map<string, RulePausedReason | null>> {
    const cache = new Map<string, RulePausedReason | null>();
    const out = new Map<string, RulePausedReason | null>();
    for (const { row, trigger } of items) {
      const key = `${row.projectId}|${trigger.type}|${trigger.type === 'schedule' ? (row.ownerUserId ?? '') : ''}`;
      if (!cache.has(key)) {
        cache.set(
          key,
          await spawnerPauseReason(tx, {
            orgId: row.orgId,
            projectId: row.projectId,
            triggerType: trigger.type,
            ownerUserId: row.ownerUserId,
            registry: this.host.registry,
          }),
        );
      }
      out.set(row.id, cache.get(key) ?? null);
    }
    return out;
  }

  /** The live name of each runner the rows name, by runner id. */
  private async runnerNames(tx: Tx, rows: RuleRow[]): Promise<Map<string, string>> {
    const ids = [...new Set(rows.flatMap((r) => (r.runnerId === null ? [] : [r.runnerId])))];
    if (ids.length === 0) return new Map();
    const found = await tx.select({ id: runners.id, name: runners.name }).from(runners).where(inArray(runners.id, ids));
    return new Map(found.map((r) => [r.id, r.name]));
  }

  private async statsFor(tx: Tx, ruleIds: string[]): Promise<Map<string, { runs30d: number; lastRunAt: Date | null }>> {
    const out = new Map<string, { runs30d: number; lastRunAt: Date | null }>();
    if (ruleIds.length === 0) return out;
    const since = new Date(Date.now() - WINDOW_MS);
    const rows = await tx
      .select({
        ruleId: runs.ruleId,
        runs30d: sql<number>`count(*) filter (where ${gte(runs.queuedAt, since)})::int`,
        lastRunAt: sql<Date | null>`max(${runs.queuedAt})`,
      })
      .from(runs)
      .where(inArray(runs.ruleId, ruleIds))
      .groupBy(runs.ruleId);
    for (const r of rows) {
      if (r.ruleId)
        out.set(r.ruleId, { runs30d: r.runs30d, lastRunAt: r.lastRunAt === null ? null : new Date(r.lastRunAt) });
    }
    return out;
  }

  /**
   * The trigger of a row, parsed from `trigger_type` and `trigger_config` (the old columns are never read). Null for
   * a row whose `trigger_config` is null (written by the previous app version after the backfill) or unreadable: such
   * a row is left out of the list with a warning.
   */
  private readTrigger(row: RuleRow): TriggerConfig | null {
    if (row.triggerConfig === null) {
      this.log.warn(`spawner ${row.id} left out: no trigger_config`);
      return null;
    }
    try {
      return parseTriggerConfig(row.triggerType, row.triggerConfig);
    } catch {
      this.log.warn(`spawner ${row.id} left out: unreadable trigger_config`);
      return null;
    }
  }

  /** Name, trigger and the other fields an audit row records for a spawner (never prompt text). */
  private auditView(row: RuleRow): Record<string, unknown> {
    return {
      name: row.name,
      trigger: this.readTrigger(row),
      enabled: row.enabled,
      kind: row.prompt !== null ? 'prompt' : 'skill',
      skillName: row.skillName,
      model: row.model,
      effort: row.effort,
    };
  }

  private toDto(
    row: RuleRow,
    trigger: TriggerConfig,
    stats: { runs30d: number; lastRunAt: Date | null } | undefined,
    paused: RulePausedReason | null,
    runnerName: string | null,
  ): RuleDto {
    // The next fire of a schedule spawner that is On and not Paused.
    const nextRun =
      trigger.type === 'schedule' && row.enabled && paused === null
        ? nextFireTimes(trigger.cron, trigger.timeZone, { now: new Date(), count: 1 })[0]
        : undefined;
    return {
      id: row.id,
      projectId: row.projectId,
      // A null name (a row written before the backfill) reads as the command.
      name: row.name ?? (trigger.type === 'command' ? trigger.command : ''),
      trigger,
      agentId: row.agentId,
      model: row.model,
      effort: row.effort,
      kind: row.prompt !== null ? 'prompt' : 'skill',
      skillName: row.skillName,
      prompt: row.prompt,
      enabled: row.enabled,
      paused: paused === null ? null : { reason: paused },
      runnerId: row.runnerId,
      runnerName: row.runnerId === null ? null : runnerName,
      stats: {
        runs30d: stats?.runs30d ?? 0,
        lastRunAt: stats?.lastRunAt?.toISOString() ?? null,
        nextRunAt: nextRun?.toISOString() ?? null,
      },
    };
  }

  async promptPreview(org: OrgContext, projectId: string): Promise<PromptPreviewDto> {
    return withOrg(this.db, org.orgId, async (tx) => {
      const [project] = await tx
        .select({ repoPath: projects.repoPath })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      if (!project) throw new NotFoundException('Project not found');
      // The active template (saved, else the built-in default) rendered with sample values: no credential read, no network.
      const template = (await loadTicketPromptTemplate(tx)) ?? DEFAULT_TICKET_PROMPT_TEMPLATE;
      const text = renderPromptTemplate(template, {
        ...PROMPT_PREVIEW_VALUES,
        repository: project.repoPath === '' ? PROMPT_PREVIEW_VALUES.repository : project.repoPath,
      });
      return { systemLines: text.split('\n') };
    });
  }

  private async dtoOf(tx: Tx, row: RuleRow): Promise<RuleDto> {
    const trigger = this.readTrigger(row);
    if (!trigger) throw new NotFoundException('Rule not found');
    const paused = (await this.pausedFor(tx, [{ row, trigger }])).get(row.id) ?? null;
    const names = await this.runnerNames(tx, [row]);
    return this.toDto(
      row,
      trigger,
      (await this.statsFor(tx, [row.id])).get(row.id),
      paused,
      names.get(row.runnerId ?? '') ?? null,
    );
  }

  /** 422 pointing at /skillName unless the skill exists in the project's repository. */
  private async assertSkillExists(org: OrgContext, projectId: string, skillName: string): Promise<void> {
    const { host, project } = await this.skills.codeHostFor(org, projectId);
    try {
      await host.readSkill(project, skillName);
    } catch (err) {
      if (err instanceof SkillNotFoundError) {
        throw new UnprocessableProblemException('Unknown skill', [
          { pointer: '/skillName', detail: 'Skill not found in the repository' },
        ]);
      }
      throw err;
    }
  }

  /**
   * The agent a rule names: null (follow the project's default agent) when `agentId` is absent, else `agentId` when
   * it belongs to the project (422 on /agentId otherwise). 404 when the project is not visible to the org.
   */
  private async resolveAgent(tx: Tx, projectId: string, agentId: string | undefined | null): Promise<string | null> {
    const visible = (await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1))[0];
    if (!visible) throw new NotFoundException('Project not found');
    if (agentId === undefined || agentId === null) return null;
    const found = (
      await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.projectId, projectId), eq(agents.id, agentId)))
        .limit(1)
    )[0];
    if (found) return found.id;
    throw new UnprocessableProblemException('Unknown agent', [
      { pointer: '/agentId', detail: 'Agent not found in this project' },
    ]);
  }

  /**
   * The runner a rule names: null (follow the project's default runner) when `runnerId` is absent or null, else
   * `runnerId` when it belongs to the project (422 on /runnerId otherwise, another org's id included).
   */
  private async resolveRunner(tx: Tx, projectId: string, runnerId: string | undefined | null): Promise<string | null> {
    if (runnerId === undefined || runnerId === null) return null;
    const found = (
      await tx
        .select({ id: runners.id })
        .from(runners)
        .where(and(eq(runners.projectId, projectId), eq(runners.id, runnerId)))
        .limit(1)
    )[0];
    if (found) return found.id;
    throw new UnprocessableProblemException('Unknown runner', [
      { pointer: '/runnerId', detail: 'Runner not found in this project' },
    ]);
  }

  /**
   * 422 on /effort unless the agent kind the rule runs with accepts `effort`. The kind is the rule's agent, else the
   * project's default agent. Nothing to check for a null effort or when the project has no agent to judge by.
   */
  private async assertEffortSupported(
    tx: Tx,
    projectId: string,
    agentId: string | null,
    effort: string | null,
  ): Promise<void> {
    if (effort === null) return;
    const [agent] = await tx
      .select({ provider: agents.provider })
      .from(agents)
      .where(
        and(eq(agents.projectId, projectId), agentId === null ? eq(agents.isDefault, true) : eq(agents.id, agentId)),
      )
      .limit(1);
    const pkg = agent === undefined ? undefined : this.registry.get(agent.provider);
    if (!pkg || !agent || pkg.manifest.capabilities.effortLevels.includes(effort)) return;
    const allowed = pkg.manifest.capabilities.effortLevels;
    throw new UnprocessableProblemException('Unsupported effort', [
      {
        pointer: '/effort',
        detail: `Effort ${effort} is not supported by ${agent.provider}; allowed: ${allowed.length > 0 ? allowed.join(', ') : 'none'}`,
      },
    ]);
  }

  list(org: OrgContext, projectId: string, q: ListRulesQuery): Promise<Page<RuleDto>> {
    return withOrg(this.db, org.orgId, async (tx) => {
      const project = (await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)))[0];
      if (!project) throw new NotFoundException('Project not found');
      const { limit, offset } = pageWindow(q);
      // A row with a null trigger_config is left out of the page and of the total. The total does not check that a
      // config can be read: a row whose config fails to parse is counted but dropped from `items` below.
      const scope = and(
        eq(rules.projectId, projectId),
        isNotNull(rules.triggerConfig),
        q.triggerType === undefined ? undefined : eq(rules.triggerType, q.triggerType),
      );
      const [counted] = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(rules)
        .where(scope);
      const [pending] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(rules)
        .where(and(eq(rules.projectId, projectId), isNull(rules.triggerConfig)));
      if (pending && pending.n > 0)
        this.log.warn(`project ${projectId}: ${pending.n} spawner(s) left out: no trigger_config`);
      const rows = await tx
        .select()
        .from(rules)
        .where(scope)
        .orderBy(asc(rules.createdAt), asc(rules.id))
        .limit(limit)
        .offset(offset);
      const stats = await this.statsFor(
        tx,
        rows.map((r) => r.id),
      );
      const items = rows.flatMap((row) => {
        const trigger = this.readTrigger(row);
        return trigger ? [{ row, trigger }] : [];
      });
      const paused = await this.pausedFor(tx, items);
      const names = await this.runnerNames(
        tx,
        items.map((i) => i.row),
      );
      return toPage(
        items.map(({ row, trigger }) =>
          this.toDto(
            row,
            trigger,
            stats.get(row.id),
            paused.get(row.id) ?? null,
            names.get(row.runnerId ?? '') ?? null,
          ),
        ),
        counted?.total ?? 0,
        q,
      );
    });
  }

  async create(org: OrgContext, projectId: string, body: CreateRuleRequest): Promise<RuleDto> {
    const trigger = body.trigger;
    if (body.kind === 'skill') await this.assertSkillExists(org, projectId, body.skillName);
    try {
      const saved = await withOrg(this.db, org.orgId, async (tx) => {
        const agentId = await this.resolveAgent(tx, projectId, body.agentId);
        const runnerId = await this.resolveRunner(tx, projectId, body.runnerId);
        await this.assertEffortSupported(tx, projectId, agentId, body.effort ?? null);
        const [row] = await tx
          .insert(rules)
          .values({
            orgId: org.orgId,
            projectId,
            // The trigger lives in trigger_type and trigger_config; the old columns are written for the previous app
            // version and read by no new code.
            name: body.name === undefined || body.name === '' ? commandOf(trigger) : body.name,
            ...triggerConfigColumns(trigger),
            ...legacyColumns(trigger),
            // The saver owns the spawner: a schedule runs as them.
            ownerUserId: org.userId,
            agentId,
            runnerId,
            model: body.model ?? null,
            effort: body.effort ?? null,
            skillName: body.kind === 'skill' ? body.skillName : null,
            prompt: body.kind === 'prompt' ? body.prompt : null,
            enabled: body.enabled,
          })
          .returning();
        if (!row) throw new Error('rule insert returned no row');
        return this.dtoOf(tx, row);
      });
      await this.syncSchedule(org, saved, false);
      return saved;
    } catch (err) {
      if (isUniqueViolation(err)) throw duplicateOf(err);
      // The agent was deleted between the lookup and the write (23503): a conflict, not a server error.
      if (foreignKeyViolationConstraint(err) === RULE_AGENT_FK)
        throw new ConflictException('The agent was deleted. Choose another agent.');
      if (foreignKeyViolationConstraint(err) === RULE_RUNNER_FK)
        throw new ConflictException('The runner was deleted. Choose another runner.');
      throw err;
    }
  }

  async update(org: OrgContext, ruleId: string, body: UpdateRuleRequest): Promise<RuleDto> {
    const existing = await withOrg(
      this.db,
      org.orgId,
      async (tx) => (await tx.select().from(rules).where(eq(rules.id, ruleId)).limit(1))[0],
    );
    if (!existing) throw new NotFoundException('Rule not found');
    const existingTrigger = this.readTrigger(existing);
    if (!existingTrigger) throw new NotFoundException('Rule not found');
    const existingKind = existing.prompt !== null ? 'prompt' : 'skill';
    const kind = body.kind ?? existingKind;
    const mismatch = (pointer: string): UnprocessableProblemException =>
      new UnprocessableProblemException('Rule kind mismatch', [
        { pointer, detail: 'Send kind to switch what this rule runs' },
      ]);
    if (kind === 'skill' && body.prompt !== undefined) throw mismatch('/prompt');
    if (kind === 'prompt' && body.skillName !== undefined) throw mismatch('/skillName');
    if (kind === 'skill' && body.skillName !== undefined && body.skillName !== existing.skillName) {
      await this.assertSkillExists(org, existing.projectId, body.skillName);
    }
    // Every successful save, form or toggle, makes the caller the owner (a schedule runs as them).
    const set: Partial<typeof rules.$inferInsert> = { ownerUserId: org.userId };
    if (body.trigger !== undefined) {
      // A type switch replaces trigger_config whole: the other type's settings are gone.
      Object.assign(set, triggerConfigColumns(body.trigger), legacyColumns(body.trigger));
    }
    if (body.name !== undefined) {
      // An empty name falls back to the command (or, for a schedule, keeps the name), as on create.
      const trigger = body.trigger ?? existingTrigger;
      set.name = body.name !== '' ? body.name : trigger.type === 'command' ? trigger.command : (existing.name ?? '');
    }
    if (kind === 'skill' && body.skillName !== undefined) {
      set.skillName = body.skillName;
      set.prompt = null;
    }
    if (kind === 'prompt' && body.prompt !== undefined) {
      set.prompt = body.prompt;
      set.skillName = null;
    }
    if (body.enabled !== undefined) set.enabled = body.enabled;
    if (body.model !== undefined) set.model = body.model;
    if (body.effort !== undefined) set.effort = body.effort;
    try {
      let hadSchedule = false;
      const saved = await withOrg(this.db, org.orgId, async (tx) => {
        // FOR UPDATE: the audit row records the old values read here, so a concurrent edit must wait for this one.
        const locked = (await tx.select().from(rules).where(eq(rules.id, ruleId)).limit(1).for('update'))[0];
        if (!locked) throw new NotFoundException('Rule not found');
        hadSchedule = hasSchedule(this.readTrigger(locked), locked.enabled);
        if (body.agentId !== undefined) set.agentId = await this.resolveAgent(tx, existing.projectId, body.agentId);
        if (body.runnerId !== undefined) set.runnerId = await this.resolveRunner(tx, existing.projectId, body.runnerId);
        // The agent and effort the rule ends up with, after the patch, must fit together.
        if (body.agentId !== undefined || body.effort !== undefined) {
          await this.assertEffortSupported(
            tx,
            existing.projectId,
            set.agentId !== undefined ? set.agentId : locked.agentId,
            set.effort !== undefined ? set.effort : locked.effort,
          );
        }
        const [row] = await tx.update(rules).set(set).where(eq(rules.id, ruleId)).returning();
        if (!row) throw new NotFoundException('Rule not found');
        // The audit row gets the old and new values from here (allowlisted by the audit interceptor, no prompt text).
        recordAuditChange(this.auditView(locked), this.auditView(row));
        return this.dtoOf(tx, row);
      });
      await this.syncSchedule(org, saved, hadSchedule);
      return saved;
    } catch (err) {
      if (isUniqueViolation(err)) throw duplicateOf(err);
      // The agent was deleted between the lookup and the write (23503): a conflict, not a server error.
      if (foreignKeyViolationConstraint(err) === RULE_AGENT_FK)
        throw new ConflictException('The agent was deleted. Choose another agent.');
      if (foreignKeyViolationConstraint(err) === RULE_RUNNER_FK)
        throw new ConflictException('The runner was deleted. Choose another runner.');
      throw err;
    }
  }

  async remove(org: OrgContext, ruleId: string): Promise<void> {
    const deleted = await withOrg(this.db, org.orgId, async (tx) => {
      const gone = await tx
        .delete(rules)
        .where(eq(rules.id, ruleId))
        .returning({ id: rules.id, triggerType: rules.triggerType });
      if (gone.length === 0) throw new NotFoundException('Rule not found');
      return gone[0];
    });
    // A command spawner never had a schedule: no call.
    if (deleted?.triggerType === 'schedule') {
      await this.bestEffort('delete schedule', ruleId, () => this.schedules.remove(ruleId));
    }
  }

  /**
   * Run now: starts a ticketless run of a schedule spawner at once, owned by the caller, whether it is On or Off. The
   * firing intake takes the spawner's row lock, so a press and a tick never start two runs.
   */
  async runNow(org: OrgContext, ruleId: string): Promise<RunNowResponse> {
    const row = await withOrg(
      this.db,
      org.orgId,
      async (tx) =>
        (
          await tx
            .select({ projectId: rules.projectId, triggerType: rules.triggerType })
            .from(rules)
            .where(eq(rules.id, ruleId))
            .limit(1)
        )[0],
    );
    if (!row) throw new NotFoundException('Rule not found');
    if (row.triggerType !== 'schedule') {
      throw new UnprocessableProblemException('Only a scheduled spawner can run now', [
        { pointer: '/trigger/type', detail: 'A command spawner starts from a ticket comment.' },
      ]);
    }
    const outcome = await processSpawnerFiring(this.firing, {
      orgId: org.orgId,
      projectId: row.projectId,
      spawnerId: ruleId,
      scheduledFor: null,
      source: 'manual',
      actorUserId: org.userId,
    });
    switch (outcome.outcome) {
      case 'started':
        return { runId: outcome.runId };
      case 'paused':
        throw new ConflictProblemException(PAUSE_DETAIL[outcome.reason], [
          { pointer: '/paused/reason', detail: outcome.reason },
        ]);
      case 'skipped':
        if (outcome.reason === 'gone') throw new NotFoundException('Rule not found');
        if (outcome.reason === 'not_schedule') {
          throw new UnprocessableProblemException('Only a scheduled spawner can run now', [
            { pointer: '/trigger/type', detail: 'A command spawner starts from a ticket comment.' },
          ]);
        }
        throw new ConflictException('A run from this spawner is still going.');
      case 'duplicate':
        throw new ConflictException('A run from this spawner is still going.');
    }
  }
}
