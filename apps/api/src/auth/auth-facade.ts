import { sql } from 'drizzle-orm';
import {
  LoginRegistry,
  BUILTIN_LOGIN_PACKAGES,
  createGuardedPluginFetch,
  resolveLoginMethods,
  type LoginSkipReason,
  type ResolvedLoginMethod,
  type SecretStore,
} from '@agentdesk/core';
import { platformLoginMethods, type Db } from '@agentdesk/db';
import type { Config } from '../config/config.schema';
import { isUnreachable } from '../common/pg-errors';
import { createAuth, type Auth } from './auth';

type PluginFetch = typeof fetch;

/** How long a replica trusts what it last saw before it asks the database whether a method changed. */
export const LOGIN_CHECK_INTERVAL_MS = 5000;

export interface AuthFacadeDeps {
  config: Config;
  db: Db;
  secrets: SecretStore;
  registry: LoginRegistry;
  /** The fetch the login plugins use to read a profile. See `loginPluginFetch`. */
  fetch: PluginFetch;
  clock: () => number;
  /** Told once per rebuild for each enabled method that is left out. Slug and reason only, never config or secrets. */
  log?: (skipped: { slug: string; reason: LoginSkipReason }) => void;
  /** Told when a rebuild or the change check fails; the facade keeps serving the last good state and tries again. */
  onRefreshError?: (error: unknown) => void;
}

interface State {
  auth: Auth;
  methods: readonly ResolvedLoginMethod[];
  rowCount: number;
  /** `count|max(updated_at)` as the database last reported it. */
  signature: string;
}

/** The secret a login method keeps its client secret in. */
export const loginMethodSecretName = (id: string): string => `platform-login-${id}`;

/**
 * The fetch login plugins get. Only dev login (which production refuses) may reach a loopback issuer, so only then is
 * the unguarded one passed; everywhere else a plugin can reach public addresses only.
 */
export function loginPluginFetch(config: Pick<Config, 'AUTH_DEV_LOGIN' | 'NODE_ENV'>): PluginFetch {
  if (config.AUTH_DEV_LOGIN && config.NODE_ENV !== 'production') {
    return (input, init) => globalThis.fetch(input, init);
  }
  return createGuardedPluginFetch();
}

/** The login plugins this build knows; with dev login on, the OIDC plugin also accepts an http issuer (the fake one). */
export function loginRegistryFor(config: Pick<Config, 'AUTH_DEV_LOGIN' | 'NODE_ENV'>): LoginRegistry {
  const production = config.NODE_ENV === 'production';
  return new LoginRegistry(BUILTIN_LOGIN_PACKAGES, {
    allowInsecureHttp: config.AUTH_DEV_LOGIN && !production,
    production,
  });
}

async function readSignature(db: Db): Promise<{ rowCount: number; signature: string }> {
  const [row] = await db.orm
    .select({
      n: sql<number>`count(*)::int`,
      latest: sql<string | null>`max(${platformLoginMethods.updatedAt})::text`,
    })
    .from(platformLoginMethods);
  const rowCount = row?.n ?? 0;
  return { rowCount, signature: `${rowCount}|${row?.latest ?? ''}` };
}

async function load(deps: AuthFacadeDeps): Promise<State> {
  // The signature is read before the rows: a change in between only makes the next check rebuild once more.
  const { rowCount, signature } = await readSignature(deps.db);
  const rows = await deps.db.orm.select().from(platformLoginMethods);
  const methods = await resolveLoginMethods({
    registry: deps.registry,
    rows: rows.map((r) => ({
      id: r.id,
      pluginId: r.pluginId,
      slug: r.slug,
      name: r.name,
      // The column is jsonb; a plugin's own config schema validates it, so a malformed one is left out as invalid.
      config: typeof r.config === 'object' && r.config !== null ? (r.config as Record<string, unknown>) : {},
      enabled: r.enabled,
    })),
    readSecrets: async (id) => (await deps.secrets.get(loginMethodSecretName(id))) ?? undefined,
    fetch: deps.fetch,
    log: (skipped) => deps.log?.(skipped),
  });
  return { auth: createAuth(deps.config, deps.db, methods), methods, rowCount, signature };
}

/**
 * The auth instance the api serves, rebuilt from the enabled login methods. It stands in for the better-auth instance
 * under the `AUTH` token (`api` and `handler` are the ones that matter). `invalidate()` makes this replica rebuild on
 * the next `refreshIfChanged()`; other replicas notice a change within `LOGIN_CHECK_INTERVAL_MS` by a cheap
 * `count(*), max(updated_at)` check. A rebuilt instance keeps the old one's cookies and OAuth state valid: both live in
 * the database and are signed with the same secret.
 */
export class AuthFacade {
  private dirty = false;
  /** True until the rows have been read once (the database was down at boot). */
  private unloaded = false;
  private checkedAt: number;
  /** After a failed rebuild, no new attempt before this time, even while dirty. */
  private retryAt = 0;
  private refreshing: Promise<void> | undefined;

  private constructor(
    private readonly deps: AuthFacadeDeps,
    private state: State,
  ) {
    this.checkedAt = deps.clock();
  }

  static async create(deps: AuthFacadeDeps): Promise<AuthFacade> {
    try {
      return new AuthFacade(deps, await load(deps));
    } catch (error) {
      if (!isUnreachable(error)) throw error;
      // The database is down at boot: liveness must not need it (the boot steps wait for it and the boot gate keeps
      // requests out). Start with no methods, marked stale, so the first refresh reads the real rows or throws.
      const facade = new AuthFacade(deps, {
        auth: createAuth(deps.config, deps.db, []),
        methods: [],
        rowCount: 0,
        signature: '',
      });
      facade.dirty = true;
      facade.unloaded = true;
      return facade;
    }
  }

  get api(): Auth['api'] {
    return this.state.auth.api;
  }

  readonly handler = (request: Request): Promise<Response> => this.state.auth.handler(request);

  current(): Auth {
    return this.state.auth;
  }

  /** The enabled methods that can sign someone in right now. */
  methods(): readonly ResolvedLoginMethod[] {
    return this.state.methods;
  }

  /** True while no method row exists at all (a disabled or unusable row counts as a row). Never true before the first read. */
  setupRequired(): boolean {
    if (this.unloaded) return false;
    return this.state.rowCount === 0;
  }

  invalidate(): void {
    this.dirty = true;
  }

  async refreshIfChanged(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.refresh()
      .catch((error: unknown) => {
        // The last good state stays in place (a transient SecretStore or database error must not take sign-in down).
        this.deps.onRefreshError?.(error);
      })
      .finally(() => {
        this.refreshing = undefined;
      });
    return this.refreshing;
  }

  private async refresh(): Promise<void> {
    const now = this.deps.clock();
    if (now < this.retryAt) return;
    if (!this.dirty) {
      if (now - this.checkedAt < LOGIN_CHECK_INTERVAL_MS) return;
      this.checkedAt = now;
      const { signature } = await readSignature(this.deps.db);
      if (signature === this.state.signature) return;
    }
    // Cleared before loading, so an invalidate that arrives during the load triggers another rebuild.
    this.dirty = false;
    try {
      this.state = await load(this.deps);
    } catch (error) {
      this.dirty = true;
      this.retryAt = this.deps.clock() + LOGIN_CHECK_INTERVAL_MS;
      throw error;
    }
    this.retryAt = 0;
    this.unloaded = false;
    this.checkedAt = this.deps.clock();
  }
}
