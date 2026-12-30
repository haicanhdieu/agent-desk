import { ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { connections, inboundEvents, projects, withOrg, type Db } from '@agentdesk/db';
import {
  PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE,
  type ManagedWebhookReason,
  type WebhookConfigurationDto,
} from '@agentdesk/contracts';
import { connectionSecretName, translatePluginError, type PluginHost, type SecretStore } from '@agentdesk/core';
import type { OrgContext } from '../auth/org-context';
import { ConflictProblemException } from '../common/zod-validation';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { PLUGIN_HOST } from '../providers/plugin-host.module';
import { ProjectsService } from '../projects/projects.service';
import { SECRET_STORE } from '../secrets/secret-store.module';

type ConnectionRow = typeof connections.$inferSelect;
type Admin = NonNullable<ReturnType<PluginHost['webhookAdmin']>>;
type Ctx = Parameters<Admin['list']>[0];
type Hook = Awaited<ReturnType<Admin['list']>>[number];

/** A refusal the admin can act on: the problem's `errors[].reason` says which, so the dialog can name the cause. */
export class ManagedWebhookConflict extends ConflictProblemException {
  constructor(
    readonly reason: ManagedWebhookReason,
    detail: string,
  ) {
    const issue = { pointer: '/connectionId', detail, reason };
    super(detail, [issue]);
    if (reason === 'reauth') Object.assign(this, { problemType: PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE });
  }
}

/** The `code` and `reason` of a plugin failure, read by shape: the SDK class is not a dependency of the API. */
function pluginFailureOf(e: unknown): { code: string | null; reason: string | null } {
  if (!(e instanceof Error) || e.name !== 'PluginError') return { code: null, reason: null };
  const { code, reason } = e as { code?: unknown; reason?: unknown };
  return {
    code: typeof code === 'string' ? code : null,
    reason: typeof reason === 'string' ? reason : null,
  };
}

/** For logs: the plugin error code or the error's name, never its message (it could carry provider text). */
function codeOf(e: unknown): string {
  return pluginFailureOf(e).code ?? (e instanceof Error ? e.name : 'error');
}

/**
 * Creates, lists and removes the webhooks of a provider whose webhook the desk manages (ADR-0106). The provider is the
 * source of truth: a read asks it live and corrects the `webhook_configured_at` flag both ways, and never touches the
 * board's mode (intake never reads the flag). Provider failures change nothing here.
 */
@Injectable()
export class ManagedWebhooksService {
  private readonly logger = new Logger(ManagedWebhooksService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(PLUGIN_HOST) private readonly host: PluginHost,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
    @Inject(ProjectsService) private readonly projectsService: ProjectsService,
  ) {}

  /** Whether the project's connection is of a provider whose webhook the desk manages; 404 when it is not this project's. */
  async isManaged(orgId: string, projectId: string, connectionId: string): Promise<boolean> {
    const row = await this.rowOf(orgId, projectId, connectionId);
    return this.host.isManagedWebhook(row.provider);
  }

  /** The webhook as the provider has it now. Corrects the flag both ways; the mode is untouched. */
  async status(orgId: string, projectId: string, connectionId: string): Promise<WebhookConfigurationDto> {
    const row = await this.rowOf(orgId, projectId, connectionId);
    const admin = this.adminOf(row);
    const setup = this.setupOf(orgId, row);
    const url = this.callbackUrl(setup, row);
    const project = await this.projectOf(orgId, projectId);
    const boardPath = project.boardConnectionId === row.id ? project.boardPath : null;

    const hooks = await this.listHooks(admin, await this.ctxOf(orgId, row), url);
    const present = boardPath !== null && hooks.some((h) => h.path === boardPath);
    const configuredAt = await this.reconcile(orgId, row, present);
    const names = await this.boardNames(orgId, row.id);
    const board = (path: string) => ({ path, name: names.get(path) ?? path });

    // inbound_events has no connection id, so with two connections of one provider in a project this is the latest
    // event of either (the same limit as the manual flow).
    const [last] = await withOrg(this.db, orgId, (tx) =>
      tx
        .select({ at: inboundEvents.receivedAt })
        .from(inboundEvents)
        .where(
          and(
            eq(inboundEvents.projectId, projectId),
            eq(inboundEvents.provider, row.provider),
            eq(inboundEvents.channel, 'webhook'),
          ),
        )
        .orderBy(desc(inboundEvents.receivedAt))
        .limit(1),
    );
    return {
      url,
      values: setup.values,
      steps: setup.steps,
      usesSecret: setup.usesSecret,
      configured: configuredAt !== null,
      configuredAt: configuredAt?.toISOString() ?? null,
      lastEventAt: last?.at.toISOString() ?? null,
      managed: {
        board: boardPath === null ? null : board(boardPath),
        listensFor: setup.managed?.listensFor ?? '',
        webhooks: hooks.map((h) => ({ id: h.id, board: board(h.path), current: h.path === boardPath })),
        secretSet: (await this.host.webhookSecret(orgId, row.id)) !== null,
      },
    };
  }

  /**
   * Creates the webhook on the project's board. One already there means no second one; webhooks on an old board do not
   * block it. Sets the flag, never the mode.
   */
  async create(orgId: string, projectId: string, connectionId: string): Promise<WebhookConfigurationDto> {
    const row = await this.rowOf(orgId, projectId, connectionId);
    const admin = this.adminOf(row);
    const url = this.callbackUrl(this.setupOf(orgId, row), row);
    const project = await this.projectOf(orgId, projectId);
    const path = project.boardConnectionId === row.id ? project.boardPath : null;
    if (path === null || path === '') {
      throw new ManagedWebhookConflict('webhook_board_missing', 'This connection has no board to listen on.');
    }
    if ((await this.host.webhookSecret(orgId, row.id)) === null) {
      throw new ManagedWebhookConflict('webhook_secret_missing', 'The signing secret is not set.');
    }
    const ctx = await this.ctxOf(orgId, row);
    const existing = await this.listHooks(admin, ctx, url);
    if (!existing.some((h) => h.path === path)) {
      try {
        await admin.create(ctx, { url, path });
      } catch (e) {
        throw this.failure(e, 'create');
      }
    }
    await withOrg(this.db, orgId, (tx) =>
      tx
        .update(connections)
        .set({ webhookConfiguredAt: new Date() })
        .where(
          and(
            eq(connections.id, row.id),
            eq(connections.ownerProjectId, projectId),
            isNull(connections.webhookConfiguredAt),
          ),
        ),
    );
    return this.status(orgId, projectId, connectionId);
  }

  /**
   * Removes one webhook of this project's managed connections at the provider. The id is looked up in each connection's
   * own list (filtered by its callback URL), so another project's id is 404. Removing the current board's webhook
   * clears the flag and puts the board on Polling; an old-board one changes nothing else. A provider failure changes
   * nothing; a provider that no longer has it answers 404.
   */
  async remove(org: OrgContext, projectId: string, webhookId: string): Promise<void> {
    const { orgId } = org;
    const rows = await withOrg(this.db, orgId, (tx) =>
      tx.select().from(connections).where(eq(connections.ownerProjectId, projectId)).orderBy(connections.createdAt),
    );
    let failed: Error | null = null;
    for (const row of rows) {
      const admin = this.host.isManagedWebhook(row.provider) ? this.host.webhookAdmin(row.provider) : undefined;
      if (!admin) continue;
      const url = this.callbackUrl(this.setupOf(orgId, row), row);
      const ctx = await this.ctxOf(orgId, row);
      let hooks: Hook[];
      try {
        hooks = await this.listHooks(admin, ctx, url);
      } catch (e) {
        failed ??= e instanceof Error ? e : new Error('provider error');
        continue;
      }
      const hook = hooks.find((h) => h.id === webhookId);
      if (!hook) continue;

      try {
        await admin.remove(ctx, { id: hook.id });
      } catch (e) {
        throw this.failure(e, 'remove');
      }
      const project = await this.projectOf(orgId, projectId);
      if (project.boardConnectionId === row.id && project.boardPath === hook.path) {
        await withOrg(this.db, orgId, (tx) =>
          tx
            .update(connections)
            .set({ webhookConfiguredAt: null })
            .where(and(eq(connections.id, row.id), eq(connections.ownerProjectId, projectId))),
        );
        if (project.triggerMode === 'webhook') {
          await this.projectsService.update(org, projectId, { triggerMode: 'polling' });
        }
      }
      return;
    }
    // A listing that failed may have held the id: that is the answer, not "not found".
    if (failed) throw failed;
    throw new NotFoundException('Webhook not found');
  }

  /**
   * Best effort, for a disconnect or a changed credential: removes every webhook the connection has at the provider,
   * with the credential handed in. A failure is logged by webhook id and never thrown.
   */
  async removeAll(orgId: string, connectionId: string, credential: Ctx['credential']): Promise<void> {
    try {
      const [row] = await withOrg(this.db, orgId, (tx) =>
        tx.select().from(connections).where(eq(connections.id, connectionId)).limit(1),
      );
      if (!row || !this.host.isManagedWebhook(row.provider)) return;
      const admin = this.adminOf(row);
      const url = this.callbackUrl(this.setupOf(orgId, row), row);
      const ctx: Ctx = { connectionId: row.id, externalId: row.externalId, config: row.config, credential };
      for (const hook of await admin.list(ctx, { url })) {
        try {
          await admin.remove(ctx, { id: hook.id });
        } catch (e) {
          this.logger.warn(`managed webhook ${hook.id} was not removed: ${codeOf(e)}`);
        }
      }
    } catch (e) {
      this.logger.warn(`managed webhooks of connection ${connectionId} were not listed: ${codeOf(e)}`);
    }
  }

  private async rowOf(orgId: string, projectId: string, connectionId: string): Promise<ConnectionRow> {
    const [row] = await withOrg(this.db, orgId, (tx) =>
      tx
        .select()
        .from(connections)
        .where(and(eq(connections.id, connectionId), eq(connections.ownerProjectId, projectId)))
        .limit(1),
    );
    if (!row) throw new NotFoundException('Connection not found');
    return row;
  }

  private async projectOf(
    orgId: string,
    projectId: string,
  ): Promise<Pick<typeof projects.$inferSelect, 'boardConnectionId' | 'boardPath' | 'triggerMode'>> {
    const [project] = await withOrg(this.db, orgId, (tx) =>
      tx
        .select({
          boardConnectionId: projects.boardConnectionId,
          boardPath: projects.boardPath,
          triggerMode: projects.triggerMode,
        })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1),
    );
    if (!project) throw new NotFoundException('Project not found');
    return project;
  }

  private adminOf(row: ConnectionRow): Admin {
    const admin = this.host.isManagedWebhook(row.provider) ? this.host.webhookAdmin(row.provider) : undefined;
    if (!admin) throw new ConflictException('This provider does not manage its webhook');
    return admin;
  }

  private setupOf(orgId: string, row: ConnectionRow) {
    const setup = this.host.webhookSetupOf(row.provider, this.config.PUBLIC_ORIGIN, orgId, row.id);
    if (!setup) throw new ConflictException('This provider has no webhook setup on this deployment');
    return setup;
  }

  /** The URL the provider calls: the first value of the setup is "Webhook URL". */
  private callbackUrl(setup: NonNullable<ReturnType<PluginHost['webhookSetupOf']>>, row: ConnectionRow): string {
    const url = setup.values[0]?.value;
    if (!url) throw new ConflictException(`The webhook URL of connection ${row.id} is unknown`);
    return url;
  }

  private async ctxOf(orgId: string, row: ConnectionRow): Promise<Ctx> {
    const credential = (await this.secrets.get(connectionSecretName(orgId, row.id))) ?? {};
    return { connectionId: row.id, externalId: row.externalId, config: row.config, credential };
  }

  private async listHooks(admin: Admin, ctx: Ctx, url: string): Promise<Hook[]> {
    try {
      return await admin.list(ctx, { url });
    } catch (e) {
      throw this.failure(e, 'list');
    }
  }

  /** Board names for the webhook rows; a board the provider cannot name (or a failed read) shows its path. */
  private async boardNames(orgId: string, connectionId: string): Promise<Map<string, string>> {
    try {
      const bound = await this.host.load(orgId, connectionId);
      const boards = (await bound?.board().listBoards()) ?? [];
      return new Map(boards.map((b) => [b.path, b.name]));
    } catch {
      return new Map();
    }
  }

  /** Makes the flag say what the provider says. The first confirmation keeps its time; the mode is never changed. */
  private async reconcile(orgId: string, row: ConnectionRow, present: boolean): Promise<Date | null> {
    if (present === (row.webhookConfiguredAt !== null)) return row.webhookConfiguredAt;
    const at = present ? new Date() : null;
    await withOrg(this.db, orgId, (tx) =>
      tx.update(connections).set({ webhookConfiguredAt: at }).where(eq(connections.id, row.id)),
    );
    return at;
  }

  /** What a plugin failure means to the admin: a named conflict, a 404, or the shared 409 / 503 / 429 translation. */
  private failure(e: unknown, op: 'list' | 'create' | 'remove'): Error {
    const { code, reason } = pluginFailureOf(e);
    if (reason === 'webhook_unreachable') {
      return new ManagedWebhookConflict('webhook_unreachable', 'The provider could not reach Agent Desk.');
    }
    if (code === 'reauth') {
      return new ManagedWebhookConflict('reauth', 'The provider refused the connection credentials.');
    }
    if (code === 'not_found') {
      if (op === 'remove') return new NotFoundException('Webhook not found');
      if (op === 'create') return new ManagedWebhookConflict('webhook_board_missing', 'The board was not found.');
    }
    this.logger.warn(`managed webhook ${op} failed: ${codeOf(e)}`);
    return translatePluginError(e) ?? (e instanceof Error ? e : new Error('provider error'));
  }
}
