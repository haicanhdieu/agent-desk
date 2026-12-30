import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { WorkflowNotFoundError, type Client } from '@temporalio/client';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { agents, projects, setupTests, user, withOrg, type Db, type Tx } from '@agentdesk/db';
import {
  SIGNAL,
  TASK_QUEUE,
  WORKFLOW,
  setupTestWorkflowId,
  type AgentRegistry,
  type PluginAvailability,
} from '@agentdesk/core';
import { SetupTestDto, type CreateSetupTestRequest, type LatestSetupTestQuery } from '@agentdesk/contracts';
import type { OrgContext } from '../auth/org-context';
import { DB } from '../db/db.module';
import { recordAuditRunner } from '../audit/audit-changes';
import { assertProjectVisible } from '../projects/project-access';
import { AGENT_TURNED_OFF, agentCapabilityId } from '../agents/agents.service';
import { PluginUnavailableException } from '../common/plugin-unavailable';
import { AGENT_REGISTRY, PLUGIN_AVAILABILITY } from '../plugins/plugins.module';
import { TEMPORAL_CLIENT } from '../temporal/temporal-client.module';
import { lockRunner, SetupScriptService } from './setup-script.service';

export const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** The columns of a setup test that the DTO is built from. `script_body` is deliberately not among them. */
export const setupTestColumns = {
  id: setupTests.id,
  projectId: setupTests.projectId,
  runnerId: setupTests.runnerId,
  status: setupTests.status,
  agentId: setupTests.agentId,
  agentName: setupTests.agentName,
  agentKind: setupTests.agentKind,
  scriptSha256: setupTests.scriptSha256,
  checkoutSha: setupTests.checkoutSha,
  plugins: setupTests.plugins,
  exitCode: setupTests.exitCode,
  startedBy: sql<string>`coalesce(${user.handle}, ${setupTests.startedBy})`,
  createdAt: setupTests.createdAt,
  finishedAt: setupTests.finishedAt,
  endedAt: setupTests.endedAt,
};

export interface SetupTestRow {
  id: string;
  projectId: string;
  runnerId: string | null;
  status: string;
  agentId: string | null;
  agentName: string | null;
  agentKind: string | null;
  scriptSha256: string;
  checkoutSha: string | null;
  plugins: { installed: unknown[]; skipped: unknown[]; failed: unknown[] };
  exitCode: number | null;
  startedBy: string;
  createdAt: Date;
  finishedAt: Date | null;
  endedAt: Date | null;
}

/** Plugin entries are names; an entry that is an object with a `name` is reduced to it, anything else is dropped. */
function pluginNames(list: unknown[]): string[] {
  const out: string[] = [];
  for (const item of list) {
    if (typeof item === 'string') out.push(item);
    else if (typeof item === 'object' && item !== null && 'name' in item && typeof item.name === 'string') {
      out.push(item.name);
    }
  }
  return out;
}

/** `currentScript` is the test's runner's newest saved script body (null when none was saved, which counts as empty). */
export function toSetupTestDto(row: SetupTestRow, currentScript: string | null): SetupTestDto {
  return SetupTestDto.parse({
    id: row.id,
    projectId: row.projectId,
    runnerId: row.runnerId,
    status: row.status,
    // All three are stored or none (check constraint).
    agent: row.agentId === null ? null : { id: row.agentId, name: row.agentName, kind: row.agentKind },
    scriptSha256: row.scriptSha256,
    matchesCurrentScript: row.scriptSha256 === sha256Hex(currentScript ?? ''),
    checkoutSha: row.checkoutSha,
    plugins: {
      installed: pluginNames(row.plugins.installed),
      skipped: pluginNames(row.plugins.skipped),
      failed: pluginNames(row.plugins.failed),
    },
    exitCode: row.exitCode,
    startedBy: row.startedBy,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
  });
}

const errorName = (err: unknown): string => (err instanceof Error ? err.name : 'unknown');

