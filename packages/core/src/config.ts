import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { agentPluginId, type AgentManifest } from '@agentdesk/plugin-sdk';
import { BUILTIN_AGENT_PACKAGES, BUILTIN_PROVIDER_PACKAGES } from './providers/builtin';
import {
  ENDING_DEADLINE_SECONDS,
  RECONNECT_WINDOW_SECONDS,
  IDLE_END_SECONDS,
  TERMINAL_LEASE_INTERVAL_SECONDS,
  TERMINAL_LEASE_TTL_SECONDS,
} from './temporal-names';

/** Env values arrive as strings; blank means "unset" (`.env.example` lists optional keys with empty values). */
const blankToUndefined = (v: unknown): unknown => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optional = <T extends z.ZodType>(schema: T) => z.preprocess(blankToUndefined, schema.optional());
/** Wrap a schema that carries its own `.default()` so a blank value falls back to it. */
const blankDefault = <T extends z.ZodType>(schema: T) => z.preprocess(blankToUndefined, schema);

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

/** An IPv4 (`10.1.2.0/24`) or IPv6 (`fd00::/8`) CIDR, by shape; the cluster checks the rest. */
const CIDR = /^(?:(?:\d{1,3}\.){3}\d{1,3}\/(?:[12]?\d|3[0-2])|[0-9a-fA-F:]{2,39}\/(?:\d{1,2}|1[01]\d|12[0-8]))$/;

const jsonValue = <T extends z.ZodType>(schema: T) =>
  z.string().transform((raw, ctx): z.infer<T> => {
    try {
      const parsed = schema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
      ctx.addIssue({ code: 'custom', message: z.prettifyError(parsed.error) });
    } catch {
      ctx.addIssue({ code: 'custom', message: 'must be valid JSON' });
    }
    return z.NEVER;
  });

const httpUrlNoUserinfo = z.string().refine((v) => {
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}, 'must be an http URL without credentials');

/** The broker proxy serves plain HTTP only, and the pod proxy sends the run's proxy key to it in plain TCP. */
const plainHttpUrlNoUserinfo = httpUrlNoUserinfo.refine(
  (v) => v.toLowerCase().startsWith('http:'),
  'must be an http URL',
);

/** `namespace=<ns>,<k>=<v>,...`: a namespace and at least one label. */
const podSelector = z.string().transform((raw, ctx): { namespace: string; labels: Record<string, string> } => {
  const labels: Record<string, string> = {};
  let namespace: string | undefined;
  for (const part of raw.split(',')) {
    const i = part.indexOf('=');
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (i < 1 || v === '') {
      ctx.addIssue({ code: 'custom', message: 'must be namespace=<ns>,<label>=<value>,...' });
      return z.NEVER;
    }
    if (k === 'namespace') namespace = v;
    else labels[k] = v;
  }
  if (namespace === undefined || Object.keys(labels).length === 0) {
    ctx.addIssue({ code: 'custom', message: 'must be namespace=<ns>,<label>=<value>,... with at least one label' });
    return z.NEVER;
  }
  return { namespace, labels };
});

const TolerationSchema = z.object({
  key: z.string().optional(),
  operator: z.enum(['Exists', 'Equal']).optional(),
  value: z.string().optional(),
  effect: z.enum(['NoSchedule', 'PreferNoSchedule', 'NoExecute']).optional(),
  tolerationSeconds: z.number().int().optional(),
});

/**
 * The `PROVIDER_PLUGINS` default: the github connector plus one `<id>-agent` entry per agent manifest. The agent ids
 * come from the packages the build ships, so adding an agent needs no edit here.
 */
export function defaultProviderPlugins(agents: readonly Pick<AgentManifest, 'id'>[]): string[] {
  return ['github-code', 'github-board', ...agents.map((m) => agentPluginId(m))];
}

