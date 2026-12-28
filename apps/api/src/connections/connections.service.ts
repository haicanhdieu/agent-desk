import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import { connections, inboundEvents, organization, pollCursors, projects, user, withOrg, type Db } from '@agentdesk/db';
import {
  DisplayValueDto,
  can,
  type BoardDto,
  type ConnectionDto,
  type ConnectionHealth,
  type ConnectionRequestBody,
  type ConnectionRequestDto,
  type ConnectStartResponse,
  type CredentialUpdateRequest,
  type ProjectConnectFormRequest,
  type ProjectConnectionItemDto,
  type ProviderDto,
  type RepoDto,
  type TicketSide,
  type UpdateWebhookConfigurationRequest,
  type WebhookConfigurationDto,
  type WebhookSetupDto,
} from '@agentdesk/contracts';
import {
  ConnectionUnavailableError,
  connectionHealth,
  connectionSecretName,
  loadAccess,
  ProviderReauthRequiredError,
  toProviderDto,
  translatePluginError,
  triggerModesOf,
  webhookAvailableOf,
  webhookReadyOf,
  type ConnectRequest,
  type InstalledProvider,
  type PluginAvailability,
  type PluginHost,
  type ProviderRegistry,
  type SecretStore,
} from '@agentdesk/core';
import { orgMembership } from '../access/check-access';
import { writeAuditEntry } from '../audit/audit-entry';
import { OrgSuspendedException } from '../common/org-suspended';
import { isUniqueViolation } from '../common/pg-errors';
import { PluginUnavailableException } from '../common/plugin-unavailable';
import { ValidationProblemException, type ValidationIssue } from '../common/zod-validation';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { PLUGIN_AVAILABILITY } from '../plugins/plugins.service';
import { PLUGIN_HOST } from '../providers/plugin-host.module';
import { ProjectSchedules } from '../projects/project-schedules';
import { ProjectsService, RunsInProgressException, countRunsInProgress } from '../projects/projects.service';
import { SECRET_STORE } from '../secrets/secret-store.module';
import { signState, verifyState, type InstallState } from './install-state';
import { ManagedWebhooksService } from './managed-webhooks.service';

type ConnectionRow = typeof connections.$inferSelect;
type Method = ProviderDto['connect'][number];
type FormMethod = Extract<Method, { kind: 'form' }>;
type RedirectMethod = Extract<Method, { kind: 'redirect' }>;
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

/** Health from the stored status alone. Kept for the project reads not yet moved onto the plugin host. */
export function healthOfStatus(status: string): ConnectionHealth {
  if (status === 'revoked') return 'needs_reconnect';
  if (status === 'suspended') return 'unavailable';
  return 'working';
}

/**
 * What a person sees of a connection. Capabilities are limited to what the installed plugin serves; health says
 * whether it works, needs a reconnect, or its plugin is not installed (the row is kept either way).
 */
/** The key of `connections.config` that holds the labelled, non-secret values a plugin shows (host.ts DISPLAY_VALUES_CONFIG_KEY). */
const DISPLAY_VALUES_KEY = 'displayValues';

/** The key of `connections.config` that holds the id of the start that last connected the row. */
const CONNECT_REQUEST_KEY = 'connectRequest';
/** The start whose `connection.connected` entry is written; set in the same transaction as the entry. */
const CONNECT_AUDITED_KEY = 'connectAudited';
/** How long a started connect waits for the person, or for an owner's approval at the provider. */
const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

function displayValuesOf(config: ConnectionRow['config']): ConnectionDto['displayValues'] {
  const parsed = z.array(DisplayValueDto).safeParse(config[DISPLAY_VALUES_KEY]);
  return parsed.success ? parsed.data : [];
}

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
    webhook: {
      available: webhookAvailableOf(provider),
      configured: row.webhookConfiguredAt !== null,
      configuredAt: row.webhookConfiguredAt?.toISOString() ?? null,
    },
    displayValues: displayValuesOf(row.config),
    createdAt: row.createdAt.toISOString(),
  };
}