@Injectable()
export class SetupTestsService {
  private readonly log = new Logger(SetupTestsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(TEMPORAL_CLIENT) private readonly temporal: Client,
    @Inject(SetupScriptService) private readonly scripts: SetupScriptService,
    @Inject(AGENT_REGISTRY) private readonly registry: AgentRegistry,
    @Inject(PLUGIN_AVAILABILITY) private readonly availability: PluginAvailability,
  ) {}

  /**
   * The agent a new test runs: `agentId` when it is one of the runner's project (404 otherwise), else the project's
   * default agent (null when it has none). 409 `plugin_unavailable` when its plugin is not installed or is turned off.
   * It runs before the create transaction: the availability check reads on its own connection.
   */
  private async agentToTest(org: OrgContext, runnerId: string, agentId: string | undefined) {
    const agent = await withOrg(this.db, org.orgId, async (tx) => {
      const { projectId } = await lockRunner(tx, runnerId, false);
      const [found] = await tx
        .select({ id: agents.id, name: agents.name, kind: agents.provider })
        .from(agents)
        .where(
          and(
            eq(agents.projectId, projectId),
            agentId === undefined ? eq(agents.isDefault, true) : eq(agents.id, agentId),
          ),
        )
        .limit(1);
      return found ?? null;
    });
    if (agent === null) {
      if (agentId !== undefined) throw new NotFoundException('Agent not found');
      return null;
    }
    const enabled =
      this.registry.get(agent.kind) !== undefined &&
      (await this.availability.isEnabled(org.orgId, agentCapabilityId(agent.kind)));
    if (!enabled) throw new PluginUnavailableException(AGENT_TURNED_OFF);
    return agent;
  }

  /**
   * Inserts the test and, after commit, ends the project's earlier active tests and starts the new workflow.
   * The project row lock serialises concurrent creates, so each one sees every earlier test as "previous"; the signalled
   * workflow finalizes its own row (`ended_at`), the API never writes it. The script text goes only into the row:
   * workflow arguments carry ids.
   */
  async create(org: OrgContext, runnerId: string, req: CreateSetupTestRequest): Promise<SetupTestDto> {
    const agent = await this.agentToTest(org, runnerId, req.agentId);
    const { dto, previous } = await withOrg(this.db, org.orgId, async (tx) => {
      const runner = await lockRunner(tx, runnerId, false);
      const projectId = runner.projectId;
      await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).for('update');
      const prev = await tx
        .select({ id: setupTests.id })
        .from(setupTests)
        .where(and(eq(setupTests.projectId, projectId), isNull(setupTests.endedAt)));
      const inserted = await tx
        .insert(setupTests)
        .values({
          orgId: org.orgId,
          projectId,
          runnerId,
          status: 'queued',
          agentId: agent?.id ?? null,
          agentName: agent?.name ?? null,
          agentKind: agent?.kind ?? null,
          scriptSha256: sha256Hex(req.script),
          scriptBody: req.script,
          startedBy: org.userId,
          // Taken after the project lock, so created_at order is commit order (now() would be the transaction start).
          createdAt: sql`clock_timestamp()`,
        })
        .returning({ id: setupTests.id });
      const id = inserted[0]?.id;
      if (!id) throw new Error('setup test insert returned no row');
      const rows = await tx
        .select(setupTestColumns)
        .from(setupTests)
        .leftJoin(user, eq(user.id, setupTests.startedBy))
        .where(eq(setupTests.id, id))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error('setup test vanished after insert');
      const current = (await this.scripts.currentOfRunner(tx, runnerId))?.body ?? null;
      recordAuditRunner(runner);
      return {
        dto: toSetupTestDto(row, current),
        previous: prev.map((p) => p.id),
      };
    });

