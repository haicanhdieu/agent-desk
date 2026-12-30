import { z } from 'zod';
import { ProviderId } from '../enums';
import { Id, Timestamp } from './common';

export const SETUP_SCRIPT_MAX_BYTES = 65536;

/**
 * The limit is in UTF-8 bytes (matches the DB `octet_length` check), not characters. NUL is rejected because Postgres
 * `text` cannot store it: the insert would fail as a 500 instead of a validation error.
 */
export const SetupScriptBody = z
  .string()
  .refine((s) => new TextEncoder().encode(s).length <= SETUP_SCRIPT_MAX_BYTES, 'Setup script is larger than 64 KiB')
  .refine((s) => !s.includes('\u0000'), 'Setup script cannot contain a NUL character');
export type SetupScriptBody = z.infer<typeof SetupScriptBody>;

export const SetupScriptVersionDto = z.object({
  version: z.number().int().min(1),
  note: z.string().nullable(),
  /** User handle. */
  createdBy: z.string(),
  createdAt: Timestamp,
});
export type SetupScriptVersionDto = z.infer<typeof SetupScriptVersionDto>;

export const SetupScriptDto = SetupScriptVersionDto.extend({ body: z.string() });
export type SetupScriptDto = z.infer<typeof SetupScriptDto>;

export const PutSetupScriptRequest = z.object({
  body: SetupScriptBody,
  note: z.string().max(200).optional(),
  /** Version the editor loaded (null when none existed); a mismatch is a conflict. */
  baseVersion: z.number().int().min(1).nullable(),
});
export type PutSetupScriptRequest = z.infer<typeof PutSetupScriptRequest>;

export const SetupTestStatus = z.enum(['queued', 'running', 'passed', 'failed', 'ended']);
export type SetupTestStatus = z.infer<typeof SetupTestStatus>;

export const SetupTestPlugins = z.object({
  installed: z.array(z.string()),
  skipped: z.array(z.string()),
  failed: z.array(z.string()),
});
export type SetupTestPlugins = z.infer<typeof SetupTestPlugins>;

/** The agent a setup test ran with, as it was when the test started. `kind` is the agent's plugin id. */
export const SetupTestAgent = z.object({ id: Id, name: z.string(), kind: ProviderId });
export type SetupTestAgent = z.infer<typeof SetupTestAgent>;

/** A setup test. The script text is never part of it, only its hash. */
export const SetupTestDto = z.object({
  id: Id,
  projectId: Id,
  /** The runner the test ran on; null for a test from before runners. */
  runnerId: Id.nullable(),
  status: SetupTestStatus,
  /** Null when the test did not record its agent. */
  agent: SetupTestAgent.nullable(),
  scriptSha256: z.string(),
  /** The tested script is still the project's current script. */
  matchesCurrentScript: z.boolean(),
  checkoutSha: z.string().nullable(),
  plugins: SetupTestPlugins,
  exitCode: z.number().int().nullable(),
  /** User handle. */
  startedBy: z.string(),
  createdAt: Timestamp,
  finishedAt: Timestamp.nullable(),
  endedAt: Timestamp.nullable(),
});
export type SetupTestDto = z.infer<typeof SetupTestDto>;

/** Without `agentId` the test runs the project's default agent. */
export const CreateSetupTestRequest = z.object({ script: SetupScriptBody, agentId: Id.optional() });
export type CreateSetupTestRequest = z.infer<typeof CreateSetupTestRequest>;

/** Without `agentKind` the latest test of any agent; with it, the latest test that ran that kind. */
export const LatestSetupTestQuery = z.object({ agentKind: ProviderId.optional() });
export type LatestSetupTestQuery = z.infer<typeof LatestSetupTestQuery>;

export const PluginState = z.enum(['will_install']);
export type PluginState = z.infer<typeof PluginState>;

/** A plugin the repo enables. `id` is `plugin@store`; a source address is never part of it. */
export const PlannedPlugin = z.object({ id: z.string(), name: z.string(), store: z.string(), state: PluginState });
export type PlannedPlugin = z.infer<typeof PlannedPlugin>;

/**
 * `listed`: `plugins` is what the config at the default branch enables (it may be nothing). `no_config`: the repo has
 * none of the agent's config files. `unreadable`: a file, or part of one, could not be read, and `plugins` holds only
 * what could. `no_preview`: the API cannot read this agent's config, so only a setup test or a run shows its plugins.
 */
export const AgentPluginsStatus = z.enum(['listed', 'no_config', 'unreadable', 'no_preview']);
export type AgentPluginsStatus = z.infer<typeof AgentPluginsStatus>;

/** The most plugins one list of the preview holds; the repo's config decides how many there are. */
export const PLUGIN_PREVIEW_MAX = 100;

/** The plugins of one agent kind configured in the project. `kind` is the agent's plugin id. */
export const AgentPluginsEntry = z.object({
  kind: ProviderId,
  /** The kind of the project's default agent. */
  isDefault: z.boolean(),
  status: AgentPluginsStatus,
  /** The repo files this agent reads its plugins from, as its plugin declares them. */
  configPaths: z.array(z.string().min(1)),
  /** Those of `configPaths` the default branch has. */
  foundPaths: z.array(z.string().min(1)),
  plugins: z.array(PlannedPlugin),
  /** How many the repo enables beyond those in `plugins`; absent when the list is whole. */
  more: z.number().int().positive().optional(),
});
export type AgentPluginsEntry = z.infer<typeof AgentPluginsEntry>;

/**
 * What the runner will do with the plugins the repo enables: `agents` has one entry per agent kind configured in the
 * project. `plugins`, `settingsPath` and `settingsError` describe the project's default agent only. `settingsPath` is
 * the settings file that agent's plugin names for this top-level preview; null when it names none (Codex, OpenCode) or
 * has no preview, and then only its entry in `agents` says what will install. `settingsError` is set when the file
 * could not be read.
 */
export const PluginsDto = z.object({
  plugins: z.array(PlannedPlugin),
  settingsPath: z.string().min(1).nullable(),
  settingsError: z.enum(['unreadable']).nullable(),
  agents: z.array(AgentPluginsEntry),
});
export type PluginsDto = z.infer<typeof PluginsDto>;
