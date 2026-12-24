import { randomUUID } from 'node:crypto';
import { ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, eq, sql } from 'drizzle-orm';
import { projectEnvSecretName, type SecretStore } from '@agentdesk/core';
import { projectEnvVars, user, withOrg, type Db, type Tx } from '@agentdesk/db';
import {
  ENV_CAP_DETAIL_PREFIX,
  ENV_MAX_TOTAL_BYTES,
  ENV_SIZE_DETAIL_PREFIX,
  GATEWAY_ENV_NAME,
  GATEWAY_ENV_NAME_MESSAGE,
  GatewaySpec,
  pageWindow,
  secretChangeNeedsValue,
  toPage,
  type Access,
  type CreateEnvSecretRequest,
  type CreateEnvVarRequest,
  type EnvEntryDto,
  type EnvListQuery,
  type Page,
  type SecretMode,
  type UpdateEnvSecretRequest,
  type UpdateEnvVarRequest,
} from '@agentdesk/contracts';
import type { OrgContext } from '../auth/org-context';
import { CONFIG, type Config } from '../config/config.module';
import { ConflictProblemException, ValidationProblemException } from '../common/zod-validation';
import { SecretPolicyService } from '../orgs/secret-policy.service';
import { DB } from '../db/db.module';
import { recordAuditRunner } from '../audit/audit-changes';
import { assertProjectVisible } from '../projects/project-access';
import { SECRET_STORE } from '../secrets/secret-store.module';
import { defaultRunnerIdOf, lockRunner } from './setup-script.service';

interface EntryRow {
  name: string;
  kind: string;
  value: string | null;
  mode: string | null;
  gateway: unknown;
  updatedAt: Date;
  updatedBy: string;
}

/** A stored secret row always has a mode (check constraint); anything else reads as the pre-modes default. */
function secretModeOf(mode: string | null): SecretMode {
  return mode === 'gateway' || mode === 'setup_only' ? mode : 'exposed';
}

