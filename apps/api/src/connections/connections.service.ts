import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import {
  connections,
  organization,
  pollCursors,
  projects,
  user,
  webhookTargets,
  withOrg,
  type Db,
} from '@agentdesk/db';
import {
  can,
  type BoardDto,
  type ConnectFormRequest,
  type ConnectionDto,
  type ConnectionHealth,
  type InstallRequest,
  type InstallResponse,
  type ProviderDto,
  type ReconnectRequest,
  type ReconnectResponse,
  type RepoDto,
} from '@agentdesk/contracts';
import {
  ConnectionUnavailableError,
  connectionHealth,
  connectionWebhookOf,
  loadAccess,
  toProviderDto,
  translatePluginError,
  targetOutcomeOf,
  triggerModesOf,
  webhookFactsOf,
  type InstalledProvider,
  type PluginHost,
  type ProviderRegistry,
} from '@agentdesk/core';
import { orgMembership } from '../access/check-access';
import { OrgSuspendedException } from '../common/org-suspended';
import { isUniqueViolation } from '../common/pg-errors';
import { ValidationProblemException, type ValidationIssue } from '../common/zod-validation';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { PLUGIN_HOST } from '../providers/plugin-host.module';
import { ProjectSchedules } from '../projects/project-schedules';
import { signState, verifyState } from './install-state';

type ConnectionRow = typeof connections.$inferSelect;
type Method = ProviderDto['connect'][number];
type FormMethod = Extract<Method, { kind: 'form' }>;
type ConnectPart = ReturnType<InstalledProvider['runtime']>['connect'];
type Completed = Awaited<ReturnType<ConnectPart['completeConnect']>>;

