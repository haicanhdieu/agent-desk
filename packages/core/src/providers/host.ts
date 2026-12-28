import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { connections, withOrg, type Db } from '@agentdesk/db';
import { isPluginError, PodAccessSchema, type PodAccess, type PodAccessRun } from '@agentdesk/plugin-sdk';
import type {
  BoardPart,
  CodePart,
  ConnectionContext,
  Credential,
  DirectoryPart,
  ProviderRuntime,
} from '@agentdesk/plugin-sdk';
import type { WebhookSetupDto } from '@agentdesk/contracts';
import type { Clock } from '../clock';
import type { PluginAvailability } from '../plugins/availability';
import type { SecretStore } from '../secrets/secret-store';
import { connectSetupSecretName, connectionSecretName, connectionWebhookSecretName, isExpiring } from './credential';
import {
  ConnectionUnavailableError,
  PodAccessInvalidError,
  ProviderReauthRequiredError,
  translatePluginError,
} from './errors';
import type { InstalledProvider, ProviderRegistry } from './registry';

/** The key of `connections.config` that holds the non-secret values a plugin asks to show (App ID, slug, ...). */
export const DISPLAY_VALUES_CONFIG_KEY = 'displayValues';

const DisplayValues = z.array(z.object({ label: z.string(), value: z.string() }));

/** The display values stored in a connection's config; `[]` when the key is missing or not a list of label and value pairs. */
export function displayValuesOf(config: Record<string, unknown>): { label: string; value: string }[] {
  const parsed = DisplayValues.safeParse(config[DISPLAY_VALUES_CONFIG_KEY]);
  return parsed.success ? parsed.data : [];
}

export interface HostConnectionRow {
  id: string;
  orgId: string;
  provider: string;
  externalId: string;
  config: Record<string, unknown>;
  status: string;
  capabilities: { code: boolean; board: boolean };
  /** The project that owns the connection; null for one no project owns. Optional so callers that build a row by hand keep compiling. */
  ownerProjectId?: string | null;
}

/** A method with its connection context bound; distributes over `undefined`, so an optional method stays optional. */
type BoundMethod<F> = F extends (ctx: ConnectionContext, ...a: infer A) => infer R ? (...a: A) => R : F;
type Bound<T> = {
  [K in keyof T]: BoundMethod<T[K]>;
};
export type BoundCode = Bound<CodePart>;
export type BoundBoard = Bound<BoardPart>;
export type BoundDirectory = Bound<DirectoryPart>;

export interface BoundConnection {
  row: HostConnectionRow;
  /** Null when no installed plugin serves the row's provider. */
  provider: InstalledProvider | null;
  code(): BoundCode;
  board(): BoundBoard;
  /**
   * What the code plugin lets a run pod reach, parsed with PodAccessSchema; null when the part declares none. Values are
   * secrets: callers hand them to the credential broker only. Throws PodAccessInvalidError for a malformed answer.
   */
  codePodAccess(i: { run: PodAccessRun; workspaceToken: string }): Promise<PodAccess | null>;
  /** Like codePodAccess for the board part (no workspace token). */
  boardPodAccess(i: { run: PodAccessRun }): Promise<PodAccess | null>;
  /** Null when the plugin offers no user directory (or is not installed). */
  directory(): BoundDirectory | null;
  check(): Promise<'ok' | 'reauth' | 'unavailable'>;
}

const ConnectRequestSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  methodId: z.string().min(1),
  /** The connection being reconnected; absent for a new one. */
  connectionId: z.string().min(1).optional(),
  /** The provider account the person chose, kept while they prove at the provider that they may use it. */
  account: z.string().min(1).optional(),
  startedAt: z.string(),
});
/** One started redirect connect that waits for the provider. Kept with the setup values, in the SecretStore only. */
export type ConnectRequest = z.infer<typeof ConnectRequestSchema>;