export const ConfigSchema = z
  .object({
    NODE_ENV: blankDefault(z.enum(['development', 'test', 'production']).default('development')),
    PORT: blankDefault(z.coerce.number().int().min(1).max(65535).default(3000)),
    /** The API's bind address. Unset: every interface in production (the container), this machine only otherwise. */
    HOST: optional(z.string().min(1)),
    PUBLIC_ORIGIN: z.url(),
    DATABASE_APP_URL: z.string().min(1),
    // Migrate entrypoint only (apps/api/src/migrate.ts reads them from the environment); api and worker run without.
    DATABASE_OWNER_URL: optional(z.string().min(1)),
    DATABASE_ADMIN_URL: optional(z.string().min(1)),
    TEMPORAL_ADDRESS: z.string().min(1),
    TEMPORAL_NAMESPACE: z.string().min(1),
    /** TLS to the Temporal frontend with the system CAs (implied by any TEMPORAL_TLS_* file and by TEMPORAL_API_KEY). */
    TEMPORAL_TLS: blankDefault(bool.default(false)),
    /** PEM file of the CA that signed the Temporal frontend's certificate; unset uses the system CAs. */
    TEMPORAL_TLS_CA_FILE: optional(z.string().min(1)),
    /** PEM client certificate and key for mTLS; both or neither. */
    TEMPORAL_TLS_CERT_FILE: optional(z.string().min(1)),
    TEMPORAL_TLS_KEY_FILE: optional(z.string().min(1)),
    /** Name to check the frontend's certificate against, when it differs from the host in TEMPORAL_ADDRESS. */
    TEMPORAL_TLS_SERVER_NAME: optional(z.string().min(1)),
    /** API key sent with every Temporal call (Temporal Cloud, or a frontend with an API-key authorizer). */
    TEMPORAL_API_KEY: optional(z.string().min(1)),
    /**
     * Production refuses an unauthenticated Temporal connection unless this is true: anyone who reaches the frontend
     * can then read and signal every tenant's workflows. Set it only when the network keeps everything else away.
     */
    TEMPORAL_ALLOW_PLAINTEXT: blankDefault(bool.default(false)),
    BETTER_AUTH_SECRET: z.string().min(32),
    KUBE_MODE: blankDefault(z.enum(['fake', 'kubeconfig', 'incluster']).default('fake')),
    KUBECONFIG: optional(z.string()),
    RUNS_NAMESPACE: blankDefault(z.string().default('agentdesk-runs')),
    APP_NAMESPACE: blankDefault(z.string().default('agentdesk')),
    RUNNER_IMAGE: z.string().min(1),
    RUN_POD_CPU_REQUEST: blankDefault(z.string().default('500m')),
    RUN_POD_CPU_LIMIT: blankDefault(z.string().default('2')),
    RUN_POD_MEMORY_REQUEST: blankDefault(z.string().default('1Gi')),
    RUN_POD_MEMORY_LIMIT: blankDefault(z.string().default('2Gi')),
    RUN_POD_EPHEMERAL_STORAGE_LIMIT: blankDefault(z.string().default('4Gi')),
    RUN_POD_WORKSPACE_SIZE_LIMIT: blankDefault(z.string().default('4Gi')),
    RUN_POD_NODE_SELECTOR: optional(jsonValue(z.record(z.string(), z.string()))),
    RUN_POD_TOLERATIONS: optional(jsonValue(z.array(TolerationSchema))),
    /**
     * The RuntimeClass run and setup-test pods use: a sandboxed runtime (gVisor, Kata) so untrusted code does not share
     * the node's kernel with other tenants. Required in production unless RUN_POD_ALLOW_SHARED_KERNEL is set.
     */
    RUN_POD_RUNTIME_CLASS: optional(z.string()),
    /** Production only: run pods with the node's default runtime (shared kernel). Only for single-tenant clusters. */
    RUN_POD_ALLOW_SHARED_KERNEL: blankDefault(bool.default(false)),
    /**
     * Run pods in their own user namespace (`hostUsers: false`), so uid 10001 in the pod is an unprivileged uid on the
     * node. Needs Kubernetes 1.33+ (or 1.30+ with the UserNamespacesSupport gate) and a runtime that supports it.
     */
    RUN_POD_USER_NAMESPACE: blankDefault(bool.default(false)),
    /**
     * The credential broker: `on` sends a run's calls to the hosts its grant declares through the broker, which swaps
     * placeholders for credentials (every other host is reached directly), `off` is a development-only escape and is
     * refused in production.
     */
    RUN_CREDENTIAL_BROKER: blankDefault(z.enum(['on', 'off']).default('on')),
    /** Where run pods reach the broker proxy and its health check (http, no credentials). Needed with the broker on. */
    BROKER_PROXY_URL: optional(plainHttpUrlNoUserinfo),
    BROKER_HEALTH_URL: optional(httpUrlNoUserinfo),
    /**
     * Where the worker collects the comment ids the broker saw (plain http, the broker's health port). Unset means
     * "do not collect"; in KUBE_MODE=fake it defaults to the local health address.
     */
    BROKER_COLLECT_URL: optional(plainHttpUrlNoUserinfo),
    BROKER_NAMESPACE: blankDefault(z.string().min(1).default('agentdesk-broker')),
    /** The broker pods as `namespace=<ns>,<k>=<v>,...`; the source-pod check and the NetworkPolicy use it. */
    BROKER_POD_SELECTOR: optional(podSelector),
    BROKER_PROXY_PORT: blankDefault(z.coerce.number().int().min(1).max(65535).default(3128)),
    BROKER_HEALTH_PORT: blankDefault(z.coerce.number().int().min(1).max(65535).default(3129)),
    BROKER_GRANT_CACHE_SECONDS: blankDefault(z.coerce.number().int().min(0).default(10)),
    /** Production with the broker on refuses a sign-in with an unverified email unless this is true. */
    RUN_ALLOW_UNVERIFIED_SIGNIN: blankDefault(bool.default(false)),
    /** Ports of the local fake provider hosts and the fake gateway host (local dev and e2e). */
    FAKE_HOSTS_PORT: blankDefault(z.coerce.number().int().min(1).max(65535).default(3443)),
    FAKE_GATEWAY_HOST_PORT: blankDefault(z.coerce.number().int().min(1).max(65535).default(3444)),
    /**
     * The NetworkPolicy that fences run and setup-test pods (ADR 0107): `managed` (the worker creates and keeps it in
     * RUNS_NAMESPACE at start), `external` (the operator ships an equivalent one), or `off` (dev only).
     */
    RUN_NETWORK_POLICY: blankDefault(z.enum(['managed', 'external', 'off']).default('managed')),
    /**
     * The reverse proxies in front of the API (an ingress, a load balancer), as CIDRs, comma separated. A request from
     * one of them is attributed to the address it forwards in `X-Forwarded-For`; any other caller is attributed to its
     * own address and its forwarded header is ignored. Sign-in rate limits count per attributed address, so leaving
     * the ingress out puts every client in its one bucket.
     */
    TRUSTED_PROXY_CIDRS: blankDefault(
      z
        .string()
        .default('')
        .transform((v) =>
          v
            .split(',')
            .map((c) => c.trim())
            .filter((c) => c.length > 0),
        )
        .pipe(
          z.array(
            z
              .string()
              .regex(CIDR, 'each entry must be an IPv4 or IPv6 CIDR such as 10.1.2.0/24')
              .refine((c) => isIP(c.slice(0, c.lastIndexOf('/'))) !== 0, 'each entry must hold a valid IP address')
              .refine((c) => Number(c.slice(c.lastIndexOf('/') + 1)) > 0, 'a /0 prefix would trust every client'),
          ),
        ),
    ),
    /**
     * Extra CIDRs a run pod may reach although they are private, comma separated (a private git host or package
     * mirror, a node-local DNS cache). Everything public is reachable; everything private is not, unless listed here.
     * An agent's API address must still be public: the agent address checks refuse a private one.
     */
    RUN_EGRESS_ALLOW_CIDRS: blankDefault(
      z
        .string()
        .default('')
        .transform((v) =>
          v
            .split(',')
            .map((c) => c.trim())
            .filter((c) => c.length > 0),
        )
        .pipe(z.array(z.string().regex(CIDR, 'each entry must be an IPv4 or IPv6 CIDR such as 10.1.2.0/24'))),
    ),
    /** Storage class of per-run volumes; unset uses the cluster default (dev only: required in production, see below). */
    RUN_VOLUME_STORAGE_CLASS: optional(z.string()),
    /**
     * Idle time before a run's pod is stopped (the run pauses). A test seam: lower it to see a pause quickly. Any value
     * but the default overrides every agent's `idleEndSeconds`; the default leaves each agent's setting in force.
     */
    RUN_IDLE_END_SECONDS: blankDefault(z.coerce.number().int().min(1).default(IDLE_END_SECONDS)),
    /** How long an ending session may take before the Job is deleted. A test seam like RUN_IDLE_END_SECONDS. */
    RUN_ENDING_DEADLINE_SECONDS: blankDefault(z.coerce.number().int().min(1).default(ENDING_DEADLINE_SECONDS)),
    /** How long the log follower keeps reconnecting to a lost cluster before it parks the run. */
    RUN_RECONNECT_WINDOW_SECONDS: blankDefault(z.coerce.number().int().min(1).default(RECONNECT_WINDOW_SECONDS)),
    /** How long a terminal's attach lease lives without a renewal. A test seam like RUN_IDLE_END_SECONDS. */
    RUN_LEASE_TTL_SECONDS: blankDefault(z.coerce.number().int().min(1).default(TERMINAL_LEASE_TTL_SECONDS)),
    RUN_SETUP_TIMEOUT_SECONDS: blankDefault(z.coerce.number().int().min(1).max(3300).default(600)),
    /** The most env entries (plain and secret together) one project may hold. */
    PROJECT_ENV_MAX_ENTRIES: blankDefault(z.coerce.number().int().min(1).default(500)),
    FAKE_STATE_DIR: blankDefault(z.string().default('.agentdesk/fake')),
    FAKE_WEBHOOK_SECRET: blankDefault(z.string().default('dev')),
    /**
     * Plugin ids to install, comma separated: `<provider>-code` and `<provider>-board` for connectors and
     * `<agent>-agent` for agents. Checked when the registry boots.
     */
    PROVIDER_PLUGINS: blankDefault(
      z
        .string()
        .default(defaultProviderPlugins(BUILTIN_AGENT_PACKAGES.map((p) => p.manifest)).join(','))
        .transform((v) =>
          v
            .split(',')
            .map((id) => id.trim())
            .filter((id) => id.length > 0),
        ),
    ),
    /** Whether a plugin with no platform setting is enabled (platform level only; the org level is unaffected). Unset or blank is true. */
    PLUGINS_DEFAULT_ENABLED: blankDefault(bool.default(true)),
    /** Where an agent's model list comes from: the provider's live list, or only the built-in names (local stack, e2e). */
    AGENT_MODELS_SOURCE: blankDefault(z.enum(['live', 'builtin']).default('live')),
    /**
     * The OAuth client of Gemini CLI, which the worker renews a pasted sign-in file with. The secret is a secret: never
     * log it. Read by that agent plugin only (`agentPluginConfig`); unset means no renewal.
     */
    AGENTDESK_GEMINI_OAUTH_CLIENT_ID: optional(z.string().min(1)),
    AGENTDESK_GEMINI_OAUTH_CLIENT_SECRET: optional(z.string().min(1)),
    /** Where model list prices come from: `fake` (local stack, e2e, tests; not in production) or `off` (no sync, nothing priced). */
    MODEL_PRICES_SOURCE: blankDefault(z.enum(['litellm', 'fake', 'off']).default('litellm')),
    /** Replaces the selected price source's default URL: https only, no credentials, no fragment. Not a secret. */
    MODEL_PRICES_URL: optional(
      z
        .string()
        .max(2048)
        .refine((v) => {
          try {
            const u = new URL(v);
            return u.protocol === 'https:' && u.username === '' && u.password === '' && !v.includes('#');
          } catch {
            return false;
          }
        }, 'must be an https URL without credentials or a fragment, at most 2048 characters'),
    ),
    /** Platform capacity the allocations draw from. Unset means the pool is 0: every run waits as `pool_unset`. */
    RESOURCE_POOL_CPU_MILLICORES: optional(z.coerce.number().int().min(0)),
    RESOURCE_POOL_MEMORY_MIB: optional(z.coerce.number().int().min(0)),
    AUTH_DEV_LOGIN: blankDefault(bool.default(false)),
    SSE_SAFETY_TICK_MS: blankDefault(z.coerce.number().int().min(10).default(30000)),
    SSE_DRAIN_TIMEOUT_MS: blankDefault(z.coerce.number().int().min(10).default(30000)),
    SSE_HEARTBEAT_MS: blankDefault(z.coerce.number().int().min(10).default(15000)),
    TERMINAL_REAUTH_MS: blankDefault(z.coerce.number().int().min(10).default(60000)),
    /** How often the api sends a run's live terminal ids to its workflow. A test seam; keep it well under RUN_LEASE_TTL_SECONDS. */
    TERMINAL_LEASE_INTERVAL_MS: blankDefault(
      z.coerce
        .number()
        .int()
        .min(10)
        // setInterval treats a delay above 2^31-1 ms as 1 ms.
        .max(2 ** 31 - 1)
        .default(TERMINAL_LEASE_INTERVAL_SECONDS * 1000),
    ),
    TERMINAL_PING_MS: blankDefault(z.coerce.number().int().min(10).default(30000)),
    POLL_MAX_BACKOFF_SECONDS: blankDefault(z.coerce.number().int().min(1).default(3600)),
    OTEL_EXPORTER_OTLP_ENDPOINT: optional(z.string()),
    /** Defaults to `agentdesk[bot]` (see below). */
    BOT_NAME: optional(z.string()),
    BOT_EMAIL: blankDefault(z.string().default('agentdesk-bot@users.noreply.local')),
  })
  .superRefine((cfg, ctx) => {
    // One missed tick must not drop an attached terminal's lease, so the interval is at most half the lease time.
    if (cfg.TERMINAL_LEASE_INTERVAL_MS * 2 > cfg.RUN_LEASE_TTL_SECONDS * 1000) {
      ctx.addIssue({
        code: 'custom',
        path: ['TERMINAL_LEASE_INTERVAL_MS'],
        message:
          'must be at most half of RUN_LEASE_TTL_SECONDS (in ms), so one missed lease signal does not drop a terminal',
      });
    }
    if ((cfg.TEMPORAL_TLS_CERT_FILE === undefined) !== (cfg.TEMPORAL_TLS_KEY_FILE === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['TEMPORAL_TLS_CERT_FILE'],
        message: 'TEMPORAL_TLS_CERT_FILE and TEMPORAL_TLS_KEY_FILE are set together or not at all',
      });
    }
    if (cfg.NODE_ENV === 'production') {
      if (!temporalAuthenticated(cfg) && !cfg.TEMPORAL_ALLOW_PLAINTEXT) {
        ctx.addIssue({
          code: 'custom',
          path: ['TEMPORAL_TLS'],
          message:
            'production needs TLS (with a client certificate) or an API key for Temporal; set TEMPORAL_ALLOW_PLAINTEXT=true only when the network keeps run pods and everything else away from it',
        });
      }
      if (cfg.RUN_POD_RUNTIME_CLASS === undefined && !cfg.RUN_POD_ALLOW_SHARED_KERNEL) {
        ctx.addIssue({
          code: 'custom',
          path: ['RUN_POD_RUNTIME_CLASS'],
          message:
            'production needs a sandboxed runtime class (gVisor, Kata) for run pods; set RUN_POD_ALLOW_SHARED_KERNEL=true only when every tenant on the cluster is trusted',
        });
      }
      if (cfg.RUN_NETWORK_POLICY === 'off') {
        ctx.addIssue({
          code: 'custom',
          path: ['RUN_NETWORK_POLICY'],
          message: 'must be managed or external in production (run pods run untrusted code)',
        });
      }
      if (cfg.AUTH_DEV_LOGIN) {
        ctx.addIssue({ code: 'custom', path: ['AUTH_DEV_LOGIN'], message: 'must not be true in production' });
      }
      if (cfg.PROVIDER_PLUGINS.some((id) => id.startsWith('fake'))) {
        ctx.addIssue({
          code: 'custom',
          path: ['PROVIDER_PLUGINS'],
          message: 'must not name a fake plugin in production',
        });
      }
      if (cfg.MODEL_PRICES_SOURCE === 'fake') {
        ctx.addIssue({ code: 'custom', path: ['MODEL_PRICES_SOURCE'], message: 'must not be fake in production' });
      }
      if (cfg.KUBE_MODE === 'fake') {
        ctx.addIssue({
          code: 'custom',
          path: ['KUBE_MODE'],
          message: 'must be kubeconfig or incluster in production (fake is dev only)',
        });
      }
      if (cfg.RUN_VOLUME_STORAGE_CLASS === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['RUN_VOLUME_STORAGE_CLASS'],
          message:
            'must name a storage class with reclaimPolicy Delete in production (the cluster default can retain deleted run data)',
        });
      }
    }
  })
  .transform((cfg) => ({
    ...cfg,
    HOST: cfg.HOST ?? (cfg.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1'),
    BOT_NAME: cfg.BOT_NAME ?? 'agentdesk[bot]',
    BROKER_COLLECT_URL:
      cfg.BROKER_COLLECT_URL ?? (cfg.KUBE_MODE === 'fake' ? `http://127.0.0.1:${cfg.BROKER_HEALTH_PORT}` : undefined),
  }));

export type Config = z.infer<typeof ConfigSchema>;

/**
 * Throws when the broker is off in production (fail closed, like `RUN_NETWORK_POLICY=off`), and when it is on outside
 * `KUBE_MODE=fake` with a key run pods and the broker need unset.
 */
export function assertBrokerConfig(config: Config): void {
  if (config.RUN_CREDENTIAL_BROKER === 'off') {
    if (config.NODE_ENV === 'production') throw new Error('RUN_CREDENTIAL_BROKER=off is not allowed in production');
    return;
  }
  if (config.KUBE_MODE === 'fake') return;
  const missing = (['BROKER_PROXY_URL', 'BROKER_HEALTH_URL', 'BROKER_POD_SELECTOR'] as const).filter(
    (k) => config[k] === undefined,
  );
  if (missing.length > 0) {
    throw new Error(`RUN_CREDENTIAL_BROKER=on needs ${missing.join(', ')} outside KUBE_MODE=fake`);
  }
}

type BrokerOptIns = Pick<Config, 'NODE_ENV' | 'RUN_CREDENTIAL_BROKER'>;

/** True only in production with the broker on and no RUN_ALLOW_UNVERIFIED_SIGNIN opt-in. */
export function refusesUnverifiedSignIn(config: BrokerOptIns & Pick<Config, 'RUN_ALLOW_UNVERIFIED_SIGNIN'>): boolean {
  return (
    config.NODE_ENV === 'production' && config.RUN_CREDENTIAL_BROKER === 'on' && !config.RUN_ALLOW_UNVERIFIED_SIGNIN
  );
}

/** True when the Temporal connection proves who is calling: a client certificate or an API key (TLS alone does not). */
function temporalAuthenticated(cfg: {
  TEMPORAL_TLS_CERT_FILE?: string | undefined;
  TEMPORAL_TLS_KEY_FILE?: string | undefined;
  TEMPORAL_API_KEY?: string | undefined;
}): boolean {
  return (
    (cfg.TEMPORAL_TLS_CERT_FILE !== undefined && cfg.TEMPORAL_TLS_KEY_FILE !== undefined) ||
    cfg.TEMPORAL_API_KEY !== undefined
  );
}

export type AgentPluginConfig = Pick<
  Config,
  'AGENTDESK_GEMINI_OAUTH_CLIENT_ID' | 'AGENTDESK_GEMINI_OAUTH_CLIENT_SECRET'
>;

/**
 * The settings an agent plugin gets as `PluginDeps.config`: of the keys agent plugins may read, those its package
 * declares (`configKeys`), never the rest of the config.
 */
export function agentPluginConfig(
  config: AgentPluginConfig,
  declared: readonly string[] = [],
): Record<string, unknown> {
  const readable = {
    AGENTDESK_GEMINI_OAUTH_CLIENT_ID: config.AGENTDESK_GEMINI_OAUTH_CLIENT_ID,
    AGENTDESK_GEMINI_OAUTH_CLIENT_SECRET: config.AGENTDESK_GEMINI_OAUTH_CLIENT_SECRET,
  };
  return Object.fromEntries(Object.entries(readable).filter(([key]) => declared.includes(key)));
}

/** The config keys of every builtin provider package, merged. Each package's own schema decides what its keys must be. */
const PluginConfigSchema = z.object(
  Object.fromEntries(BUILTIN_PROVIDER_PACKAGES.flatMap((p) => Object.entries(p.config.shape))),
);

/**
 * The provider plugin settings in `env` (what the builtin packages' config schemas pick out), passed to every plugin.
 * A relative FAKE_STATE_DIR is resolved exactly as parseConfig does, so the fake plugin's store is the one the dev
 * controller and the fake cluster use, whichever package directory the api or the worker runs from.
 */
export function parsePluginConfig(
  env: Record<string, string | undefined>,
  opts: { cwd?: string } = {},
): Record<string, unknown> {
  const parsed = PluginConfigSchema.parse(env);
  const dir = parsed['FAKE_STATE_DIR'];
  return typeof dir === 'string' ? { ...parsed, FAKE_STATE_DIR: resolveStateDir(dir, opts.cwd) } : parsed;
}

/** A relative state dir against the monorepo root (else `cwd`); an absolute one as given. */
function resolveStateDir(dir: string, cwd: string = process.cwd()): string {
  return isAbsolute(dir) ? dir : resolve(findWorkspaceRoot(cwd) ?? cwd, dir);
}

/** The platform pool, or null when either total is unset (the pool is then 0 and every run waits as `pool_unset`). */
export function poolFromConfig(
  cfg: Pick<Config, 'RESOURCE_POOL_CPU_MILLICORES' | 'RESOURCE_POOL_MEMORY_MIB'>,
): { cpuMillicores: number; memoryMiB: number } | null {
  const cpu = cfg.RESOURCE_POOL_CPU_MILLICORES;
  const memory = cfg.RESOURCE_POOL_MEMORY_MIB;
  return cpu === undefined || memory === undefined ? null : { cpuMillicores: cpu, memoryMiB: memory };
}

/** Nearest ancestor of `start` (inclusive) that holds `pnpm-workspace.yaml`, or null. */
export function findWorkspaceRoot(start: string): string | null {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Parses raw env into Config. Throws one Error naming every invalid key (values are never echoed).
 * A relative FAKE_STATE_DIR is resolved against the monorepo root (else `cwd`), so the api and the worker, which run
 * from different package directories, share one fake state dir (ruling R21).
 */
export function parseConfig(env: Record<string, string | undefined>, opts: { cwd?: string } = {}): Config {
  const result = ConfigSchema.safeParse(env);
  const plugins = PluginConfigSchema.safeParse(env);
  if (result.success && plugins.success) {
    return { ...result.data, FAKE_STATE_DIR: resolveStateDir(result.data.FAKE_STATE_DIR, opts.cwd) };
  }
  const issues = [...(result.success ? [] : result.error.issues), ...(plugins.success ? [] : plugins.error.issues)];
  const lines = issues.map((i) => `  ${i.path.join('.') || '(config)'}: ${i.message}`);
  throw new Error(`Invalid configuration:\n${lines.join('\n')}`);
}