/** The connect method id and the acting-as login are kept in the connection's `config`. */
function configString(config: ConnectionRow['config'], key: string): string | null {
  const value = config[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The provider's installation settings page, kept in `config.manageUrl`; null when the provider gave none. */
function manageUrlOf(config: ConnectionRow['config']): string | null {
  return configString(config, 'manageUrl');
}

/** Health from the stored status alone. Kept for the project reads that Task 17 moves onto the plugin host. */
export function healthOfStatus(status: string): ConnectionHealth {
  if (status === 'revoked') return 'needs_reconnect';
  if (status === 'suspended') return 'unavailable';
  return 'working';
}

/**
 * What a person sees of a connection. Capabilities are limited to what the installed plugin serves; health says
 * whether it works, needs a reconnect, or its plugin is not installed (the row is kept either way).
 */
export function toConnectionDto(
  row: ConnectionRow,
  registry: ProviderRegistry,
  connectedBy: string | null,
): ConnectionDto {
  const provider = registry.get(row.provider);
  const status = row.status === 'suspended' || row.status === 'revoked' ? row.status : 'active';
  const methodId = configString(row.config, 'method');
  const method = provider?.manifest.connect.find((m) => m.id === methodId);
  return {
    id: row.id,
    provider: row.provider,
    capabilities: {
      code: row.capabilities.code && (provider?.capabilities.code ?? false),
      board: row.capabilities.board && (provider?.capabilities.board ?? false),
    },
    accountName: row.accountName,
    status,
    health: connectionHealth(row, registry),
    method: method ? { id: method.id, label: method.label } : null,
    actingAs: configString(row.config, 'actingAs'),
    connectedBy,
    manageUrl: manageUrlOf(row.config),
    webhook: connectionWebhookOf(webhookFactsOf(row, provider)),
    // Placeholder, replaced by Task 10 (display values come from the connection config).
    displayValues: [],
    createdAt: row.createdAt.toISOString(),
  };
}

/** The stored config after a (re)connect: what the connection had, minus what depends on the method, plus the fresh values. */
function nextConfig(existing: ConnectionRow['config'], fresh: ConnectionRow['config']): ConnectionRow['config'] {
  const { method: _method, actingAs: _actingAs, ...kept } = existing;
  return { ...kept, ...fresh };
}

const pointerKey = (key: string): string => key.replace(/~/g, '~0').replace(/\//g, '~1');

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/** A plugin failure as the error callers know; anything else passes through. */
function pluginFailure(e: unknown): Error {
  return translatePluginError(e) ?? (e instanceof Error ? e : new Error('provider error'));
}

/** The `code` of a plugin error, for logs. Never the message: that could carry provider text. */
function codeOf(e: unknown): string {
  if (typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string') return e.code;
  return e instanceof Error ? e.name : 'error';
}

/** The connect could not finish; the person lands back on the Connections page with that said. */
class ConnectRefused extends Error {
  constructor(readonly reason: 'provider' | 'account') {
    super('connect refused');
  }
}

@Injectable()
export class ConnectionsService {
  private readonly logger = new Logger(ConnectionsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(PLUGIN_HOST) private readonly host: PluginHost,
    @Inject(ProjectSchedules) private readonly schedules: ProjectSchedules,
  ) {}

  private requireProvider(id: string): InstalledProvider {
    const provider = this.host.registry.get(id);
    if (!provider) throw new NotFoundException('Provider not found');
    return provider;
  }

  /** Where the provider sends the browser back after an install: our callback route. */
  private redirectUri(provider: InstalledProvider): string {
    return `${this.config.PUBLIC_ORIGIN}/api/connections/${encodeURIComponent(provider.manifest.id)}/callback`;
  }

  /** A method of the provider by id, or its first one when none is named. */
  private method(provider: InstalledProvider, methodId: string | undefined | null): Method {
    const methods = toProviderDto(provider).connect;
    const found = methodId ? methods.find((m) => m.id === methodId) : methods[0];
    if (!found) throw new BadRequestException('Unknown connect method');
    return found;
  }

  private redirectMethod(provider: InstalledProvider, methodId: string | undefined | null): Method {
    const methods = toProviderDto(provider).connect;
    const found = methodId ? methods.find((m) => m.id === methodId) : methods.find((m) => m.kind === 'redirect');
    if (found?.kind !== 'redirect') throw new BadRequestException('This connect method is not a redirect');
    return found;
  }

  private formMethod(provider: InstalledProvider, methodId: string): FormMethod {
    const found = toProviderDto(provider).connect.find((m) => m.id === methodId);
    if (found?.kind !== 'form') throw new BadRequestException('This connect method is not a form');
    return found;
  }

  /** The person's fields checked against the manifest's declared ones: no unknown key, every field given, urls over https. */
  private checkedFields(method: FormMethod, given: Record<string, string>): Record<string, string> {
    const issues: ValidationIssue[] = [];
    const declared = new Set(method.fields.map((f) => f.key));
    for (const key of Object.keys(given)) {
      if (!declared.has(key))
        issues.push({ pointer: `/fields/${pointerKey(key)}`, detail: 'Not a field of this method.' });
    }
    const fields: Record<string, string> = {};
    for (const field of method.fields) {
      const value = given[field.key]?.trim() ?? '';
      const pointer = `/fields/${pointerKey(field.key)}`;
      if (value === '') issues.push({ pointer, detail: `Enter ${field.label.toLowerCase()}.` });
      else if (field.type === 'url' && !isHttpsUrl(value)) {
        issues.push({ pointer, detail: 'Enter a full URL that starts with https://.' });
      } else fields[field.key] = value;
    }
    if (issues.length > 0) throw new ValidationProblemException(issues);
    return fields;
  }

  async list(orgId: string): Promise<ConnectionDto[]> {
    const rows = await withOrg(this.db, orgId, (tx) =>
      tx
        .select({ row: connections, connectedBy: user.name })
        .from(connections)
        .leftJoin(user, eq(user.id, connections.linkedByUserId))
        .orderBy(connections.createdAt),
    );
    return rows.map((r) => toConnectionDto(r.row, this.host.registry, r.connectedBy));
  }

  private async rowOf(orgId: string, connectionId: string): Promise<ConnectionRow> {
    const row = await withOrg(this.db, orgId, async (tx) => {
      const rows = await tx.select().from(connections).where(eq(connections.id, connectionId)).limit(1);
      return rows[0];
    });
    if (!row) throw new NotFoundException('Connection not found');
    return row;
  }

  private async dtoOf(orgId: string, connectionId: string): Promise<ConnectionDto> {
    const found = (await this.list(orgId)).find((c) => c.id === connectionId);
    if (!found) throw new NotFoundException('Connection not found');
    return found;
  }

  /** Signs the state and asks the plugin for the provider's page. */
  private async start(i: {
    orgId: string;
    userId: string;
    provider: InstalledProvider;
    method: Method;
    connectionId?: string;
  }): Promise<InstallResponse> {
    const state = signState(this.config.BETTER_AUTH_SECRET, {
      orgId: i.orgId,
      userId: i.userId,
      provider: i.provider.manifest.id,
      methodId: i.method.id,
      ...(i.connectionId ? { connectionId: i.connectionId } : {}),
    });
    try {
      const { url } = await i.provider.runtime().connect.startConnect({
        methodId: i.method.id,
        state,
        redirectUri: this.redirectUri(i.provider),
      });
      return { url };
    } catch (e) {
      throw pluginFailure(e);
    }
  }

  async install(orgId: string, userId: string, providerId: string, body: InstallRequest): Promise<InstallResponse> {
    const provider = this.requireProvider(providerId);
    const method = this.redirectMethod(provider, body.method);
    return this.start({ orgId, userId, provider, method });
  }

  /**
   * Verifies the signed state, completes the connect at the provider and saves the connection. Returns the redirect
   * target. The state binds {orgId, userId}: only that user (session) may redeem it, and must still be a member of the
   * org and still hold connection:create at org scope. Replay by the same user is harmless: the save is idempotent
   * (same provider account, same org).
   */
  async complete(providerId: string, params: Record<string, string>, sessionUserId: string): Promise<string> {
    const identity = verifyState(this.config.BETTER_AUTH_SECRET, params['state'] ?? '');
    if (!identity) throw new BadRequestException('Invalid or expired install state');
    if (identity.userId !== sessionUserId) throw new ForbiddenException('Install state belongs to another user');
    const { orgId, userId } = identity;
    // The state's org is not the guard's pinned (session) org, so the guard's membership and org-active checks do not
    // cover it: decide both here. A non-member keeps the plain 403 and never learns the org's status.
    const membership = await orgMembership(this.db, { userId, orgId });
    if (membership === 'none') throw new ForbiddenException('Not a member of the organization');
    if (membership === 'suspended') {
      this.logger.log(`org suspended orgId=${orgId} userId=${userId} routeKey=connections.callback`);
      throw new OrgSuspendedException();
    }
    // The state was minted earlier, possibly for another org than the session's active one, and the user's grants may
    // have changed since: re-check connection:create at org scope now, under the state's org. Fails closed.
    const access = await withOrg(this.db, orgId, (tx) => loadAccess(tx, userId));
    if (!can(access, 'connection:create')) throw new ForbiddenException('Not allowed for your role here');
    const provider = this.requireProvider(providerId);
    if (identity.provider !== undefined && identity.provider !== providerId) {
      throw new BadRequestException('Invalid or expired install state');
    }
    const method = this.redirectMethod(provider, identity.methodId);

    const org = await this.db.orm
      .select({ slug: organization.slug })
      .from(organization)
      .where(eq(organization.id, orgId))
      .limit(1);
    const slug = org[0]?.slug;
    if (!slug) throw new BadRequestException('Invalid or expired install state');
    const page = `${this.config.PUBLIC_ORIGIN}/o/${encodeURIComponent(slug)}/settings/connections`;

    try {
      const { state: _state, ...providerParams } = params;
      let completed: Completed;
      try {
        completed = await provider.runtime().connect.completeConnect({
          methodId: method.id,
          params: providerParams,
          redirectUri: this.redirectUri(provider),
        });
      } catch (e) {
        this.logger.warn(`connect refused provider=${providerId} method=${method.id} code=${codeOf(e)}`);
        throw new ConnectRefused('provider');
      }
      const row = await this.save({ orgId, userId, provider, method, completed, connectionId: identity.connectionId });
      return `${page}?connected=${encodeURIComponent(providerId)}&connection=${row.id}`;
    } catch (e) {
      if (e instanceof ConnectRefused) return `${page}?connectError=${encodeURIComponent(providerId)}`;
      throw e;
    }
  }

  async connectForm(
    orgId: string,
    userId: string,
    providerId: string,
    body: ConnectFormRequest,
  ): Promise<ConnectionDto> {
    const provider = this.requireProvider(providerId);
    const method = this.formMethod(provider, body.method);
    const completed = await this.completeForm(provider, method, this.checkedFields(method, body.fields));
    const row = await this.save({ orgId, userId, provider, method, completed });
    return this.dtoOf(orgId, row.id);
  }

  async reconnect(
    orgId: string,
    userId: string,
    connectionId: string,
    body: ReconnectRequest,
  ): Promise<ReconnectResponse> {
    const row = await this.rowOf(orgId, connectionId);
    const provider = this.host.registry.get(row.provider);
    if (!provider) throw new ConflictException('This provider is not installed on this deployment');
    const method = this.method(provider, body.method ?? configString(row.config, 'method'));
    if (method.kind === 'redirect') {
      if (await this.repairedInPlace(orgId, row, body.method)) {
        return { kind: 'connected', connection: await this.dtoOf(orgId, row.id) };
      }
      const { url } = await this.start({ orgId, userId, provider, method, connectionId });
      return { kind: 'redirect', url };
    }
    const completed = await this.completeForm(provider, method, this.checkedFields(method, body.fields ?? {}));
    try {
      const saved = await this.save({ orgId, userId, provider, method, completed, connectionId });
      return { kind: 'connected', connection: await this.dtoOf(orgId, saved.id) };
    } catch (e) {
      if (e instanceof ConnectRefused) throw new ConflictException('The details belong to a different account');
      throw e;
    }
  }

  /**
   * A connection saved before methods were stored has no `config.method`, so its webhooks show as off and a redirect
   * cannot repair an app that is already installed. When the plugin confirms the stored credential really is the
   * requested method, the method is stored and the webhooks are checked again; nothing else changes. Any other case
   * (a stored method, no requested method, a row that is not active, a plugin that says no, a method saved meanwhile) returns false and the reconnect goes on as usual.
   */
  private async repairedInPlace(orgId: string, row: ConnectionRow, methodId: string | undefined): Promise<boolean> {
    if (!methodId || row.status !== 'active' || configString(row.config, 'method')) return false;
    try {
      const bound = await this.host.load(orgId, row.id);
      if (!bound || !(await bound.confirmMethod(methodId))) return false;
    } catch (e) {
      // A credential or plugin failure must not turn today's redirect into an error; log the name only, never the message.
      this.logger.warn(
        `method confirmation failed connectionId=${row.id} error=${e instanceof Error ? e.name : 'error'}`,
      );
      return false;
    }
    // Only the method key is merged, and only while it is still unset: a method saved meanwhile is not overwritten.
    const updated = await withOrg(this.db, orgId, (tx) =>
      tx
        .update(connections)
        .set({ config: sql`${connections.config} || ${JSON.stringify({ method: methodId })}::jsonb` })
        .where(and(eq(connections.id, row.id), sql`${connections.config}->>'method' is null`))
        .returning({ id: connections.id }),
    );
    if (updated.length === 0) return false;
    await this.recheckWebhooks(orgId, row.id);
    return true;
  }

  private async completeForm(
    provider: InstalledProvider,
    method: FormMethod,
    fields: Record<string, string>,
  ): Promise<Completed> {
    try {
      return await provider.runtime().connect.completeConnect({
        methodId: method.id,
        fields,
        redirectUri: this.redirectUri(provider),
      });
    } catch (e) {
      throw pluginFailure(e);
    }
  }

  /**
   * Saves a completed connect: the row (created, refreshed, or kept and re-activated on a reconnect), its credential
   * and its webhook secret (kept on a reconnect, new otherwise) in the SecretStore, and polling sides that were paused
   * for a revoked token. A connect registers no hook: that happens when a side is saved with Webhook. A reconnect
   * forgets what was known about the connection's hooks and has the webhook-check workflow look again.
   */
  private async save(i: {
    orgId: string;
    userId: string;
    provider: InstalledProvider;
    method: Method;
    completed: Completed;
    connectionId?: string | undefined;
  }): Promise<ConnectionRow> {
    const { orgId, userId, provider, method, completed } = i;
    const fresh: ConnectionRow['config'] = {
      ...completed.config,
      method: method.id,
      ...(completed.actingAs ? { actingAs: completed.actingAs.login } : {}),
      ...(completed.manageUrl ? { manageUrl: completed.manageUrl } : {}),
    };
    let row: ConnectionRow;
    try {
      row = await this.upsert({
        orgId,
        userId,
        providerId: provider.manifest.id,
        completed,
        fresh,
        connectionId: i.connectionId,
      });
    } catch (err) {
      // (org_id, owner_project_id, provider, external_id) is unique: a concurrent connect for the same account inserted it first.
      if (isUniqueViolation(err)) throw new ConflictException('Connection already exists');
      throw err;
    }
    // A reconnect keeps the webhook secret: a hook registered earlier (or left behind on the provider) still verifies,
    // and a failed registration cannot strand a secret that matches no hook.
    const webhookSecret = (await this.host.webhookSecret(orgId, row.id)) ?? randomBytes(32).toString('hex');
    await this.host.saveCredential(orgId, row.id, completed.credential, webhookSecret);
    if (i.connectionId) await this.recheckWebhooks(orgId, row.id);
    await this.resumeRevokedPolling(orgId, row.id);
    return row;
  }

  /**
   * A reconnect may fix or break what the connection can do with hooks: its stored per-path results and its
   * connection-wide reason no longer hold. They are cleared, then the webhook-check workflow looks again (best effort:
   * a failed start is logged and the next deploy check or Check now catches up).
   */
  private async recheckWebhooks(orgId: string, connectionId: string): Promise<void> {
    await withOrg(this.db, orgId, async (tx) => {
      await tx.delete(webhookTargets).where(eq(webhookTargets.connectionId, connectionId));
      await tx.update(connections).set({ webhookReason: null }).where(eq(connections.id, connectionId));
    });
    try {
      await this.schedules.startWebhookCheck(orgId, connectionId);
    } catch (err) {
      this.logger.warn(
        `webhook check start failed connectionId=${connectionId} error=${err instanceof Error ? err.name : 'error'}`,
      );
    }
  }

  /** Inserts the connection, or refreshes and re-activates it when this org already has it (idempotent). */
  private upsert(i: {
    orgId: string;
    userId: string;
    providerId: string;
    completed: Completed;
    fresh: ConnectionRow['config'];
    connectionId?: string | undefined;
  }): Promise<ConnectionRow> {
    const { orgId, userId, providerId, completed, fresh } = i;
    return withOrg(this.db, orgId, async (tx) => {
      const where = i.connectionId
        ? and(eq(connections.id, i.connectionId), eq(connections.provider, providerId))
        : and(eq(connections.provider, providerId), eq(connections.externalId, completed.externalId));
      const [existing] = await tx.select().from(connections).where(where).limit(1);
      if (i.connectionId && !existing) throw new NotFoundException('Connection not found');
      if (existing) {
        // A reconnect keeps the row, and projects and webhooks find it by its account: it must be the same account.
        if (existing.externalId !== completed.externalId) throw new ConnectRefused('account');
        const [updated] = await tx
          .update(connections)
          .set({
            accountName: completed.accountName,
            capabilities: completed.capabilities,
            config: nextConfig(existing.config, fresh),
            status: 'active',
            linkedByUserId: userId,
          })
          .where(eq(connections.id, existing.id))
          .returning();
        return updated ?? existing;
      }
      const [inserted] = await tx
        .insert(connections)
        .values({
          orgId,
          provider: providerId,
          externalId: completed.externalId,
          accountName: completed.accountName,
          capabilities: completed.capabilities,
          config: fresh,
          linkedByUserId: userId,
        })
        .returning();
      if (!inserted) throw new Error('connection insert returned no row');
      return inserted;
    });
  }

  /**
   * Without a sign-in token there is nothing to look installations up with: a GitHub App that was installed earlier is
   * linked by connecting it (its callback runs its own user authorization). This answers the org's connections.
   */
  async sync(orgId: string, providerId: string): Promise<ConnectionDto[]> {
    this.requireProvider(providerId);
    return this.list(orgId);
  }

  /**
   * The connection is healthy again: polling projects paused as `token_revoked` resume. Each Schedule is unpaused
   * first; only projects whose unpause succeeded get their `token_revoked` reason cleared. A failed unpause keeps the
   * reason (the Schedule is still paused), so the next successful callback retries it.
   */
  private async resumeRevokedPolling(orgId: string, connectionId: string): Promise<void> {
    // A cursor belongs to the connection of its side: the board cursor to the board connection, the code cursor to the
    // code connection. Only the cursors of this connection resume; the other side of a mixed project may still be revoked.
    const candidates = await withOrg(this.db, orgId, (tx) =>
      tx
        .select({ id: projects.id, side: pollCursors.side })
        .from(projects)
        .innerJoin(pollCursors, eq(pollCursors.projectId, projects.id))
        .where(
          and(
            eq(pollCursors.pausedReason, 'token_revoked'),
            // Only a Polling side resumes: a Webhook side has no poll to restart.
            or(
              and(
                eq(pollCursors.side, 'board'),
                eq(projects.boardConnectionId, connectionId),
                eq(projects.triggerMode, 'polling'),
              ),
              and(
                eq(pollCursors.side, 'code'),
                eq(projects.codeConnectionId, connectionId),
                eq(projects.codeTriggerMode, 'polling'),
              ),
            ),
          ),
        ),
    );
    const sidesByProject = new Map<string, string[]>();
    for (const { id, side } of candidates) sidesByProject.set(id, [...(sidesByProject.get(id) ?? []), side]);
    const resumed: { id: string; sides: string[] }[] = [];
    for (const [id, sides] of sidesByProject) {
      try {
        await this.schedules.unpause(id);
        resumed.push({ id, sides });
      } catch (err) {
        this.logger.warn(
          `unpause poll schedule failed for project ${id}: ${err instanceof Error ? err.name : 'error'}`,
        );
      }
    }
    if (resumed.length === 0) return;
    await withOrg(this.db, orgId, async (tx) => {
      for (const { id, sides } of resumed) {
        await tx
          .update(pollCursors)
          .set({ pausedReason: null, lastError: null, failures: 0, nextPollAt: null })
          .where(
            and(
              eq(pollCursors.projectId, id),
              inArray(pollCursors.side, sides),
              eq(pollCursors.pausedReason, 'token_revoked'),
            ),
          );
      }
    });
  }

  private async bound(orgId: string, connectionId: string) {
    const bound = await this.host.load(orgId, connectionId);
    if (!bound) throw new NotFoundException('Connection not found');
    return bound;
  }

  /** What decides each path's modes: the connection's facts and the last registration result per path. */
  private async modesContext(orgId: string, connectionId: string, provider: InstalledProvider | null) {
    const row = await this.rowOf(orgId, connectionId);
    const targets = await withOrg(this.db, orgId, (tx) =>
      tx.select().from(webhookTargets).where(eq(webhookTargets.connectionId, connectionId)),
    );
    const byPath = new Map(targets.map((x) => [x.path, x]));
    const facts = webhookFactsOf(row, provider);
    const intake = provider?.manifest.intake ?? [];
    return (path: string) => {
      const stored = byPath.get(path);
      const { modes, webhookReason } = triggerModesOf({
        intake,
        ...facts,
        target: stored ? targetOutcomeOf(stored) : null,
      });
      return { triggerModes: modes, webhookReason };
    };
  }

  async repos(orgId: string, connectionId: string): Promise<RepoDto[]> {
    const bound = await this.bound(orgId, connectionId);
    try {
      const [repos, modesOf] = await Promise.all([
        bound.code().listRepos(),
        this.modesContext(orgId, connectionId, bound.provider),
      ]);
      return repos.map((r) => ({
        repoPath: r.repoPath,
        private: r.private,
        defaultBranch: r.defaultBranch,
        ...modesOf(r.repoPath),
      }));
    } catch (e) {
      throw this.unavailable(e);
    }
  }

  async boards(orgId: string, connectionId: string): Promise<BoardDto[]> {
    const bound = await this.bound(orgId, connectionId);
    try {
      const [boards, modesOf] = await Promise.all([
        bound.board().listBoards(),
        this.modesContext(orgId, connectionId, bound.provider),
      ]);
      return boards.map((b) => ({
        path: b.path,
        name: b.name,
        openTickets: b.openTickets,
        ...modesOf(b.path),
      }));
    } catch (e) {
      throw this.unavailable(e);
    }
  }

  /** A connection whose plugin is not installed (or lacks the capability) is a conflict, not a server error. */
  private unavailable(e: unknown): Error {
    if (e instanceof ConnectionUnavailableError) return new ConflictException('This provider is not available');
    return e instanceof Error ? e : new Error('provider error');
  }
}
