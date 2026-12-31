import { z } from 'zod';
import { ProviderIdSchema } from './ids';
import { GuideSchema } from './manifest';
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
        /** The value is a whole sign-in file that expires: the plugin reads its expiry and refreshes it. */
        signInFile: z.boolean().optional(),
        /** The broker smoke check passes for this type; runs refuse a sign-in file without it. */
        brokerVerified: z.boolean().optional(),
        /** A pasted file may also be a non-empty JSON list of objects, not only one object. */
        acceptsList: z.boolean().optional(),
        /**
         * Behind the credential broker, a pasted file for which `podAccess` gives nothing is refused on save. The
         * text says what a usable file needs and is shown with the refusal.
         */
        checkedOnSave: z.string().min(1).optional(),
        /** The setup guide of this credential choice. */
        guide: GuideSchema.optional(),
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
  /** The guide shown while no credential type is chosen; only meaningful with `credentialOptional`. */
  noCredentialGuide: GuideSchema.optional(),
});
export type AgentCapabilities = z.infer<typeof AgentCapabilitiesSchema>;

/** A mark a CLI prints before a line; empty when it prints none. */
const MarkSchema = z.string().max(2);

/** How an agent's CLI draws a conversation, so the saved transcript can be drawn the same way. */
export const AgentTranscriptStyleSchema = z.object({
  /** Before what the person typed. */
  userMark: MarkSchema,
  /** Before the agent's text. */
  agentMark: MarkSchema,
  /** Before a tool call. */
  toolMark: MarkSchema,
  /** Before what a tool call gave back. */
  resultMark: MarkSchema,
  /** `call` prints a tool call as `Bash(ls)`, `words` as `Ran ls`. */
  toolLabel: z.enum(['call', 'words']),
  /** `lines` prints everything on the page's background; `panels` puts the prompt and each tool call with a result in a box. */
  layout: z.enum(['lines', 'panels']),
  /**
   * Runs saved before the adapter drew them hold what the CLI wrote itself as tagged text in the person's messages
   * (`<task-notification>`, `<command-name>`); the page then shows a notice and the command instead.
   */
  oldTaggedText: z.boolean().optional(),
});
export type AgentTranscriptStyle = z.infer<typeof AgentTranscriptStyleSchema>;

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
  /** How the saved transcript is drawn; a neutral style when absent. */
  transcript: AgentTranscriptStyleSchema.optional(),
  /** Where the agent keeps its CLI plugins: the settings file the host can preview. */
  agentPlugins: z.object({ settingsPath: z.string().min(1) }).optional(),
  /** The repo files a run of this agent reads its plugins from; `agentPlugins.settingsPath` alone when absent. */
  pluginConfigPaths: z.array(z.string().min(1)).min(1).optional(),
});
export type AgentManifest = z.infer<typeof AgentManifestSchema>;

export interface AgentRuntime {
  /**
   * True when installing the repository's plugins with this agent's CLI runs no plugin code and puts no env value into
   * an address the repository chose. Such a run installs them in the setup phase. Re-check on every CLI version bump.
   */
  readonly installsPluginsWithoutRunningCode?: boolean;
  /** The runner env var for a credential type, or null for a type the agent delivers as a file. */
  credentialEnv(type: AgentCredentialType): string | null;
  /** What the credential broker may send on for the agent's own API; null when the agent needs none. */
  podAccess?(i: { credential: { type: AgentCredentialType; value: string }; baseUrl: string | null }): PodAccess | null;
  /** When the stored sign-in file stops working, or null when it does not say. No network call. */
  signInExpiresAt?(i: { type: AgentCredentialType; value: string }): string | null;
  /**
   * The whole new stored file, from the vendor's token endpoint through `deps.fetch`. Throws the plugin error `reauth`
   * when the vendor refuses the refresh token. No value is put in an error or a log line.
   */
  refreshSignIn?(i: { type: AgentCredentialType; value: string }): Promise<{ value: string; expiresAt: string | null }>;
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

/** One of the manifest's `pluginConfigPaths` that the repo has, with its text. The text is untrusted repo content. */
export interface PluginConfigFile {
  path: string;
  text: string;
}

/** What a run of the agent would install. An id is shown to people, so it never holds a source address. */
export interface PluginPreview {
  plugins: { id: string; name: string; store: string }[];
  /** A file, or part of one, could not be read; `plugins` holds only what could. Never guess the rest. */
  unreadable: boolean;
}

export interface AgentPackage {
  manifest: AgentManifest;
  create(deps: PluginDeps): AgentRuntime;
  /** The deployment settings this agent reads from `PluginDeps.config`; the host passes it no other. */
  configKeys?: readonly string[];
  /**
   * Reads what a run would install from the agent's config files, so the host needs no knowledge of their format.
   * Absent: the host shows no preview. Parses the text only, with no I/O, and never runs or returns it.
   */
  previewPlugins?: (files: readonly PluginConfigFile[]) => PluginPreview;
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