/** The stored config after a (re)connect: what the connection had, minus what depends on the method, plus the fresh values. */
function nextConfig(existing: ConnectionRow['config'], fresh: ConnectionRow['config']): ConnectionRow['config'] {
  const {
    method: _method,
    actingAs: _actingAs,
    [DISPLAY_VALUES_KEY]: _shown,
    [CONNECT_REQUEST_KEY]: _request,
    ...kept
  } = existing;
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

/** The setup field a plugin refused (`setup_field_invalid`), or null for any other failure. Read by shape: the SDK class is not a dependency of the API. */
function setupFieldOf(e: unknown): string | null {
  if (reasonOf(e) !== 'setup_field_invalid') return null;
  const { field } = e as { field?: unknown };
  return typeof field === 'string' ? field : null;
}

/** The `reason` a plugin error carries, or null for any other failure. Read by shape, like `setupFieldOf`. */
function reasonOf(e: unknown): string | null {
  if (!(e instanceof Error) || e.name !== 'PluginError') return null;
  const { reason } = e as { reason?: unknown };
  return typeof reason === 'string' ? reason : null;
}

/** Whether the value matches the field's declared pattern; a field with none, or a pattern that does not compile, accepts any value. */
function matchesPattern(field: { pattern?: string | undefined }, value: string): boolean {
  if (field.pattern === undefined) return true;
  try {
    return new RegExp(field.pattern).test(value);
  } catch {
    return true;
  }
}

/** The `code` of a plugin error, for logs. Never the message: that could carry provider text. */
function codeOf(e: unknown): string {
  if (typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string') return e.code;
  return e instanceof Error ? e.name : 'error';
}

/** The status the provider answered with, for the log; `none` when it gave no answer. */
function upstreamStatusOf(e: unknown): string {
  if (typeof e === 'object' && e !== null && 'upstreamStatus' in e && typeof e.upstreamStatus === 'number') {
    return String(e.upstreamStatus);
  }
  return 'none';
}

/** Whether two credentials hold the same values under the same names. */
function sameCredential(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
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
    @Inject(ProjectsService) private readonly projectsService: ProjectsService,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
    @Inject(ManagedWebhooksService) private readonly managed: ManagedWebhooksService,
    @Inject(PLUGIN_AVAILABILITY) private readonly availability: PluginAvailability,
  ) {}

  private async requireProvider(orgId: string, id: string): Promise<InstalledProvider> {
    const provider = this.host.registry.get(id);
    if (!provider) throw new NotFoundException('Provider not found');
    await this.assertEnabled(orgId, provider);
    return provider;
  }

  /**
   * A connect, reconnect or edit on a plugin the platform or the org disabled is refused 409 (BR-20). Plugin ids are
   * `<id>-code` and `<id>-board`; the plugin counts as enabled while any capability it offers is.
   */
  private async assertEnabled(orgId: string, provider: InstalledProvider): Promise<void> {
    const { id } = provider.manifest;
    const offered = (['code', 'board'] as const).filter((side) => provider.capabilities[side]);
    for (const side of offered) {
      if (await this.availability.isEnabled(orgId, `${id}-${side}`)) return;
    }
    if (offered.length > 0) throw new PluginUnavailableException();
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

  private redirectMethod(provider: InstalledProvider, methodId: string | undefined | null): RedirectMethod {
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

  async listForProject(orgId: string, projectId: string): Promise<ProjectConnectionItemDto[]> {
    const { rows, project } = await withOrg(this.db, orgId, async (tx) => ({
      rows: await tx
        .select({ row: connections, connectedBy: user.name })
        .from(connections)
        .leftJoin(user, eq(user.id, connections.linkedByUserId))
        .where(eq(connections.ownerProjectId, projectId))
        .orderBy(connections.createdAt),
      project: (
        await tx
          .select({ code: projects.codeConnectionId, board: projects.boardConnectionId })
          .from(projects)
          .where(eq(projects.id, projectId))
          .limit(1)
      )[0],
    }));
    if (!project) throw new NotFoundException('Project not found');
    return rows.map((r) => ({
      ...toConnectionDto(r.row, this.host.registry, r.connectedBy),
      usedBy: { code: project.code === r.row.id, board: project.board === r.row.id },
    }));
  }

  private async rowOf(orgId: string, projectId: string, connectionId: string): Promise<ConnectionRow> {
    const row = await withOrg(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(connections)
        .where(and(eq(connections.id, connectionId), eq(connections.ownerProjectId, projectId)))
        .limit(1);
      return rows[0];
    });
    if (!row) throw new NotFoundException('Connection not found');
    return row;
  }

  private async dtoOf(orgId: string, projectId: string, connectionId: string): Promise<ConnectionDto> {
    const found = (await this.listForProject(orgId, projectId)).find((c) => c.id === connectionId);
    if (!found) throw new NotFoundException('Connection not found');
    const { usedBy: _usedBy, ...dto } = found;
    return dto;
  }

  /** What to enter in the provider's webhook form and whether it is set up; never the secret. */
  async getWebhookConfiguration(
    orgId: string,
    projectId: string,
    connectionId: string,
  ): Promise<WebhookConfigurationDto> {
    const row = await this.rowOf(orgId, projectId, connectionId);
    return this.webhookConfigurationOf(orgId, projectId, row);
  }

  /**
   * Saves the webhook secret a person typed, then marks the webhook set up. Secret first, flag second: a failed flag
   * write leaves the connection not ready and the same call again finishes it. Calls no provider. A plugin that
   * signs with the deployment's own secret (`usesSecret: false`) has nothing to store, so only the flag is set.
   */
  async putWebhookConfiguration(
    orgId: string,
    projectId: string,
    connectionId: string,
    req: UpdateWebhookConfigurationRequest,
  ): Promise<WebhookConfigurationDto> {
    const row = await this.rowOf(orgId, projectId, connectionId);
    const setup = this.webhookSetupOf(orgId, row);
    if (setup.issuedSecret && !matchesPattern(setup.issuedSecret, req.secret)) {
      // The message is the plugin's own, never the value.
      throw new ValidationProblemException([
        { pointer: '/secret', detail: setup.issuedSecret.invalid ?? 'This value is not accepted.' },
      ]);
    }
    if (setup.usesSecret) await this.host.setWebhookSecret(orgId, connectionId, req.secret);
    await this.markWebhookConfigured(orgId, projectId, connectionId);
    return this.webhookConfigurationOf(orgId, projectId, await this.rowOf(orgId, projectId, connectionId));
  }

  /** The plugin's webhook setup for the connection; a provider that is not installed or declares none is a conflict. */
  private webhookSetupOf(orgId: string, row: ConnectionRow): WebhookSetupDto {
    const setup = this.host.webhookSetupOf(row.provider, this.config.PUBLIC_ORIGIN, orgId, row.id);
    if (!setup) throw new ConflictException('This provider has no webhook setup on this deployment');
    return setup;
  }

  private async webhookConfigurationOf(
    orgId: string,
    projectId: string,
    row: ConnectionRow,
  ): Promise<WebhookConfigurationDto> {
    const setup = this.webhookSetupOf(orgId, row);
    // inbound_events has no connection id (a delivery is recorded per project, provider and channel), so with two
    // connections of one provider in a project this is the latest event of either; it cannot be narrowed here.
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
      url: setup.values[0]?.value ?? '',
      values: setup.values,
      steps: setup.steps,
      usesSecret: setup.usesSecret,
      ...(setup.issuedSecret ? { issuedSecret: setup.issuedSecret } : {}),
      configured: row.webhookConfiguredAt !== null,
      configuredAt: row.webhookConfiguredAt?.toISOString() ?? null,
      lastEventAt: last?.at.toISOString() ?? null,
    };
  }

  /**
   * Signs the state and asks the plugin for the provider's page. Starts a redirect connect (or, with `connectionId`, a reconnect) for the project. The method's setup fields are checked
   * here (required, pattern); the plugin checks the rest and may refuse one (`setup_field_invalid`). The values wait in
   * one Secret per project and provider, overwritten by each start, until the callback returns.
   */
  async startRequest(
    orgId: string,
    userId: string,
    projectId: string,
    body: ConnectionRequestBody,
  ): Promise<ConnectStartResponse> {
    const provider = await this.requireProvider(orgId, body.provider);
    const method = this.redirectMethod(provider, body.method);
    if (body.connectionId) {
      const row = await this.rowOf(orgId, projectId, body.connectionId);
      if (row.provider !== provider.manifest.id) throw new BadRequestException('The connection is of another provider');
    }
    const setup = this.checkedSetup(method, body.setup ?? {});
    const request: ConnectRequest = {
      id: randomUUID(),
      userId,
      methodId: method.id,
      ...(body.connectionId ? { connectionId: body.connectionId } : {}),
      startedAt: new Date().toISOString(),
    };
    const state = this.stateOf(orgId, projectId, provider, request);
    let url: string;
    let lookup: boolean | undefined;
    try {
      ({ url, lookup } = await provider.runtime().connect.startConnect({
        methodId: method.id,
        state,
        redirectUri: this.redirectUri(provider),
        ...(method.setup ? { setup } : {}),
      }));
    } catch (e) {
      const field = setupFieldOf(e);
      const declared = method.setup?.find((f) => f.key === field);
      if (field !== null && declared) {
        // The message is the field's own, never the value.
        throw new ValidationProblemException([
          {
            pointer: `/setup/${pointerKey(field)}`,
            detail:
              declared.messages?.invalid ??
              declared.messages?.mismatch ??
              `This ${declared.label.toLowerCase()} is not accepted.`,
          },
        ]);
      }
      throw pluginFailure(e);
    }
    if (!method.setup) return { url };
    await this.host.putConnectSetup(orgId, projectId, provider.manifest.id, setup, request);
    const canLookUp = lookup === true && provider.runtime().connect.lookupConnect !== undefined;
    return { url, ...(canLookUp ? { requestId: request.id } : {}) };
  }

  /** The signed state of one start, for the provider to hand back. Each call gives it a new expiry. */
  private stateOf(orgId: string, projectId: string, provider: InstalledProvider, request: ConnectRequest): string {
    return signState(this.config.BETTER_AUTH_SECRET, {
      orgId,
      userId: request.userId,
      projectId,
      provider: provider.manifest.id,
      methodId: request.methodId,
      requestId: request.id,
      ...(request.connectionId ? { connectionId: request.connectionId } : {}),
    });
  }

  /**
   * The start `requestId` while it waits: only for the person who made it, in this project. Null once it was completed,
   * another start took its place, or it is too old (its setup values are then removed).
   */
  private async waitingRequest(
    orgId: string,
    userId: string,
    projectId: string,
    requestId: string,
  ): Promise<{ provider: InstalledProvider; request: ConnectRequest; setup: Record<string, string> } | null> {
    for (const provider of this.host.registry.list()) {
      if (provider.runtime().connect.lookupConnect === undefined) continue;
      const { id } = provider.manifest;
      const waiting = await this.host.readConnectRequest(orgId, projectId, id);
      if (waiting?.request.id !== requestId || waiting.request.userId !== userId) continue;
      if (Date.now() - Date.parse(waiting.request.startedAt) >= REQUEST_TTL_MS) {
        await this.host.deleteConnectSetup(orgId, projectId, id);
        return null;
      }
      await this.assertEnabled(orgId, provider);
      return { provider, ...waiting };
    }
    return null;
  }

  /** The connection the start `requestId` ended in; null when it ended in none, or for another person's start. */
  private async connectionOfRequest(
    orgId: string,
    userId: string,
    projectId: string,
    requestId: string,
  ): Promise<string | null> {
    const rows = await withOrg(this.db, orgId, (tx) =>
      tx
        .select({ id: connections.id, config: connections.config })
        .from(connections)
        .where(and(eq(connections.ownerProjectId, projectId), eq(connections.linkedByUserId, userId))),
    );
    return rows.find((r) => configString(r.config, CONNECT_REQUEST_KEY) === requestId)?.id ?? null;
  }

  /**
   * Where a start is. The provider may never send the browser back (an App without a return address), so the web reads
   * this while the person is there: the plugin looks for the accounts with the setup values that wait. Saves nothing.
   */
  async requestOf(orgId: string, userId: string, projectId: string, requestId: string): Promise<ConnectionRequestDto> {
    const waiting = await this.waitingRequest(orgId, userId, projectId, requestId);
    if (!waiting) return this.connectedRequest(orgId, userId, projectId, requestId);
    const { provider, request, setup } = waiting;
    const connect = provider.runtime().connect;
    try {
      if (request.account !== undefined) {
        const confirm = await this.confirmUrl(orgId, projectId, waiting, { account: request.account });
        if (confirm) return { status: 'confirm', url: confirm.url };
      }
      const found = await connect.lookupConnect?.({ methodId: request.methodId, setup });
      if (!found || found.accounts.length === 0) return { status: 'waiting', approval: found?.approval === true };
      const { accounts } = found;
      // A reconnect stays on its own account when that is one of them; a single account needs no choice.
      const own = request.connectionId
        ? (await this.rowOf(orgId, projectId, request.connectionId)).externalId
        : undefined;
      const chosen = accounts.find((a) => a.id === own) ?? (accounts.length === 1 ? accounts[0] : undefined);
      return { status: 'found', accounts, accountId: chosen?.id ?? null };
    } catch (e) {
      throw pluginFailure(e);
    }
  }

  private async connectedRequest(
    orgId: string,
    userId: string,
    projectId: string,
    requestId: string,
  ): Promise<ConnectionRequestDto> {
    const connectionId = await this.connectionOfRequest(orgId, userId, projectId, requestId);
    if (!connectionId) throw new NotFoundException('Connection request not found');
    return { status: 'connected', connectionId };
  }

  /** The page where the person proves they may use the account, and that account; null when the plugin asks for no proof. */
  private async confirmUrl(
    orgId: string,
    projectId: string,
    i: { provider: InstalledProvider; request: ConnectRequest; setup: Record<string, string> },
    from: { account?: string; params?: Record<string, string> },
  ): Promise<{ url: string; account: string } | null> {
    const answer = await i.provider.runtime().connect.confirmConnect?.({
      methodId: i.request.methodId,
      state: this.stateOf(orgId, projectId, i.provider, i.request),
      redirectUri: this.redirectUri(i.provider),
      setup: i.setup,
      ...from,
    });
    return answer ?? null;
  }

  /**
   * Completes a start on the account it was found on. The plugin checks the account with the same rules as the callback:
   * it must be one of the project's own App, and when the setup values ask for the person's own authorization that
   * still has to run, so the answer is then `confirm` and the callback completes it.
   */
  async completeRequest(
    orgId: string,
    userId: string,
    projectId: string,
    requestId: string,
    accountId: string,
  ): Promise<ConnectionRequestDto> {
    const waiting = await this.waitingRequest(orgId, userId, projectId, requestId);
    if (!waiting) return this.connectedRequest(orgId, userId, projectId, requestId);
    const { provider, request, setup } = waiting;
    const providerId = provider.manifest.id;
    const method = this.redirectMethod(provider, request.methodId);
    try {
      const confirm = await this.confirmUrl(orgId, projectId, waiting, { account: accountId });
      if (confirm) {
        // A later start took the slot meanwhile: its values stay, and this one is over.
        if (!(await this.stillWaiting(orgId, projectId, providerId, requestId))) {
          throw new NotFoundException('Connection request not found');
        }
        await this.host.putConnectSetup(orgId, projectId, providerId, setup, { ...request, account: confirm.account });
        return { status: 'confirm', url: confirm.url };
      }
      const completed = await provider.runtime().connect.completeConnect({
        methodId: method.id,
        account: accountId,
        redirectUri: this.redirectUri(provider),
        setup,
      });
      const row = await this.finish({
        orgId,
        userId,
        projectId,
        provider,
        method,
        completed,
        connectionId: request.connectionId,
        requestId,
      });
      return { status: 'connected', connectionId: row.id };
    } catch (e) {
      const refusedAccount = e instanceof ConnectRefused;
      if (!refusedAccount && codeOf(e) !== 'reauth' && codeOf(e) !== 'conflict') throw pluginFailure(e);
      this.logger.warn(`connect refused provider=${providerId} method=${method.id} code=${codeOf(e)}`);
      await this.auditRefused({
        orgId,
        userId,
        projectId,
        providerId,
        methodId: method.id,
        connectionId: request.connectionId,
        reason: refusedAccount ? e.reason : 'provider',
      });
      if (refusedAccount) throw new ConflictException('The details belong to a different account');
      throw new ProviderReauthRequiredError();
    }
  }

  /** The setup values against the method's declared fields: no unknown key, required ones given, patterns matched. */
  private checkedSetup(method: RedirectMethod, given: Record<string, string>): Record<string, string> {
    const declared = method.setup ?? [];
    const issues: ValidationIssue[] = [];
    for (const key of Object.keys(given)) {
      if (!declared.some((f) => f.key === key))
        issues.push({ pointer: `/setup/${pointerKey(key)}`, detail: 'Not a setup field of this method.' });
    }
    const setup: Record<string, string> = {};
    for (const field of declared) {
      const raw = given[field.key] ?? '';
      const value = field.type === 'text' || field.type === 'url' ? raw.trim() : raw;
      const pointer = `/setup/${pointerKey(field.key)}`;
      if (value.trim() === '') {
        if (field.optional !== true)
          issues.push({ pointer, detail: field.messages?.required ?? `Enter ${field.label.toLowerCase()}.` });
        continue;
      }
      if (field.type === 'url' && !isHttpsUrl(value)) {
        issues.push({ pointer, detail: field.messages?.invalid ?? 'Enter a full URL that starts with https://.' });
      } else if (!matchesPattern(field, value)) {
        // `mismatch` is the plugin's own cross-check; a value that fails its declared pattern is `invalid`.
        issues.push({
          pointer,
          detail: field.messages?.invalid ?? field.messages?.mismatch ?? `Check ${field.label.toLowerCase()}.`,
        });
      } else setup[field.key] = value;
    }
    if (issues.length > 0) throw new ValidationProblemException(issues);
    return setup;
  }

  /**
   * Verifies the signed state, completes the connect at the provider and saves the connection. Returns the redirect
   * target. The state binds {orgId, userId, projectId}: only that user (session) may redeem it, and must still be a
   * member of the org and still hold project-level connection:create on that project (checked now, not when the state was
   * minted). Nothing is saved otherwise. A replay finds the pending setup spent and saves nothing more; when its own
   * start is the one that connected, it lands on that connection.
   */
  async complete(providerId: string, params: Record<string, string>, sessionUserId: string): Promise<string> {
    const identity = verifyState(this.config.BETTER_AUTH_SECRET, params['state'] ?? '');
    if (!identity) throw new BadRequestException('Invalid or expired install state');
    if (identity.userId !== sessionUserId) throw new ForbiddenException('Install state belongs to another user');
    const { orgId, userId, projectId } = identity;
    // The state's org is not the guard's pinned (session) org, so the guard's membership and org-active checks do not
    // cover it: decide both here. A non-member keeps the plain 403 and never learns the org's status.
    const membership = await orgMembership(this.db, { userId, orgId });
    if (membership === 'none') throw new ForbiddenException('Not a member of the organization');
    if (membership === 'suspended') {
      this.logger.log(`org suspended orgId=${orgId} userId=${userId} routeKey=connections.callback`);
      throw new OrgSuspendedException();
    }
    // The state was minted earlier and the user's grants may have changed since: re-check connection:create on the
    // state's project under the state's org. Fails closed. A project grant only counts for its own project.
    const access = await withOrg(this.db, orgId, (tx) => loadAccess(tx, userId));
    if (!can(access, 'connection:create', { projectId })) {
      throw new ForbiddenException('Not allowed for your role here');
    }
    const provider = await this.requireProvider(orgId, providerId);
    if (identity.provider !== undefined && identity.provider !== providerId) {
      throw new BadRequestException('Invalid or expired install state');
    }
    const method = this.redirectMethod(provider, identity.methodId);

    const found = await withOrg(this.db, orgId, async (tx) => {
      const [p] = await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1);
      return p !== undefined;
    });
    const org = await this.db.orm
      .select({ slug: organization.slug })
      .from(organization)
      .where(eq(organization.id, orgId))
      .limit(1);
    const slug = org[0]?.slug;
    if (!found || !slug) throw new BadRequestException('Invalid or expired install state');
    const page = `${this.config.PUBLIC_ORIGIN}/o/${encodeURIComponent(slug)}/p/${projectId}/desk/connections`;

    try {
      const { state: _state, ...providerParams } = params;
      // A method with setup fields needs the values its own start kept; without them (a replay, none was started, or a
      // later start took the slot) nothing is saved.
      const waiting = method.setup ? await this.waitingFor(orgId, projectId, providerId, identity) : null;
      if (method.setup && !waiting) {
        // The same start was completed already, from the page that waited for it: the person is connected.
        const done = identity.requestId
          ? await this.connectionOfRequest(orgId, userId, projectId, identity.requestId)
          : null;
        if (done) return `${page}?connected=${encodeURIComponent(providerId)}&connection=${done}`;
        throw new ConnectRefused('provider');
      }
      const setup = waiting?.setup;
      const account = waiting?.request?.account;
      let completed: Completed;
      try {
        completed = await provider.runtime().connect.completeConnect({
          methodId: method.id,
          params: providerParams,
          redirectUri: this.redirectUri(provider),
          ...(setup ? { setup } : {}),
          ...(account ? { account } : {}),
        });
      } catch (e) {
        if (reasonOf(e) === 'approval_pending') return `${page}?connectPending=${encodeURIComponent(providerId)}`;
        const confirm =
          reasonOf(e) === 'confirmation_required' && waiting?.request
            ? await this.confirmReturn(orgId, projectId, provider, waiting.request, waiting.setup, providerParams)
            : null;
        if (confirm) return confirm;
        this.logger.warn(`connect refused provider=${providerId} method=${method.id} code=${codeOf(e)}`);
        throw new ConnectRefused('provider');
      }
      const row = await this.finish({
        orgId,
        userId,
        projectId,
        provider,
        method,
        completed,
        connectionId: identity.connectionId,
        requestId: identity.requestId,
      });
      return `${page}?connected=${encodeURIComponent(providerId)}&connection=${row.id}`;
    } catch (e) {
      if (e instanceof ConnectRefused) {
        // The setup values are kept on a refusal: a stale or foreign callback must not spend a later start's values.
        await this.auditRefused({
          orgId,
          userId,
          projectId,
          providerId,
          methodId: method.id,
          connectionId: identity.connectionId,
          reason: e.reason,
        });
        return `${page}?connectError=${encodeURIComponent(providerId)}`;
      }
      throw e;
    }
  }

  /** The setup values that wait for the start a callback's state names; a state from before starts had ids takes any. */
  private async waitingFor(
    orgId: string,
    projectId: string,
    providerId: string,
    identity: InstallState,
  ): Promise<{ setup: Record<string, string>; request?: ConnectRequest } | null> {
    if (identity.requestId === undefined) {
      const setup = await this.host.readConnectSetup(orgId, projectId, providerId);
      return setup ? { setup } : null;
    }
    const waiting = await this.host.readConnectRequest(orgId, projectId, providerId);
    return waiting?.request.id === identity.requestId ? waiting : null;
  }

  /**
   * A callback that names an account without the person's proof goes on to the page that gives it, then comes back here.
   * The account waits with the setup values: that return may not name it.
   */
  private async confirmReturn(
    orgId: string,
    projectId: string,
    provider: InstalledProvider,
    request: ConnectRequest,
    setup: Record<string, string>,
    params: Record<string, string>,
  ): Promise<string | null> {
    let confirm: { url: string; account: string } | null;
    try {
      confirm = await this.confirmUrl(orgId, projectId, { provider, request, setup }, { params });
    } catch {
      return null;
    }
    if (!confirm || !(await this.stillWaiting(orgId, projectId, provider.manifest.id, request.id))) return null;
    const next = { ...request, account: confirm.account };
    await this.host.putConnectSetup(orgId, projectId, provider.manifest.id, setup, next);
    return confirm.url;
  }

  /**
   * Whether the values that wait are still those of this start: a later start takes the slot, and its values must not
   * be replaced or removed by an earlier one. A state from before starts had ids takes any.
   */
  private async stillWaiting(
    orgId: string,
    projectId: string,
    providerId: string,
    requestId: string | undefined,
  ): Promise<boolean> {
    if (requestId === undefined) return true;
    const waiting = await this.host.readConnectRequest(orgId, projectId, providerId);
    return waiting?.request.id === requestId;
  }

  /** Saves a completed redirect connect, drops its waiting setup values and writes the audit entry. */
  private async finish(i: {
    orgId: string;
    userId: string;
    projectId: string;
    provider: InstalledProvider;
    method: RedirectMethod;
    completed: Completed;
    connectionId: string | undefined;
    requestId: string | undefined;
  }): Promise<ConnectionRow> {
    const { orgId, userId, projectId, method, requestId } = i;
    const providerId = i.provider.manifest.id;
    const row = await this.save(i);
    if (method.setup && (await this.stillWaiting(orgId, projectId, providerId, requestId))) {
      await this.host.deleteConnectSetup(orgId, projectId, providerId);
    }
    // BR-37: the project's audit shows the connect. Ids and names only, never a value.
    // The connection is already saved and the setup Secret gone: a failed audit write must not turn that into a 500.
    try {
      await withOrg(this.db, orgId, async (tx) => {
        // The page that waits and the provider's return can both complete one start, and a completion can be retried
        // after a later step failed: one entry per start. Locked, so that only one of two writes it.
        const [current] = await tx
          .select({ config: connections.config })
          .from(connections)
          .where(eq(connections.id, row.id))
          .limit(1)
          .for('update');
        if (requestId !== undefined && current) {
          if (configString(current.config, CONNECT_AUDITED_KEY) === requestId) return;
          await tx
            .update(connections)
            .set({ config: { ...current.config, [CONNECT_AUDITED_KEY]: requestId } })
            .where(eq(connections.id, row.id));
        }
        await writeAuditEntry(tx, {
          orgId,
          actorUserId: userId,
          actorKind: 'member',
          action: 'connection.connected',
          targetType: 'connection',
          targetId: row.id,
          payload: { provider: providerId, method: method.id, reconnect: i.connectionId !== undefined },
          projectIds: [projectId],
        });
      });
    } catch (e) {
      this.logger.error(`connect audit write failed provider=${providerId} connectionId=${row.id} code=${codeOf(e)}`);
    }
    return row;
  }

  private async auditRefused(i: {
    orgId: string;
    userId: string;
    projectId: string;
    providerId: string;
    methodId: string;
    connectionId: string | undefined;
    reason: ConnectRefused['reason'];
  }): Promise<void> {
    await withOrg(this.db, i.orgId, (tx) =>
      writeAuditEntry(tx, {
        orgId: i.orgId,
        actorUserId: i.userId,
        actorKind: 'member',
        action: 'connection.connect_refused',
        targetType: 'connection',
        targetId: i.connectionId ?? i.projectId,
        payload: { provider: i.providerId, method: i.methodId, reason: i.reason },
        projectIds: [i.projectId],
      }),
    );
  }

  async connectForm(
    orgId: string,
    userId: string,
    projectId: string,
    body: ProjectConnectFormRequest,
  ): Promise<ConnectionDto> {
    const provider = await this.requireProvider(orgId, body.provider);
    const method = this.formMethod(provider, body.method);
    const completed = await this.completeForm(provider, method, this.checkedFields(method, body.fields));
    const row = await this.save({ orgId, userId, projectId, provider, method, completed });
    return this.dtoOf(orgId, projectId, row.id);
  }

  /** Replaces the credential of a form connection with details of the same account. */
  async updateCredential(
    orgId: string,
    userId: string,
    projectId: string,
    connectionId: string,
    body: CredentialUpdateRequest,
  ): Promise<ConnectionDto> {
    const row = await this.rowOf(orgId, projectId, connectionId);
    const provider = this.host.registry.get(row.provider);
    if (!provider) throw new ConflictException('This provider is not installed on this deployment');
    await this.assertEnabled(orgId, provider);
    const method = this.formMethod(
      provider,
      this.method(provider, body.method ?? configString(row.config, 'method')).id,
    );
    const completed = await this.completeForm(provider, method, this.checkedFields(method, body.fields));
    try {
      const saved = await this.save({ orgId, userId, projectId, provider, method, completed, connectionId });
      return this.dtoOf(orgId, projectId, saved.id);
    } catch (e) {
      if (e instanceof ConnectRefused) throw new ConflictException('The details belong to a different account');
      throw e;
    }
  }

  /**
   * Removes the connection: every side of the project that uses it is cleared (cursors and hook rows with it), the row
   * goes, then its Secrets. Refused with 409 while a run is in progress and a side would be cleared; a connection no
   * side uses has nothing to protect and goes at once. Run history keeps its own repository and ticket links.
   */
  async remove(orgId: string, _userId: string, projectId: string, connectionId: string): Promise<void> {
    const row = await this.rowOf(orgId, projectId, connectionId);
    const cleared = await withOrg(this.db, orgId, async (tx) => {
      const [project] = await tx
        .select({ code: projects.codeConnectionId, board: projects.boardConnectionId })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1)
        .for('update');
      if (!project) throw new NotFoundException('Project not found');
      const sides: TicketSide[] = [
        ...(project.code === connectionId ? (['code'] as const) : []),
        ...(project.board === connectionId ? (['board'] as const) : []),
      ];
      if (sides.length > 0) {
        const running = await countRunsInProgress(tx, projectId);
        if (running > 0) throw new RunsInProgressException(running);
        await this.projectsService.clearSides(tx, orgId, projectId, sides);
      }
      return sides.length > 0;
    });
    // The runs check has passed (a 409 above removed nothing). The provider's webhooks go while the credential is
    // still stored, outside the transaction: a slow provider must not hold the project row lock or a pooled
    // connection. Best effort, so a provider that fails never keeps the person from disconnecting.
    if (this.host.isManagedWebhook(row.provider)) {
      // A failed secret read is an empty credential (as in removeAll): the sides are already cleared, so a throw here
      // would skip the schedule update and a retry would not repeat it.
      let credential: Record<string, string> = {};
      try {
        credential = (await this.secrets.get(connectionSecretName(orgId, connectionId))) ?? {};
      } catch (e) {
        this.logger.warn(
          `connection secret read failed, provider webhooks not removed orgId=${orgId} connectionId=${connectionId} code=${codeOf(e)}`,
        );
      }
      await this.managed.removeAll(orgId, connectionId, credential);
    }
    try {
      await withOrg(this.db, orgId, (tx) =>
        tx.delete(connections).where(and(eq(connections.id, connectionId), eq(connections.ownerProjectId, projectId))),
      );
    } catch (e) {
      // The sides are already cleared: their schedules must follow even when the row delete fails.
      if (cleared) await this.projectsService.afterSidesChanged(orgId, projectId);
      throw e;
    }
    // The row is already gone, so a retry would answer 404: the schedule update of the cleared sides must not depend on
    // the Secret delete. A failed delete is logged (ids only) and the removal stands.
    try {
      await this.host.deleteConnectionSecrets(orgId, connectionId);
    } catch (e) {
      this.logger.warn(`connection secret delete failed orgId=${orgId} connectionId=${connectionId} code=${codeOf(e)}`);
    } finally {
      if (cleared) await this.projectsService.afterSidesChanged(orgId, projectId);
    }
  }

  /** Completes a form method (a pasted token or key) at the provider; a plugin failure becomes its problem answer. */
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
      // Provider, method, code and upstream status only: never a value the person typed.
      this.logger.warn(
        `connect refused provider=${provider.manifest.id} method=${method.id} code=${codeOf(e)} upstreamStatus=${upstreamStatusOf(e)}`,
      );
      const key = setupFieldOf(e);
      const declared = method.fields.find((f) => f.key === key);
      if (key !== null && declared) {
        // The message is the field's own, never the value.
        throw new ValidationProblemException([
          {
            pointer: `/fields/${pointerKey(key)}`,
            detail:
              declared.messages?.invalid ??
              declared.messages?.mismatch ??
              `This ${declared.label.toLowerCase()} is not accepted.`,
          },
        ]);
      }
      // The provider refused the whole account (a 403, a CAPTCHA): no field to blame. The person sees the refused banner
      // (409 reauthorization problem). Nothing is saved and no connection is marked: this is not a dead credential.
      if (reasonOf(e) === 'setup_field_invalid') throw new ProviderReauthRequiredError();
      throw pluginFailure(e);
    }
  }

  /**
   * Saves a completed connect: the row (created, refreshed, or kept and re-activated on a reconnect), its credential
   * in the SecretStore, and polling sides that were paused for a revoked token. A connect creates no webhook and no
   * webhook secret of its own (ADR-0106): the person configures one later, by hand or, for a managed provider (ADR-0106),
   * with Configure webhook. A reconnect keeps that configuration, except that a managed provider's webhooks made with an
   * old credential are removed first (below).
   */
  private async save(i: {
    orgId: string;
    userId: string;
    projectId: string;
    provider: InstalledProvider;
    method: Method;
    completed: Completed;
    connectionId?: string | undefined;
    /** The start this completes; kept on the row, so a second completion of it finds the connection. */
    requestId?: string | undefined;
  }): Promise<ConnectionRow> {
    const { orgId, userId, projectId, provider, method, completed } = i;
    const fresh: ConnectionRow['config'] = {
      ...completed.config,
      method: method.id,
      ...(completed.actingAs ? { actingAs: completed.actingAs.login } : {}),
      ...(completed.manageUrl ? { manageUrl: completed.manageUrl } : {}),
      ...(completed.displayValues ? { [DISPLAY_VALUES_KEY]: completed.displayValues } : {}),
      ...(i.requestId ? { [CONNECT_REQUEST_KEY]: i.requestId } : {}),
    };
    // An App the project brings itself: the method asks for its values before the redirect.
    const ownApp = 'setup' in method && method.setup !== undefined;
    let row: ConnectionRow;
    let existed: boolean;
    const write = {
      ownApp,
      orgId,
      userId,
      projectId,
      providerId: provider.manifest.id,
      completed,
      fresh,
      connectionId: i.connectionId,
      requestId: i.requestId,
    };
    try {
      ({ row, existed } = await this.upsert(write).catch((err: unknown) => {
        // The waiting page and the provider's return completed one start at the same moment: the row is there now.
        if (i.requestId && !i.connectionId && isUniqueViolation(err)) return this.upsert(write);
        throw err;
      }));
    } catch (err) {
      // (org_id, owner_project_id, provider, external_id) is unique: a concurrent connect for the same account inserted it first.
      if (isUniqueViolation(err)) {
        // A reconnect that would move onto another row's account: refused back on Connections, not a bare 409 page.
        if (ownApp && i.connectionId) throw new ConnectRefused('account');
        throw new ConflictException('Connection already exists');
      }
      throw err;
    }
    // No webhook secret is made here: the person saves one in the Configure webhook dialog. A reconnect keeps the
    // configuration (secret and flag) it already has; a plugin that still hands one back is stored as it gives it.
    // A new key or token cannot manage the webhooks the old one made: they go first, with the old credential.
    // This holds for a reconnect and for a connect of an account the project already has (the row is reused).
    if (existed && this.host.isManagedWebhook(provider.manifest.id)) {
      const old = await this.secrets.get(connectionSecretName(orgId, row.id));
      if (old && !sameCredential(old, completed.credential))
        await this.dropManagedWebhooks(orgId, userId, projectId, row, old);
    }
    await this.host.saveCredential(orgId, row.id, completed.credential, completed.webhookSecret);
    await this.resumeRevokedPolling(orgId, row.id);
    return row;
  }

  /**
   * Removes the connection's webhooks at the provider with the credential that made them (best effort), clears the
   * flag, and returns the project's board to Polling when this connection serves it.
   */
  private async dropManagedWebhooks(
    orgId: string,
    userId: string,
    projectId: string,
    row: ConnectionRow,
    credential: Record<string, string>,
  ): Promise<void> {
    await this.managed.removeAll(orgId, row.id, credential);
    await withOrg(this.db, orgId, (tx) =>
      tx.update(connections).set({ webhookConfiguredAt: null }).where(eq(connections.id, row.id)),
    );
    const [project] = await withOrg(this.db, orgId, (tx) =>
      tx
        .select({ board: projects.boardConnectionId, mode: projects.triggerMode })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1),
    );
    if (project?.board === row.id && project.mode !== 'polling') {
      await this.projectsService.update({ orgId, userId }, projectId, { triggerMode: 'polling' });
    }
  }

  /** Marks the webhook configured on the first save; later saves keep the first time. */
  private async markWebhookConfigured(orgId: string, projectId: string, connectionId: string): Promise<void> {
    // The first save keeps its time: saving again (the same or a new secret) changes nothing here.
    await withOrg(this.db, orgId, (tx) =>
      tx
        .update(connections)
        .set({ webhookConfiguredAt: new Date() })
        .where(
          and(
            eq(connections.id, connectionId),
            eq(connections.ownerProjectId, projectId),
            isNull(connections.webhookConfiguredAt),
          ),
        ),
    );
  }

  /** Inserts the connection, or refreshes and re-activates it when this org already has it (idempotent). */
  private upsert(i: {
    orgId: string;
    userId: string;
    projectId: string;
    providerId: string;
    completed: Completed;
    fresh: ConnectionRow['config'];
    connectionId?: string | undefined;
    ownApp: boolean;
    requestId?: string | undefined;
  }): Promise<{ row: ConnectionRow; existed: boolean }> {
    const { orgId, userId, projectId, providerId, completed, fresh } = i;
    return withOrg(this.db, orgId, async (tx) => {
      // Only this project's own rows: the same account in another project is another connection.
      const owned = and(eq(connections.ownerProjectId, projectId), eq(connections.provider, providerId));
      const where = i.connectionId
        ? and(eq(connections.id, i.connectionId), owned)
        : and(owned, eq(connections.externalId, completed.externalId));
      // Locked, so that of two completions of one start only the first one sees a row without the start's id.
      const [existing] = await tx.select().from(connections).where(where).limit(1).for('update');
      if (i.connectionId && !existing) throw new NotFoundException('Connection not found');
      if (existing) {
        // A reconnect keeps the row, and projects and webhooks find it by its account: it must be the same account.
        // Another App of the project's own gives that account a new external id, so there the provider's immutable
        // account id decides. A login can be renamed and claimed by someone else, so the name never does, and a
        // missing id on either side refuses.
        const oldAccountId = configString(existing.config, 'accountId');
        const sameAccount =
          existing.externalId === completed.externalId ||
          (i.ownApp && oldAccountId !== null && oldAccountId === configString(fresh, 'accountId'));
        if (!sameAccount) throw new ConnectRefused('account');
        const [updated] = await tx
          .update(connections)
          .set({
            externalId: completed.externalId,
            accountName: completed.accountName,
            capabilities: completed.capabilities,
            config: nextConfig(existing.config, fresh),
            status: 'active',
            linkedByUserId: userId,
          })
          .where(eq(connections.id, existing.id))
          .returning();
        return { row: updated ?? existing, existed: true };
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
          ownerProjectId: projectId,
        })
        .returning();
      if (!inserted) throw new Error('connection insert returned no row');
      return { row: inserted, existed: false };
    });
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
  private async modesContext(
    orgId: string,
    projectId: string,
    connectionId: string,
    provider: InstalledProvider | null,
  ) {
    const row = await this.rowOf(orgId, projectId, connectionId);
    const triggerModes = triggerModesOf({ intake: provider?.manifest.intake ?? [] });
    const { reason } = webhookReadyOf({
      available: webhookAvailableOf(provider ?? undefined),
      configuredAt: row.webhookConfiguredAt,
    });
    return () => ({ triggerModes, webhookReason: reason });
  }

  async repos(orgId: string, projectId: string, connectionId: string): Promise<RepoDto[]> {
    await this.rowOf(orgId, projectId, connectionId);
    const bound = await this.bound(orgId, connectionId);
    try {
      const [repos, modesOf] = await Promise.all([
        bound.code().listRepos(),
        this.modesContext(orgId, projectId, connectionId, bound.provider),
      ]);
      return repos.map((r) => ({
        repoPath: r.repoPath,
        private: r.private,
        defaultBranch: r.defaultBranch,
        ...modesOf(),
      }));
    } catch (e) {
      throw this.unavailable(e);
    }
  }

  async boards(orgId: string, projectId: string, connectionId: string): Promise<BoardDto[]> {
    await this.rowOf(orgId, projectId, connectionId);
    const bound = await this.bound(orgId, connectionId);
    try {
      const [boards, modesOf] = await Promise.all([
        bound.board().listBoards(),
        this.modesContext(orgId, projectId, connectionId, bound.provider),
      ]);
      await this.refreshBoardName(orgId, projectId, connectionId, boards);
      return boards.map((b) => ({
        path: b.path,
        name: b.name,
        openTickets: b.openTickets,
        ...modesOf(),
      }));
    } catch (e) {
      throw this.unavailable(e);
    }
  }

  /**
   * A board renamed at the provider: the listing carries the new name, so the project's stored one follows it. A failed
   * write never fails the listing.
   */
  private async refreshBoardName(
    orgId: string,
    projectId: string,
    connectionId: string,
    boards: readonly { path: string; name: string }[],
  ): Promise<void> {
    const onThisConnection = and(eq(projects.id, projectId), eq(projects.boardConnectionId, connectionId));
    try {
      await withOrg(this.db, orgId, async (tx) => {
        const [project] = await tx
          .select({ path: projects.boardPath, name: projects.boardName })
          .from(projects)
          .where(onThisConnection)
          .limit(1);
        const name = boards.find((b) => b.path === project?.path)?.name;
        if (!project || !name || name === project.name) return;
        await tx
          .update(projects)
          .set({ boardName: name })
          .where(and(onThisConnection, eq(projects.boardPath, project.path)));
      });
    } catch (err) {
      this.logger.warn(
        `board name refresh failed for project ${projectId}: ${err instanceof Error ? err.name : 'unknown error'}`,
      );
    }
  }

  /** A connection whose plugin is not installed (or lacks the capability) is a conflict, not a server error. */
  private unavailable(e: unknown): Error {
    if (e instanceof ConnectionUnavailableError) return new ConflictException('This provider is not available');
    return e instanceof Error ? e : new Error('provider error');
  }
}
