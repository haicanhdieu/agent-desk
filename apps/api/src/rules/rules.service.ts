import { ConflictException, Inject, Injectable, NotFoundException, NotImplementedException } from '@nestjs/common';
import { and, asc, eq, gte, inArray, sql } from 'drizzle-orm';
import { agents, projects, rules, runs, withOrg, type Db, type Tx } from '@agentdesk/db';
import {
  DEFAULT_TICKET_PROMPT_TEMPLATE,
  PROMPT_PREVIEW_VALUES,
  RuleTarget,
  pageWindow,
  toPage,
  type Page,
  type ListRulesQuery,
  type PromptPreviewDto,
  type CreateRuleRequest,
  type RuleDto,
  type SpawnerTrigger,
  type UpdateRuleRequest,
} from '@agentdesk/contracts';
import {
  loadTicketPromptTemplate,
  renderPromptTemplate,
  SkillNotFoundError,
  type AgentRegistry,
} from '@agentdesk/core';
import { recordAuditChange } from '../audit/audit-changes';
import type { OrgContext } from '../auth/org-context';
import { DB } from '../db/db.module';
import { foreignKeyViolationConstraint, isUniqueViolation } from '../common/pg-errors';
import { ConflictProblemException, UnprocessableProblemException } from '../common/zod-validation';
import { AGENT_REGISTRY } from '../plugins/plugins.module';
import { SkillsService } from '../skills/skills.service';

type RuleRow = typeof rules.$inferSelect;

/** The rules -> agents foreign key (packages/db migration 0000): the one 23503 that means the agent was deleted. */
const RULE_AGENT_FK = 'rules_agent_id_agents_id_fk';

const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Placeholder until Task 7 builds schedule spawners. */
function assertCommandTrigger(t: SpawnerTrigger | undefined): void {
  if (t?.type === 'schedule') throw new NotImplementedException('Scheduled spawners are not implemented yet');
}

function duplicateCommand(): ConflictProblemException {
  return new ConflictProblemException('Command already used', [
    { pointer: '/trigger/command', detail: 'Command already used' },
  ]);
}

@Injectable()
export class RulesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(SkillsService) private readonly skills: SkillsService,
    @Inject(AGENT_REGISTRY) private readonly registry: AgentRegistry,
  ) {}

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

  private toDto(row: RuleRow, stats: { runs30d: number; lastRunAt: Date | null } | undefined): RuleDto {
    return {
      id: row.id,
      projectId: row.projectId,
      // Placeholder until Task 3 reads name and trigger from trigger_config.
      name: row.command,
      trigger: {
        type: 'command',
        command: row.command,
        target: RuleTarget.parse(row.target),
        labelFilter: row.labelFilter,
      },
      agentId: row.agentId,
      model: row.model,
      effort: row.effort,
      kind: row.prompt !== null ? 'prompt' : 'skill',
      skillName: row.skillName,
      prompt: row.prompt,
      enabled: row.enabled,
      paused: null,
      stats: { runs30d: stats?.runs30d ?? 0, lastRunAt: stats?.lastRunAt?.toISOString() ?? null, nextRunAt: null },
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
    return this.toDto(row, (await this.statsFor(tx, [row.id])).get(row.id));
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
      // Placeholder until Task 7: every stored spawner is a command spawner, so a schedule filter matches none.
      const scope = and(eq(rules.projectId, projectId), q.triggerType === 'schedule' ? sql`false` : undefined);
      const [counted] = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(rules)
        .where(scope);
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
      return toPage(
        rows.map((r) => this.toDto(r, stats.get(r.id))),
        counted?.total ?? 0,
        q,
      );
    });
  }

  async create(org: OrgContext, projectId: string, body: CreateRuleRequest): Promise<RuleDto> {
    if (body.trigger.type !== 'command')
      throw new NotImplementedException('Scheduled spawners are not implemented yet');
    const trigger = body.trigger;
    if (body.kind === 'skill') await this.assertSkillExists(org, projectId, body.skillName);
    try {
      return await withOrg(this.db, org.orgId, async (tx) => {
        const agentId = await this.resolveAgent(tx, projectId, body.agentId);
        await this.assertEffortSupported(tx, projectId, agentId, body.effort ?? null);
        const [row] = await tx
          .insert(rules)
          .values({
            orgId: org.orgId,
            projectId,
            command: trigger.command,
            labelFilter: trigger.labelFilter,
            target: trigger.target,
            agentId,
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
    } catch (err) {
      if (isUniqueViolation(err)) throw duplicateCommand();
      // The agent was deleted between the lookup and the write (23503): a conflict, not a server error.
      if (foreignKeyViolationConstraint(err) === RULE_AGENT_FK)
        throw new ConflictException('The agent was deleted. Choose another agent.');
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
    const set: Partial<typeof rules.$inferInsert> = {};
    assertCommandTrigger(body.trigger);
    if (body.trigger?.type === 'command') {
      set.command = body.trigger.command;
      set.labelFilter = body.trigger.labelFilter;
      set.target = body.trigger.target;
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
      return await withOrg(this.db, org.orgId, async (tx) => {
        // FOR UPDATE: the audit row records the old values read here, so a concurrent edit must wait for this one.
        const locked = (await tx.select().from(rules).where(eq(rules.id, ruleId)).limit(1).for('update'))[0];
        if (!locked) throw new NotFoundException('Rule not found');
        if (body.agentId !== undefined) set.agentId = await this.resolveAgent(tx, existing.projectId, body.agentId);
        // The agent and effort the rule ends up with, after the patch, must fit together.
        if (body.agentId !== undefined || body.effort !== undefined) {
          await this.assertEffortSupported(
            tx,
            existing.projectId,
            set.agentId !== undefined ? set.agentId : locked.agentId,
            set.effort !== undefined ? set.effort : locked.effort,
          );
        }
        const row =
          Object.keys(set).length === 0
            ? (await tx.select().from(rules).where(eq(rules.id, ruleId)))[0]
            : (await tx.update(rules).set(set).where(eq(rules.id, ruleId)).returning())[0];
        if (!row) throw new NotFoundException('Rule not found');
        // The audit row gets the old and new values from here (allowlisted by the audit interceptor, no prompt text).
        const kindOf = (r: { prompt: string | null }): string => (r.prompt !== null ? 'prompt' : 'skill');
        recordAuditChange({ ...locked, kind: kindOf(locked) }, { ...row, kind: kindOf(row) });
        return this.dtoOf(tx, row);
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw duplicateCommand();
      // The agent was deleted between the lookup and the write (23503): a conflict, not a server error.
      if (foreignKeyViolationConstraint(err) === RULE_AGENT_FK)
        throw new ConflictException('The agent was deleted. Choose another agent.');
      throw err;
    }
  }

  async remove(org: OrgContext, ruleId: string): Promise<void> {
    await withOrg(this.db, org.orgId, async (tx) => {
      const deleted = await tx
        .delete(rules)
        .where(and(eq(rules.id, ruleId)))
        .returning({ id: rules.id });
      if (deleted.length === 0) throw new NotFoundException('Rule not found');
    });
  }
}