export interface PluginHost {
  registry: ProviderRegistry;
  /**
   * `credential: false` skips the SecretStore read and any token refresh (a read request that only needs the public
   * parts of a plugin, such as links, must not do network or write work); the plugin then sees an empty credential.
   */
  bind(row: HostConnectionRow, opts?: { credential?: boolean }): Promise<BoundConnection>;
  /** A withOrg read; null when the connection is not in that org. */
  load(orgId: string, connectionId: string): Promise<BoundConnection | null>;
  saveCredential(orgId: string, connectionId: string, credential: Credential, webhookSecret?: string): Promise<void>;
  /** A SecretStore read only, no db. */
  webhookSecret(orgId: string, connectionId: string): Promise<string | null>;
  /** Stores the webhook secret a person saved in the Configure webhook dialog, replacing any older one. SecretStore only. */
  setWebhookSecret(orgId: string, connectionId: string, secret: string): Promise<void>;
  /**
   * What a person needs to configure the webhook by hand: the "Webhook URL" value (`origin` plus the intake path)
   * first, then the plugin's own values. Null when the plugin declares none or is not installed.
   */
  webhookSetupOf(provider: string, origin: string, orgId: string, connectionId: string): WebhookSetupDto | null;
  /** Keeps the setup values (App id, key, client secret, ...) a project typed before the redirect, in the SecretStore only. */
  putConnectSetup(
    orgId: string,
    projectId: string,
    provider: string,
    setup: Record<string, string>,
    /** Which start the values belong to, so that only that start is completed with them. */
    request?: ConnectRequest,
  ): Promise<void>;
  readConnectSetup(orgId: string, projectId: string, provider: string): Promise<Record<string, string> | null>;
  /** The start that waits in the slot with its setup values; null when none waits or it was stored without one. */
  readConnectRequest(
    orgId: string,
    projectId: string,
    provider: string,
  ): Promise<{ request: ConnectRequest; setup: Record<string, string> } | null>;
  deleteConnectSetup(orgId: string, projectId: string, provider: string): Promise<void>;
  /** Removes the credential Secret and the webhook Secret of one connection. */
  deleteConnectionSecrets(orgId: string, connectionId: string): Promise<void>;
  /** The plugin's webhook admin part (list, create, remove); undefined when the provider is not installed or has none. */
  webhookAdmin(providerId: string): ProviderRuntime['webhookAdmin'] | undefined;
  /** True when the plugin's manifest declares `webhookSetup.managed`: the desk creates and removes the webhook itself. */
  isManagedWebhook(providerId: string): boolean;
  /**
   * Set when an installed plugin part still defines `podEnv` but no `podAccess`: the pod gets nothing from it (ADR 0107)
   * and the plugin still loads. The worker logs one warning per run. Null otherwise.
   */
  podEnvSkipped(row: HostConnectionRow): { pluginId: string } | null;
}

/** Methods of the code and board parts that take no connection context first: bound as they are. */
const NO_CONTEXT = new Set([
  'gitCredentialUsername',
  'cliTokenEnvName',
  'cliName',
  'checkoutRef',
  'commitIdentity',
  'changeRequestRefOf',
]);

/** Parses a plugin's `podAccess` answer with PodAccessSchema; null for none. Throws PodAccessInvalidError when malformed. */
export function parsePodAccess(raw: unknown): PodAccess | null {
  if (raw === null || raw === undefined) return null;
  const parsed = PodAccessSchema.safeParse(raw);
  if (!parsed.success) throw new PodAccessInvalidError();
  return parsed.data;
}

/** The setup slot's own entry, beside the plugin's fields. A Kubernetes Secret key may hold only letters, digits, `-`, `_`, `.`. */
const CONNECT_REQUEST_KEY = '_request';