/** The stored spec was validated at the API edge; a value that no longer parses reads as none. */
function gatewayOf(raw: unknown): GatewaySpec | null {
  const parsed = GatewaySpec.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function toDto(row: EntryRow): EnvEntryDto {
  return {
    name: row.name,
    kind: row.kind === 'secret' ? 'secret' : 'plain',
    value: row.kind === 'secret' ? null : row.value,
    mode: row.kind === 'secret' ? secretModeOf(row.mode) : null,
    gateway: row.kind === 'secret' ? gatewayOf(row.gateway) : null,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
  };
}

const ENTRY_COLUMNS = {
  name: projectEnvVars.name,
  kind: projectEnvVars.kind,
  value: projectEnvVars.value,
  mode: projectEnvVars.mode,
  gateway: projectEnvVars.gateway,
  updatedAt: projectEnvVars.updatedAt,
  updatedBy: projectEnvVars.updatedBy,
};

const entrySize = (name: string, value: string): number =>
  Buffer.byteLength(name, 'utf8') + Buffer.byteLength(value, 'utf8');

/** 409 at `/mode` when the org policy or the caller's permissions refuse adding an Exposed secret. */
function exposedNotAllowed(): ConflictProblemException {
  return new ConflictProblemException('Exposed secrets are not allowed', [
    {
      pointer: '/mode',
      detail: 'Your organization does not allow adding an Exposed secret. Pick Gateway or Setup only.',
    },
  ]);
}

@Injectable()
export class ProjectEnvService {
  private readonly logger = new Logger(ProjectEnvService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
    @Inject(SecretPolicyService) private readonly policy: SecretPolicyService,
  ) {}

  /** The project's default runner, for the compat project routes (404 for a project the caller cannot see). */
  async defaultRunnerId(org: OrgContext, projectId: string): Promise<string> {
    return withOrg(this.db, org.orgId, async (tx) => {
      await assertProjectVisible(tx, projectId);
      return defaultRunnerIdOf(tx, projectId);
    });
  }

  async list(org: OrgContext, runnerId: string, q: EnvListQuery): Promise<Page<EnvEntryDto>> {
    return withOrg(this.db, org.orgId, async (tx) => {
      await lockRunner(tx, runnerId, false);
      const { limit, offset } = pageWindow(q);
      const where = and(eq(projectEnvVars.runnerId, runnerId), eq(projectEnvVars.kind, q.kind));
      const [counted] = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(projectEnvVars)
        .where(where);
      const rows = await tx
        .select({
          name: projectEnvVars.name,
          kind: projectEnvVars.kind,
          value: projectEnvVars.value,
          mode: projectEnvVars.mode,
          gateway: projectEnvVars.gateway,
          updatedAt: projectEnvVars.updatedAt,
          updatedBy: sql<string>`coalesce(${user.handle}, ${projectEnvVars.updatedBy})`,
        })
        .from(projectEnvVars)
        .leftJoin(user, eq(user.id, projectEnvVars.updatedBy))
        .where(where)
        .orderBy(asc(sql`${projectEnvVars.name} collate "C"`))
        .limit(limit)
        .offset(offset);
      return toPage(rows.map(toDto), counted?.total ?? 0, q);
    });
  }

  async createVar(org: OrgContext, runnerId: string, actor: string, body: CreateEnvVarRequest): Promise<EnvEntryDto> {
    return withOrg(this.db, org.orgId, async (tx) => {
      const runner = await lockRunner(tx, runnerId);
      await this.assertNameFree(tx, runnerId, body.name);
      // after the duplicate check, so an existing name is reported as such even at a limit (BR-14)
      await this.checkLimits(tx, runnerId, { addEntry: true, deltaBytes: entrySize(body.name, body.value) });
      const [row] = await tx
        .insert(projectEnvVars)
        .values({
          orgId: org.orgId,
          projectId: runner.projectId,
          runnerId,
          name: body.name,
          kind: 'plain',
          value: body.value,
          sizeBytes: entrySize(body.name, body.value),
          updatedBy: actor,
        })
        .returning(ENTRY_COLUMNS);
      if (!row) throw new Error('env var insert returned no row');
      recordAuditRunner(runner);
      return toDto({ ...row, updatedBy: await this.handleOf(tx, actor) });
    });
  }

  async updateVar(
    org: OrgContext,
    runnerId: string,
    actor: string,
    name: string,
    body: UpdateEnvVarRequest,
  ): Promise<EnvEntryDto> {
    return withOrg(this.db, org.orgId, async (tx) => {
      const runner = await lockRunner(tx, runnerId);
      const where = and(
        eq(projectEnvVars.runnerId, runnerId),
        eq(projectEnvVars.name, name),
        eq(projectEnvVars.kind, 'plain'),
      );
      const [current] = await tx.select({ sizeBytes: projectEnvVars.sizeBytes }).from(projectEnvVars).where(where);
      if (!current) throw new NotFoundException('Variable not found');
      const sizeBytes = entrySize(name, body.value);
      await this.checkLimits(tx, runnerId, { addEntry: false, deltaBytes: sizeBytes - current.sizeBytes });
      const [row] = await tx
        .update(projectEnvVars)
        .set({ value: body.value, sizeBytes, updatedBy: actor, updatedAt: sql`now()` })
        .where(where)
        .returning(ENTRY_COLUMNS);
      if (!row) throw new NotFoundException('Variable not found');
      recordAuditRunner(runner);
      return toDto({ ...row, updatedBy: await this.handleOf(tx, actor) });
    });
  }

  async removeVar(org: OrgContext, runnerId: string, name: string): Promise<void> {
    await withOrg(this.db, org.orgId, async (tx) => {
      const runner = await lockRunner(tx, runnerId, false);
      const removed = await tx
        .delete(projectEnvVars)
        .where(this.entryWhere(runnerId, name, 'plain'))
        .returning({ id: projectEnvVars.id });
      if (!removed[0]) throw new NotFoundException('Variable not found');
      recordAuditRunner(runner);
    });
  }

  /**
   * Secret value write flow (no transaction and no project lock across the store call). The Secret is put first,
   * then the row is written; a crash between the two leaves an inert Secret that nothing reads.
   */
  async createSecret(
    org: OrgContext,
    access: Access,
    runnerId: string,
    actor: string,
    body: CreateEnvSecretRequest,
  ): Promise<EnvEntryDto> {
    const sizeBytes = entrySize(body.name, body.value);
    const id = randomUUID();
    const check = async (tx: Tx): Promise<{ id: string; name: string; projectId: string }> => {
      const runner = await lockRunner(tx, runnerId);
      await this.assertNameFree(tx, runnerId, body.name);
      await this.checkLimits(tx, runnerId, { addEntry: true, deltaBytes: sizeBytes });
      return runner;
    };
    const { mode } = body;
    const first = await withOrg(this.db, org.orgId, check);
    if (mode === 'exposed') await this.assertExposedAllowed(org, access, first.projectId);
    const secretName = projectEnvSecretName(org.orgId, id);
    await this.storeOp('write', () => this.secrets.put(secretName, { value: body.value }));
    try {
      return await withOrg(this.db, org.orgId, async (tx) => {
        const runner = await check(tx);
        const [row] = await tx
          .insert(projectEnvVars)
          .values({
            id,
            orgId: org.orgId,
            projectId: runner.projectId,
            runnerId,
            name: body.name,
            kind: 'secret',
            value: null,
            mode,
            gateway: body.gateway ?? null,
            sizeBytes,
            updatedBy: actor,
          })
          .returning(ENTRY_COLUMNS);
        if (!row) throw new Error('env secret insert returned no row');
        recordAuditRunner(runner);
        return toDto({ ...row, updatedBy: await this.handleOf(tx, actor) });
      });
    } catch (err) {
      // Lost the re-check (name taken, cap or total reached, project gone) or the insert failed: delete the new Secret
      // only when no row points to it (a commit-ambiguous failure may have committed the row). Never mask `err`.
      try {
        if (!(await this.rowExists(org.orgId, runnerId, id))) await this.deleteSecretBestEffort(secretName);
      } catch {
        // rowExists failed: keep the Secret (inert if unreferenced) and surface the original error.
      }
      throw err;
    }
  }

  async updateSecret(
    org: OrgContext,
    access: Access,
    runnerId: string,
    actor: string,
    name: string,
    body: UpdateEnvSecretRequest,
  ): Promise<EnvEntryDto> {
    interface Plan {
      runner: { id: string; name: string; projectId: string };
      current: { id: string; sizeBytes: number };
      mode: SecretMode;
      gateway: GatewaySpec | null;
      sizeBytes: number;
    }
    // The org policy is read on its own connection, so it is read before any transaction holds the runner lock.
    let exposedAllowed = false;
    if (body.mode === 'exposed') {
      const { projectId } = await withOrg(this.db, org.orgId, (tx) => lockRunner(tx, runnerId, false));
      exposedAllowed = await this.policy.canAddExposed(org, access, projectId);
    }
    /** Reads the entry, decides the new mode and gateway, and refuses what needs a value or the owner (no write yet). */
    const plan = async (tx: Tx): Promise<Plan> => {
      const runner = await lockRunner(tx, runnerId);
      const [current] = await tx
        .select({
          id: projectEnvVars.id,
          sizeBytes: projectEnvVars.sizeBytes,
          mode: projectEnvVars.mode,
          gateway: projectEnvVars.gateway,
        })
        .from(projectEnvVars)
        .where(this.entryWhere(runnerId, name, 'secret'));
      if (!current) throw new NotFoundException('Secret not found');
      const before = { mode: secretModeOf(current.mode), gateway: gatewayOf(current.gateway) };
      const after = body.mode === undefined ? before : { mode: body.mode, gateway: body.gateway ?? null };
      if (after.mode === 'gateway' && after.gateway === null) {
        throw new ValidationProblemException([
          {
            pointer: '/gateway',
            detail: 'The saved Gateway settings cannot be read. Send the mode and gateway again.',
          },
        ]);
      }
      // The name is in the URL, so the request schema cannot check it.
      if (after.mode === 'gateway' && !GATEWAY_ENV_NAME.test(name)) {
        throw new ValidationProblemException([{ pointer: '/mode', detail: GATEWAY_ENV_NAME_MESSAGE }]);
      }
      if (body.value === undefined && secretChangeNeedsValue(before, after)) {
        throw new ValidationProblemException([{ pointer: '/value', detail: 'Enter a value.' }]);
      }
      if (after.mode === 'exposed' && before.mode !== 'exposed') {
        if (!exposedAllowed) throw exposedNotAllowed();
      }
      const sizeBytes = body.value === undefined ? current.sizeBytes : entrySize(name, body.value);
      await this.checkLimits(tx, runnerId, { addEntry: false, deltaBytes: sizeBytes - current.sizeBytes });
      return { runner, current, ...after, sizeBytes };
    };
    const write = async (tx: Tx, p: Plan) => {
      const [row] = await tx
        .update(projectEnvVars)
        .set({
          mode: p.mode,
          gateway: p.gateway,
          sizeBytes: p.sizeBytes,
          updatedBy: actor,
          updatedAt: sql`now()`,
        })
        .where(and(eq(projectEnvVars.id, p.current.id), eq(projectEnvVars.runnerId, runnerId)))
        .returning(ENTRY_COLUMNS);
      if (!row) throw new NotFoundException('Secret not found');
      recordAuditRunner(p.runner);
      return toDto({ ...row, updatedBy: await this.handleOf(tx, actor) });
    };
    const value = body.value;
    if (value === undefined) {
      // No value to store: the whole change is one transaction.
      return withOrg(this.db, org.orgId, async (tx) => write(tx, await plan(tx)));
    }
    const first = await withOrg(this.db, org.orgId, plan);
    const secretName = projectEnvSecretName(org.orgId, first.current.id);
    await this.storeOp('write', () => this.secrets.put(secretName, { value }));
    try {
      return await withOrg(this.db, org.orgId, async (tx) => {
        const next = await plan(tx);
        if (next.current.id !== first.current.id) {
          // Removed (or replaced under the same name) while the store call ran: row `first.current.id` no longer exists.
          throw new NotFoundException('Secret not found');
        }
        return write(tx, next);
      });
    } catch (err) {
      // 404 here (entry gone or replaced, or project gone): delete the Secret just written, but only when its row is
      // really gone (a project merely hidden from this caller still owns a live entry).
      if (err instanceof NotFoundException && !(await this.rowExists(org.orgId, runnerId, first.current.id))) {
        await this.deleteSecretBestEffort(secretName);
      }
      throw err;
    }
  }

  async removeSecret(org: OrgContext, runnerId: string, name: string): Promise<void> {
    const removed = await withOrg(this.db, org.orgId, async (tx) => {
      const runner = await lockRunner(tx, runnerId, false);
      const rows = await tx
        .delete(projectEnvVars)
        .where(this.entryWhere(runnerId, name, 'secret'))
        .returning({ id: projectEnvVars.id });
      if (!rows[0]) throw new NotFoundException('Secret not found');
      recordAuditRunner(runner);
      return rows[0];
    });
    await this.deleteSecretBestEffort(projectEnvSecretName(org.orgId, removed.id));
  }

  private async rowExists(orgId: string, runnerId: string, entryId: string): Promise<boolean> {
    const found = await withOrg(this.db, orgId, (tx) =>
      tx
        .select({ id: projectEnvVars.id })
        .from(projectEnvVars)
        .where(and(eq(projectEnvVars.id, entryId), eq(projectEnvVars.runnerId, runnerId)))
        .limit(1),
    );
    return found.length > 0;
  }

  private entryWhere(runnerId: string, name: string, kind: 'plain' | 'secret') {
    return and(eq(projectEnvVars.runnerId, runnerId), eq(projectEnvVars.name, name), eq(projectEnvVars.kind, kind));
  }

  /** 409 at `/mode` when the org policy or the caller's permissions refuse adding an Exposed secret. */
  private async assertExposedAllowed(org: OrgContext, access: Access, projectId: string): Promise<void> {
    if (await this.policy.canAddExposed(org, access, projectId)) return;
    throw exposedNotAllowed();
  }

  private async assertNameFree(tx: Tx, runnerId: string, name: string): Promise<void> {
    const existing = await tx
      .select({ id: projectEnvVars.id })
      .from(projectEnvVars)
      .where(and(eq(projectEnvVars.runnerId, runnerId), eq(projectEnvVars.name, name)))
      .limit(1);
    if (existing[0]) {
      throw new ConflictProblemException('Name already exists', [
        { pointer: '/name', detail: 'An entry with this name already exists.' },
      ]);
    }
  }

  /** A store failure is a fixed-message 500; only the error class is logged (a store message could echo the value). */
  private async storeOp(what: string, op: () => Promise<void>): Promise<void> {
    try {
      await op();
    } catch (err) {
      this.logger.error(`env secret store ${what} failed: ${err instanceof Error ? err.name : 'unknown'}`);
      // eslint-disable-next-line preserve-caught-error -- deliberate: the cause may echo the secret value.
      throw new Error('secret store unavailable');
    }
  }

  private async deleteSecretBestEffort(secretName: string): Promise<void> {
    try {
      await this.secrets.delete(secretName);
    } catch (err) {
      this.logger.error(`env secret store delete failed: ${err instanceof Error ? err.name : 'unknown'}`);
    }
  }

  /** Caller holds the runner lock. Edit and remove stay possible above a lowered cap: only `addEntry` checks it. */
  private async checkLimits(
    tx: Tx,
    runnerId: string,
    change: { addEntry: boolean; deltaBytes: number },
  ): Promise<void> {
    const [used] = await tx
      .select({
        count: sql<number>`count(*)::int`,
        bytes: sql<number>`coalesce(sum(${projectEnvVars.sizeBytes}), 0)::int`,
      })
      .from(projectEnvVars)
      .where(eq(projectEnvVars.runnerId, runnerId));
    const max = this.config.PROJECT_ENV_MAX_ENTRIES;
    if (change.addEntry && (used?.count ?? 0) >= max) {
      throw new ConflictException(`${ENV_CAP_DETAIL_PREFIX}${max} environment entries.`);
    }
    if (change.deltaBytes > 0 && (used?.bytes ?? 0) + change.deltaBytes > ENV_MAX_TOTAL_BYTES) {
      throw new ConflictException(`${ENV_SIZE_DETAIL_PREFIX}${ENV_MAX_TOTAL_BYTES} bytes (256 KiB) per project.`);
    }
  }

  private async handleOf(tx: Tx, userId: string): Promise<string> {
    const rows = await tx.select({ handle: user.handle }).from(user).where(eq(user.id, userId)).limit(1);
    return rows[0]?.handle ?? userId;
  }
}
