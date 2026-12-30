import { z } from 'zod';
import { CredentialType, ProviderId } from '../enums';
import { ProviderDto } from './providers';

/** What a plugin offers; login plugins are always on and not listed. A plugin can offer more than one kind. */
export const PluginKind = z.enum(['agent', 'board', 'repo']);
export type PluginKind = z.infer<typeof PluginKind>;

/** One installed plugin and whether it is on. `explicit` is true when a setting row exists (false: the default applies). */
export const PluginSettingDto = z.object({
  id: ProviderId,
  kinds: z.array(PluginKind).min(1),
  displayName: z.string().min(1),
  logo: z.string(),
  enabled: z.boolean(),
  explicit: z.boolean(),
});
export type PluginSettingDto = z.infer<typeof PluginSettingDto>;

/** The same fields as `PluginSettingDto`, where `enabled` is the organization's effective state. */
export const OrgPluginSettingDto = PluginSettingDto;
export type OrgPluginSettingDto = PluginSettingDto;

export const UpdatePluginSettingRequest = z.strictObject({ enabled: z.boolean() });
export type UpdatePluginSettingRequest = z.infer<typeof UpdatePluginSettingRequest>;

const TranscriptMark = z.string().max(2);

/** How an agent's CLI draws a conversation; mirrors the manifest's `transcript`. */
export const AgentTranscriptStyle = z.object({
  userMark: TranscriptMark,
  agentMark: TranscriptMark,
  toolMark: TranscriptMark,
  resultMark: TranscriptMark,
  toolLabel: z.enum(['call', 'words']),
  layout: z.enum(['lines', 'panels']),
  oldTaggedText: z.boolean().optional(),
});
export type AgentTranscriptStyle = z.infer<typeof AgentTranscriptStyle>;

/** An agent plugin's manifest capability data, as the web app needs it to build agent forms and pickers. */
export const AgentPluginDto = z.object({
  id: ProviderId,
  displayName: z.string().min(1),
  logo: z.string(),
  capabilities: z.object({
    label: z.string().min(1),
    credentialTypes: z.array(
      z.object({
        type: CredentialType,
        label: z.string(),
        valueLabel: z.string(),
        help: z.string(),
        /** Runs can't use this sign-in type on this deployment. */
        runsRefused: z.boolean(),
        guide: z.string().min(1).optional(),
      }),
    ),
    noCredentialGuide: z.string().min(1).optional(),
    baseUrl: z.object({ help: z.string(), requiredFor: z.array(CredentialType) }).nullable(),
    modelHelp: z.string(),
    supportsMaxTurns: z.boolean(),
    credentialOptional: z.boolean(),
    modelOptional: z.boolean(),
    builtinModels: z.array(z.object({ id: z.string(), label: z.string() })),
    effortLevels: z.array(z.string()),
  }),
  /** The repo folder the agent reads skills from; mirrors the manifest. */
  skillFolder: z.string().min(1),
  /** Env name prefixes the agent's CLI owns; mirrors the manifest. */
  reservedEnvPrefixes: z.array(z.string().min(1)),
  terminal: z.object({ themeRemap: z.string().min(1).optional() }).optional(),
  transcript: AgentTranscriptStyle.optional(),
  agentPlugins: z
    .object({
      settingsPath: z.string().min(1).optional(),
      configPaths: z.array(z.string().min(1)).min(1).optional(),
    })
    .optional(),
});
export type AgentPluginDto = z.infer<typeof AgentPluginDto>;

/** The plugins an organization or project can pick from: the effective set, connectors and agents. */
export const AvailablePluginsDto = z.object({
  connectors: z.array(ProviderDto),
  agents: z.array(AgentPluginDto),
});
export type AvailablePluginsDto = z.infer<typeof AvailablePluginsDto>;