function parseConnectRequest(raw: string | undefined): ConnectRequest | null {
  if (raw === undefined) return null;
  try {
    const parsed = ConnectRequestSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function createPluginHost(d: {
  db: Db;
  secrets: SecretStore;
  registry: ProviderRegistry;
  clock: Clock;
  log: { warn(f: object, m: string): void };
  /** When set, a plugin the platform or the row's org disabled binds like a removed plugin. */
  availability?: PluginAvailability;
}): PluginHost {
  /** The installed provider as this org may use it: a capability whose plugin id is disabled is switched off, and none left means no provider. */
  async function availableTo(orgId: string, installed: InstalledProvider | null): Promise<InstalledProvider | null> {
    if (!installed || !d.availability) return installed;
    const { id } = installed.manifest;
    const code = installed.capabilities.code && (await d.availability.isEnabled(orgId, `${id}-code`));
    const board = installed.capabilities.board && (await d.availability.isEnabled(orgId, `${id}-board`));
    if (!code && !board) return null;
    return { ...installed, capabilities: { ...installed.capabilities, code, board } };
  }

  async function markRevoked(row: HostConnectionRow): Promise<void> {
    await withOrg(d.db, row.orgId, (tx) =>
      tx
        .update(connections)
        .set({ status: 'revoked' })
        .where(and(eq(connections.id, row.id), eq(connections.orgId, row.orgId))),
    );
  }

  /** Turns a plugin failure into the error callers know; a reauth also marks the connection revoked. */
  async function fail(row: HostConnectionRow, e: unknown, args: readonly unknown[]): Promise<never> {
    const mapped = translatePluginError(e, args);
    if (!mapped) throw e;
    if (mapped instanceof ProviderReauthRequiredError) await markRevoked(row);
    throw mapped;
  }

  async function readCredential(row: HostConnectionRow, provider: InstalledProvider): Promise<Credential> {
    const name = connectionSecretName(row.orgId, row.id);
    const current = (await d.secrets.get(name)) ?? {};
    const connect = provider.runtime().connect;
    const expiresAt = connect.credentialExpiresAt?.(current) ?? null;
    if (!connect.refreshCredential || !isExpiring(expiresAt, d.clock.now())) return current;
    const refresh = connect.refreshCredential.bind(connect);
    const expiresWithin = connect.credentialExpiresAt?.bind(connect);

    // One refresh at a time per connection: the winner writes the new credential, the others read it after the lock.
    const credential = await withOrg(d.db, row.orgId, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('connection-refresh:' || ${row.id}::text))`);
      const fresh = (await d.secrets.get(name)) ?? {};
      if (!isExpiring(expiresWithin?.(fresh) ?? null, d.clock.now())) return fresh;
      try {
        const next = await refresh({
          connectionId: row.id,
          externalId: row.externalId,
          config: row.config,
          credential: fresh,
        });
        await d.secrets.put(name, next.credential);
        return next.credential;
      } catch (e) {
        // Reauth is recorded in this transaction, so the row reads needs_reconnect even though the bind fails.
        if (isPluginError(e) && e.code === 'reauth') {
          await tx
            .update(connections)
            .set({ status: 'revoked' })
            .where(and(eq(connections.id, row.id), eq(connections.orgId, row.orgId)));
          return null;
        }
        throw e;
      }
    }).catch((e: unknown) => fail(row, e, []));
    if (credential === null) throw new ProviderReauthRequiredError();
    return credential;
  }

  /** Calls a part's podAccess, maps a plugin failure like other parts and parses the answer; null when none is declared. */
  async function collectPodAccess(
    row: HostConnectionRow,
    call: () => Promise<PodAccess | null> | undefined,
  ): Promise<PodAccess | null> {
    let raw: unknown;
    try {
      raw = await call();
    } catch (e) {
      return fail(row, e, []);
    }
    return parsePodAccess(raw);
  }

  function bindPart<T extends object>(row: HostConnectionRow, part: T, ctx: ConnectionContext): Bound<T> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(part)) {
      if (typeof value !== 'function') {
        out[key] = value;
      } else if (NO_CONTEXT.has(key)) {
        out[key] = (...args: unknown[]) => value.apply(part, args);
      } else {
        out[key] = async (...args: unknown[]) => {
          try {
            return await value.call(part, ctx, ...args);
          } catch (e) {
            return fail(row, e, args);
          }
        };
      }
    }
    // The keys of `out` are exactly the keys of `part`, with each context-taking method bound; TS cannot see through the loop.
    return out as Bound<T>;
  }

  async function bind(row: HostConnectionRow, opts?: { credential?: boolean }): Promise<BoundConnection> {
    const provider = await availableTo(row.orgId, d.registry.get(row.provider));
    const credential = provider && opts?.credential !== false ? await readCredential(row, provider) : {};
    const ctx: ConnectionContext = { connectionId: row.id, externalId: row.externalId, config: row.config, credential };
    return {
      row,
      provider,
      code() {
        const part = provider?.capabilities.code ? provider.runtime().code : undefined;
        if (!part) throw new ConnectionUnavailableError('no installed plugin serves code for this connection');
        return bindPart(row, part, ctx);
      },
      board() {
        const part = provider?.capabilities.board ? provider.runtime().board : undefined;
        if (!part) throw new ConnectionUnavailableError('no installed plugin serves the board for this connection');
        return bindPart(row, part, ctx);
      },
      async codePodAccess(i) {
        const part = provider?.capabilities.code ? provider.runtime().code : undefined;
        return collectPodAccess(row, () => part?.podAccess?.(ctx, i));
      },
      async boardPodAccess(i) {
        const part = provider?.capabilities.board ? provider.runtime().board : undefined;
        return collectPodAccess(row, () => part?.podAccess?.(ctx, i));
      },
      directory() {
        const part = provider?.capabilities.directory ? provider.runtime().directory : undefined;
        return part ? bindPart(row, part, ctx) : null;
      },
      async check() {
        if (!provider) return 'unavailable';
        try {
          return await provider.runtime().connect.checkConnection(ctx);
        } catch (e) {
          if (isPluginError(e)) return e.code === 'reauth' ? 'reauth' : 'unavailable';
          throw e;
        }
      },
    };
  }

  return {
    registry: d.registry,
    bind,
    async load(orgId, connectionId) {
      const [found] = await withOrg(d.db, orgId, (tx) =>
        tx
          .select()
          .from(connections)
          .where(and(eq(connections.id, connectionId), eq(connections.orgId, orgId))),
      );
      if (!found) return null;
      return bind({
        id: found.id,
        orgId: found.orgId,
        provider: found.provider,
        externalId: found.externalId,
        config: found.config,
        status: found.status,
        capabilities: found.capabilities,
        ownerProjectId: found.ownerProjectId,
      });
    },
    async saveCredential(orgId, connectionId, credential, webhookSecret) {
      await d.secrets.put(connectionSecretName(orgId, connectionId), credential);
      if (webhookSecret !== undefined) {
        await d.secrets.put(connectionWebhookSecretName(orgId, connectionId), { secret: webhookSecret });
      }
    },
    async webhookSecret(orgId, connectionId) {
      const data = await d.secrets.get(connectionWebhookSecretName(orgId, connectionId));
      return data?.secret ?? null;
    },
    async setWebhookSecret(orgId, connectionId, secret) {
      await d.secrets.put(connectionWebhookSecretName(orgId, connectionId), { secret });
    },
    webhookSetupOf(provider, origin, orgId, connectionId) {
      const setup = d.registry.get(provider)?.manifest.webhookSetup;
      if (!setup) return null;
      const url = `${origin}/webhooks/${encodeURIComponent(provider)}/${orgId}/${connectionId}`;
      return {
        values: [{ label: 'Webhook URL', value: url }, ...setup.values.map((v) => ({ ...v }))],
        steps: [...(setup.steps ?? [])],
        usesSecret: setup.usesSecret,
        ...(setup.issuedSecret ? { issuedSecret: { ...setup.issuedSecret } } : {}),
      };
    },
    async putConnectSetup(orgId, projectId, provider, setup, request) {
      await d.secrets.put(connectSetupSecretName(orgId, projectId, provider), {
        ...setup,
        ...(request ? { [CONNECT_REQUEST_KEY]: JSON.stringify(request) } : {}),
      });
    },
    async readConnectSetup(orgId, projectId, provider) {
      const stored = await d.secrets.get(connectSetupSecretName(orgId, projectId, provider));
      if (!stored) return null;
      const { [CONNECT_REQUEST_KEY]: _request, ...setup } = stored;
      return setup;
    },
    async readConnectRequest(orgId, projectId, provider) {
      const stored = await d.secrets.get(connectSetupSecretName(orgId, projectId, provider));
      if (!stored) return null;
      const { [CONNECT_REQUEST_KEY]: raw, ...setup } = stored;
      const request = parseConnectRequest(raw);
      return request ? { request, setup } : null;
    },
    async deleteConnectSetup(orgId, projectId, provider) {
      await d.secrets.delete(connectSetupSecretName(orgId, projectId, provider));
    },
    async deleteConnectionSecrets(orgId, connectionId) {
      await d.secrets.delete(connectionSecretName(orgId, connectionId));
      await d.secrets.delete(connectionWebhookSecretName(orgId, connectionId));
    },
    webhookAdmin(providerId) {
      return d.registry.get(providerId)?.runtime().webhookAdmin;
    },
    podEnvSkipped(row) {
      const provider = d.registry.get(row.provider);
      if (!provider) return null;
      const rt = provider.runtime();
      const parts = [
        provider.capabilities.code ? rt.code : undefined,
        provider.capabilities.board ? rt.board : undefined,
      ];
      const skipped = parts.some(
        (p) => p && 'podEnv' in p && typeof p.podEnv === 'function' && typeof p.podAccess !== 'function',
      );
      return skipped ? { pluginId: provider.manifest.id } : null;
    },
    isManagedWebhook(providerId) {
      return d.registry.get(providerId)?.manifest.webhookSetup?.managed !== undefined;
    },
  };
}
