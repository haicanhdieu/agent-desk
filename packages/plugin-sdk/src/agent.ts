import { z } from 'zod';
import { ProviderIdSchema } from './ids';
import type { PluginDeps } from './plugins';
import type { PodAccess } from './pod-access';
import { CONTRACT_VERSION } from './version';

/** The credential kinds an agent plugin can accept. SDK-owned so a plugin never imports the contracts package. */
export const AgentCredentialTypeSchema = z.enum(['api_key', 'oauth_token', 'auth_json']);
export type AgentCredentialType = z.infer<typeof AgentCredentialTypeSchema>;

/** Outcome of a connection check. */
export const AgentConnectionStatusSchema = z.enum(['ok', 'rejected', 'unreachable', 'invalid', 'unsupported']);
export type AgentConnectionStatus = z.infer<typeof AgentConnectionStatusSchema>;

export const AgentModelOptionSchema = z.object({ id: z.string().min(1), label: z.string().min(1) });
export type AgentModelOption = z.infer<typeof AgentModelOptionSchema>;

// Same rules as manifest.ts / login.ts keep privately.
const LogoPathSchema = z
  .string()
  .min(1)
  .regex(/^[^<>]*$/);

function isRegExpSource(source: string): boolean {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

const major = (v: string): string => v.split('.')[0] ?? '';

export const AgentCapabilitiesSchema = z.object({
  label: z.string().min(1),
  credentialTypes: z
    .array(
      z.object({
        type: AgentCredentialTypeSchema,
        label: z.string().min(1),
        valueLabel: z.string().min(1),
        help: z.string().min(1),
      }),
    )
    .min(1),
  baseUrl: z.object({ help: z.string().min(1), requiredFor: z.array(AgentCredentialTypeSchema) }).nullable(),
  modelHelp: z.string().min(1),
  supportsMaxTurns: z.boolean(),
  credentialOptional: z.boolean(),
  modelOptional: z.boolean(),
  /** The standard model names the plugin offers without a network call. */
  builtinModels: z.array(AgentModelOptionSchema),
  /** The reasoning-effort levels the agent's CLI accepts; empty when it has none. */
  effortLevels: z.array(z.string().min(1)),
});
export type AgentCapabilities = z.infer<typeof AgentCapabilitiesSchema>;

export const AgentManifestSchema = z.object({
  id: ProviderIdSchema,
  contractVersion: z
    .string()
    .min(1)
    .refine((v) => major(v) === major(CONTRACT_VERSION), `contractVersion major must be ${major(CONTRACT_VERSION)}`),
  displayName: z.string().min(1),
  logo: LogoPathSchema,
  capabilities: AgentCapabilitiesSchema,
  /** The price catalog provider the agent's models are priced under. Never holds rates. */
  pricing: z.object({ provider: z.string().min(1) }).optional(),
  /** RegExp sources for token shapes of the agent's credentials. Declared only: the host redacts provider manifest shapes today (`setSecretShapes`), not these yet. */
  secretShapes: z.array(z.string().refine(isRegExpSource, 'not a valid regular expression')),
  /** The repo folder the agent reads skills from (`<folder>/<name>/SKILL.md`). */
  skillFolder: z.string().min(1),
  /** Env name prefixes the agent's CLI owns; a run's custom env may not use them. */
  reservedEnvPrefixes: z.array(z.string().min(1)),
  /** Hints for the run page terminal. */
  terminal: z.object({ themeRemap: z.string().min(1).optional() }).optional(),
  /** Where the agent keeps its CLI plugins: the settings file and the plugin stores it starts with. */
  agentPlugins: z.object({ settingsPath: z.string().min(1), defaultStores: z.array(z.string().min(1)) }).optional(),
});
export type AgentManifest = z.infer<typeof AgentManifestSchema>;

/**
 * How the run pod's credential proxy carries one credential type (ADR 0107). The proxy runs in its own container and
 * is the only process that holds the credential: the agent gets `placeholder` in the credential's env var and the
 * proxy's loopback address as its API address, and the proxy sends each request on with the real credential.
 */
export interface AgentCredentialProxy {
  /** The API address when the agent has no custom one (https; its path is kept as a prefix); null: always custom. */
  upstream: string | null;
  /** The header the credential travels in: `x-api-key`, or `authorization: Bearer`. */
  auth: 'x-api-key' | 'bearer';
  /** What the agent's env var holds instead of the credential (shaped like a real one, never valid anywhere). */
  placeholder: string;
  /** An env var the agent reads its API address from when `launchEnv` sets none from `baseUrl` (Codex: OPENAI_BASE_URL). */
  baseUrlEnv?: string;
}

export interface AgentRuntime {
  /** The runner env var for a credential type, or null for a type the agent delivers as a file. */
  credentialEnv(type: AgentCredentialType): string | null;
  /**
   * The credential proxy for a type, or null when the agent itself must hold the credential (a credentials file the
   * CLI refreshes). Omitted: no proxy for any type.
   */
  credentialProxy?(type: AgentCredentialType): AgentCredentialProxy | null;
  /** What the credential broker may send on for the agent's own API; null when the agent needs none. */
  podAccess?(i: { credential: { type: AgentCredentialType; value: string }; baseUrl: string | null }): PodAccess | null;
  launchEnv(input: {
    model: string;
    baseUrl: string | null;
    credentialType: AgentCredentialType | null;
    /** Reasoning effort; added only when non-null. */
    effort?: string | null;
  }): { name: string; value: string }[];
  listModels(input: {
    credential: { type: AgentCredentialType; value: string };
    baseUrl: string | null;
  }): Promise<AgentModelOption[]>;
  /** Never throws and never carries the credential; every failure is one of the status words. */
  checkConnection(input: {
    credential: { type: AgentCredentialType; value: string } | null;
    baseUrl: string | null;
  }): Promise<AgentConnectionStatus>;
}

export interface AgentPackage {
  manifest: AgentManifest;
  create(deps: PluginDeps): AgentRuntime;
}

/** Parses the manifest and returns the package; throws on a bad manifest or another contract major. */
export function defineAgentPackage(pkg: AgentPackage): AgentPackage {
  AgentManifestSchema.parse(pkg.manifest);
  return pkg;
}

/** The capability plugin id of an agent: `<id>-agent`. */
export function agentPluginId(manifest: Pick<AgentManifest, 'id'>): string {
  return `${manifest.id}-agent`;
}