    for (const id of previous) {
      try {
        await this.temporal.workflow.getHandle(setupTestWorkflowId(id)).signal(SIGNAL.endSetupTest);
      } catch (err) {
        if (err instanceof WorkflowNotFoundError) {
          // Not started yet (its creator's start call is still in flight) or already closed: no workflow will end this
          // row, so close it here. A workflow that starts later sees `ended_at` and does nothing.
          await this.closeSuperseded(org.orgId, id);
        } else {
          // Best effort: the row is left alone. Name only, never the message or arguments.
          this.log.warn(`could not end previous setup test: ${errorName(err)}`);
        }
      }
    }
    try {
      await this.temporal.workflow.start(WORKFLOW.setupTest, {
        taskQueue: TASK_QUEUE,
        workflowId: setupTestWorkflowId(dto.id),
        args: [{ orgId: org.orgId, setupTestId: dto.id }],
      });
    } catch (err) {
      // No workflow will ever finalize this row: close it so it is not left "active", and drop the script text.
      await this.closeSuperseded(org.orgId, dto.id);
      this.log.error(`could not start setup test workflow: ${errorName(err)}`);
      throw err;
    }
    return dto;
  }

  /**
   * Closes a test no workflow will finalize: `ended_at` set (only if still null), script text dropped, and `ended`
   * status only while it is queued or running (a passed/failed result is kept). Idempotent; failures are logged by name.
   */
  private async closeSuperseded(orgId: string, setupTestId: string): Promise<void> {
    try {
      await withOrg(this.db, orgId, async (tx) => {
        await tx
          .update(setupTests)
          .set({
            endedAt: sql`now()`,
            scriptBody: null,
            status: sql`case when ${setupTests.status} in ('queued','running') then 'ended' else ${setupTests.status} end`,
          })
          .where(and(eq(setupTests.id, setupTestId), isNull(setupTests.endedAt)));
      });
    } catch (err) {
      this.log.error(`could not close setup test: ${errorName(err)}`);
    }
  }

  /** The project's default runner id, for the compat project routes (404 for a project the caller cannot see). */
  defaultRunnerId(org: OrgContext, projectId: string): Promise<string> {
    return this.scripts.defaultRunnerId(org, projectId);
  }

  /** The runner's newest test (one per runner; the project's active test stays one), of `agentKind` when asked. */
  async latest(org: OrgContext, runnerId: string, query: LatestSetupTestQuery): Promise<SetupTestDto | null> {
    return withOrg(this.db, org.orgId, async (tx) => {
      await lockRunner(tx, runnerId, false);
      const rows = await tx
        .select(setupTestColumns)
        .from(setupTests)
        .leftJoin(user, eq(user.id, setupTests.startedBy))
        .where(
          and(
            eq(setupTests.runnerId, runnerId),
            query.agentKind === undefined ? undefined : eq(setupTests.agentKind, query.agentKind),
          ),
        )
        .orderBy(desc(setupTests.createdAt), desc(setupTests.id))
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      const current = (await this.scripts.currentOfRunner(tx, runnerId))?.body ?? null;
      return toSetupTestDto(row, current);
    });
  }

  /** Asks the test's workflow to end now (the workflow deletes the workspace and sets `ended_at`). */
  async end(org: OrgContext, setupTestId: string): Promise<void> {
    await withOrg(this.db, org.orgId, async (tx: Tx) => {
      const rows = await tx
        .select({ projectId: setupTests.projectId })
        .from(setupTests)
        .where(eq(setupTests.id, setupTestId))
        .limit(1);
      const test = rows[0];
      if (!test) throw new NotFoundException('Setup test not found');
      await assertProjectVisible(tx, test.projectId);
    });
    try {
      await this.temporal.workflow.getHandle(setupTestWorkflowId(setupTestId)).signal(SIGNAL.endSetupTest);
    } catch (err) {
      if (!(err instanceof WorkflowNotFoundError)) throw err;
      // Already finished (its row is ended: a no-op) or never started (its creator's start failed or is still in
      // flight): no workflow will end this row, so close it here. A workflow that starts later sees `ended_at`.
      await this.closeSuperseded(org.orgId, setupTestId);
    }
  }
}
