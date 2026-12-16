import { z } from 'zod';
import { CredentialType, ProviderId } from '../enums';
import { ProviderDto } from './providers';

/** The two kinds of plugin an admin can switch on or off; login plugins are always on and not listed. */
export const PluginKind = z.enum(['agent', 'connector']);
export type PluginKind = z.infer<typeof PluginKind>;

/** One installed plugin and whether it is on. `explicit` is true when a setting row exists (false: the default applies). */
export const PluginSettingDto = z.object({
  id: ProviderId,
  kind: PluginKind,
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

/** An agent plugin's manifest capability data, as the web app needs it to build agent forms and pickers. */
export const AgentPluginDto = z.object({
  id: ProviderId,
  displayName: z.string().min(1),
  logo: z.string(),
  capabilities: z.object({
    label: z.string().min(1),
    credentialTypes: z.array(
      z.object({ type: CredentialType, label: z.string(), valueLabel: z.string(), help: z.string() }),
    ),
    baseUrl: z.object({ help: z.string(), requiredFor: z.array(CredentialType) }).nullable(),
    modelHelp: z.string(),
    supportsMaxTurns: z.boolean(),
    credentialOptional: z.boolean(),
    modelOptional: z.boolean(),
    builtinModels: z.array(z.object({ id: z.string(), label: z.string() })),
    effortLevels: z.array(z.string()),
  }),
});
export type AgentPluginDto = z.infer<typeof AgentPluginDto>;

/** The plugins an organization or project can pick from: the effective set, connectors and agents. */
export const AvailablePluginsDto = z.object({
  connectors: z.array(ProviderDto),
  agents: z.array(AgentPluginDto),
});
export type AvailablePluginsDto = z.infer<typeof AvailablePluginsDto>;
