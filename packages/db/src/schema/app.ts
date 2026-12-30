import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgPolicy,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { user } from './auth';
import { modelPriceVersions } from './prices';

/**
 * Tenant predicate. `current_setting(..., true)` yields NULL when `app.org_id` was never set and ''
 * after a transaction-local set_config has ended on a pooled connection; both must match no rows
 * instead of raising, so the policy is `org_id = NULL` (never true).
 */
const orgMatch = sql`org_id = nullif(current_setting('app.org_id', true), '')::uuid`;

const orgPolicy = () =>
  pgPolicy('org_isolation', { as: 'permissive', for: 'all', using: orgMatch, withCheck: orgMatch });

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const connections = pgTable(
  'connections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    provider: text('provider').notNull(),
    capabilities: jsonb('capabilities').$type<{ code: boolean; board: boolean }>().notNull(),
    externalId: text('external_id').notNull(),
    accountName: text('account_name').notNull(),
    config: jsonb('config').$type<Record<string, unknown>>().notNull().default({}),
    status: text('status').notNull().default('active'),
    linkedByUserId: text('linked_by_user_id'),
    /** Unused since ADR-0106: the not-ready reason is computed from `webhook_configured_at` and the plugin, not stored. */
    webhookReason: text('webhook_reason'),
    /** When the user confirmed the webhook is configured at the provider (the ready flag); null until then. */
    webhookConfiguredAt: ts('webhook_configured_at'),
    /** The one project that owns this connection. Null only for legacy org-level rows until migration 0067 makes it required. */
    ownerProjectId: uuid('owner_project_id').references((): AnyPgColumn => projects.id, { onDelete: 'cascade' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    // One installation may be linked by several orgs and projects; each project holds at most one row for it.
    unique('connections_org_owner_provider_external_id_key').on(t.orgId, t.ownerProjectId, t.provider, t.externalId),
    index('connections_owner_project_idx').on(t.ownerProjectId),
    // New owner-null rows are blocked by a BEFORE INSERT trigger (migration 0065, hand-written); 0067 sets NOT NULL
    // and drops it.
    // Webhook intake resolves a project from (provider, external_id) across orgs.
    index('connections_provider_external_id_idx').on(t.provider, t.externalId),
    index('connections_org_idx').on(t.orgId),
    check('connections_status_check', sql`${t.status} in ('active','suspended','revoked')`),
    orgPolicy(),
  ],
);

/** One provider-side webhook per (connection, path) the app registered or tried to register. */
export const webhookTargets = pgTable(
  'webhook_targets',
  {
    orgId: uuid('org_id').notNull(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    status: text('status').notNull(),
    /** Why the registration failed or was skipped (a WebhookReason); null when registered. */
    reason: text('reason'),
    checkedAt: ts('checked_at'),
  },
  (t) => [
    primaryKey({ name: 'webhook_targets_pkey', columns: [t.connectionId, t.path] }),
    index('webhook_targets_org_idx').on(t.orgId),
    check('webhook_targets_status_check', sql`${t.status} in ('registered','failed','skipped')`),
    orgPolicy(),
  ],
);
export type WebhookTargetRow = typeof webhookTargets.$inferSelect;

/**
 * An admin-managed mapping from a stable provider user id on one connection to an Agent Desk user. Rows are never
 * edited (a change is delete and create), so the app role has no UPDATE grant (migration 0062).
 */
export const providerUserMappings = pgTable(
  'provider_user_mappings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    providerUserId: text('provider_user_id').notNull(),
    /** Display only; set server-side from the plugin's lookupUser login. */
    label: text('label').notNull().default(''),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    createdBy: text('created_by').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('provider_user_mappings_connection_provider_user_key').on(t.connectionId, t.providerUserId),
    index('provider_user_mappings_org_user_idx').on(t.orgId, t.userId),
    check(
      'provider_user_mappings_provider_user_id_check',
      sql`${t.providerUserId} <> '' and char_length(${t.providerUserId}) <= 255`,
    ),
    orgPolicy(),
  ],
);

export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    name: text('name').notNull(),
    repoPath: text('repo_path').notNull(),
    /** Where tickets live on the board connection (a repo path for GitHub, a project path for others). A trigger fills an empty value with `repo_path`. */
    boardPath: text('board_path').notNull().default(''),
    /** The board's display name as its provider listed it; null when there is no board or it was never read. */
    boardName: text('board_name'),
    /** The repository's default branch as the code host reported it at project creation; issue runs check it out. */
    defaultBranch: text('default_branch'),
    /** Null means no repository (and `repo_path` is ''). */
    codeConnectionId: uuid('code_connection_id').references(() => connections.id),
    /** Null means no board (and `board_path` is ''); independent of the code side. */
    boardConnectionId: uuid('board_connection_id').references(() => connections.id),
    /** Trigger mode of the board side. */
    triggerMode: text('trigger_mode').notNull().default('polling'),
    pollIntervalSeconds: integer('poll_interval_seconds').notNull().default(300),
    /** Trigger mode of the code side (change request comments). */
    codeTriggerMode: text('code_trigger_mode').notNull().default('polling'),
    codePollIntervalSeconds: integer('code_poll_interval_seconds').notNull().default(600),
    /** When the board, or the repository, was last picked; its last comment counts from then on. Null: always. */
    boardChosenAt: ts('board_chosen_at'),
    codeChosenAt: ts('code_chosen_at'),
    maxConcurrentRuns: integer('max_concurrent_runs').notNull().default(2),
    maxRunsPerTicket: integer('max_runs_per_ticket').notNull().default(5),
    setupStep: text('setup_step').notNull().default('agent'),
    // Project-wide run limits (moved from the agent). The literals mirror AGENT_*_SECONDS_* and AGENT_AUTO_RESUME_MAX_*
    // in @agentdesk/contracts (db cannot import contracts). Run time limit: 60 s to 7 days, default 24 h.
    timeoutSeconds: integer('timeout_seconds').notNull().default(86400),
    // Paused sessions are kept 1 h to 30 days, default 7 days; done ones 0 to 7 days, default 24 h.
    pausedKeepSeconds: integer('paused_keep_seconds').notNull().default(604800),
    doneKeepSeconds: integer('done_keep_seconds').notNull().default(86400),
    // Idle end: 30 seconds to 10 minutes, default 5 minutes.
    idleEndSeconds: integer('idle_end_seconds').notNull().default(300),
    // Done runs whose files are kept per project; 0 = unlimited.
    keptDoneSessionsMax: integer('kept_done_sessions_max').notNull().default(10),
    // At the run time limit, requeue the run or extend it instead of pausing it.
    autoRequeue: boolean('auto_requeue').notNull().default(false),
    // Automatic resumes after an unexpected pod end: 0 (off) to 10, default 5.
    autoResumeMax: integer('auto_resume_max').notNull().default(5),
    // Runner size (pod limits). Null means the RUN_POD_* default.
    runnerCpuMillicores: integer('runner_cpu_millicores'),
    runnerMemoryMib: integer('runner_memory_mib'),
    createdBy: text('created_by'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('projects_code_connection_repo_key').on(t.codeConnectionId, t.repoPath),
    index('projects_org_idx').on(t.orgId),
    index('projects_board_connection_idx').on(t.boardConnectionId),
    index('projects_board_connection_path_idx').on(t.boardConnectionId, t.boardPath),
    check('projects_trigger_mode_check', sql`${t.triggerMode} in ('webhook','polling','none')`),
    check('projects_poll_interval_check', sql`${t.pollIntervalSeconds} in (300,600,900,1800)`),
    check('projects_code_trigger_mode_check', sql`${t.codeTriggerMode} in ('webhook','polling','none')`),
    check('projects_code_poll_interval_check', sql`${t.codePollIntervalSeconds} in (300,600,900,1800)`),
    check('projects_code_side_check', sql`(${t.codeConnectionId} is null) = (${t.repoPath} = '')`),
    check('projects_board_side_check', sql`(${t.boardConnectionId} is null) = (${t.boardPath} = '')`),
    check('projects_setup_step_check', sql`${t.setupStep} in ('agent','setup','skills','rules','ready')`),
    check('projects_timeout_check', sql`${t.timeoutSeconds} between 60 and 604800`),
    check('projects_paused_keep_check', sql`${t.pausedKeepSeconds} between 3600 and 2592000`),
    check('projects_done_keep_check', sql`${t.doneKeepSeconds} between 0 and 604800`),
    check('projects_idle_end_check', sql`${t.idleEndSeconds} between 30 and 600`),
    check('projects_kept_done_check', sql`${t.keptDoneSessionsMax} >= 0`),
    check('projects_auto_resume_max_check', sql`${t.autoResumeMax} between 0 and 10`),
    check('projects_runner_cpu_check', sql`${t.runnerCpuMillicores} > 0`),
    check('projects_runner_memory_check', sql`${t.runnerMemoryMib} > 0`),
    orgPolicy(),
  ],
);

export const agents = pgTable(
  'agents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    /** Custom API address (https, up to 2048 characters); null means the provider's own. */
    baseUrl: text('base_url'),
    credentialSecretName: text('credential_secret_name'),
    credentialType: text('credential_type'),
    credentialUpdatedAt: ts('credential_updated_at'),
    credentialSetBy: text('credential_set_by'),
    /** Free-text label of the account behind the credential (1 to 256 characters); null when unset. */
    accountLabel: text('account_label'),
    /** The project's default agent; at most one per project (agents_project_default_key). */
    isDefault: boolean('is_default').notNull().default(false),
    /** Outcome of the last connection test: ok, rejected, unreachable, invalid or unsupported; null if never tested. */
    lastTestStatus: text('last_test_status'),
    lastTestAt: ts('last_test_at'),
    maxTurns: integer('max_turns'),
    // Legacy per-agent limits: unread and unwritten by the new code (the limits live on projects now); kept for the
    // rolling release, dropped in a later contract migration (follow-up issue 287).
    // Run time limit: 60 s to 7 days, default 24 h (ADR 0108). Mirrors AGENT_TIMEOUT_SECONDS_* in contracts.
    timeoutSeconds: integer('timeout_seconds').notNull().default(86400),
    // Kept-session settings. The literals mirror AGENT_PAUSED_KEEP_SECONDS_* and AGENT_DONE_KEEP_SECONDS_* in
    // @agentdesk/contracts (db cannot import contracts): paused 1 h to 30 days, default 7 days; done 0 to 7 days, default 24 h.
    pausedKeepSeconds: integer('paused_keep_seconds').notNull().default(604800),
    doneKeepSeconds: integer('done_keep_seconds').notNull().default(86400),
    // Idle end: 5 minutes to 7 days, default 30 minutes. Mirrors AGENT_IDLE_END_SECONDS_* in @agentdesk/contracts.
    idleEndSeconds: integer('idle_end_seconds').notNull().default(1800),
    // Automatic resumes after an unexpected pod end: 0 (off) to 10, default 5. Mirrors AGENT_AUTO_RESUME_MAX_* in contracts.
    autoResumeMax: integer('auto_resume_max').notNull().default(5),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('agents_project_name_key').on(t.projectId, t.name),
    uniqueIndex('agents_project_name_lower_key').on(t.projectId, sql`lower(${t.name})`),
    uniqueIndex('agents_project_default_key')
      .on(t.projectId)
      .where(sql`${t.isDefault}`),
    check('agents_name_length_check', sql`char_length(${t.name}) between 1 and 256`),
    check(
      'agents_account_label_check',
      sql`${t.accountLabel} is null or char_length(${t.accountLabel}) between 1 and 256`,
    ),
    check(
      'agents_last_test_status_check',
      sql`${t.lastTestStatus} is null or ${t.lastTestStatus} in ('ok','rejected','unreachable','invalid','unsupported')`,
    ),
    index('agents_org_idx').on(t.orgId),
    check('agents_timeout_check', sql`${t.timeoutSeconds} between 60 and 604800`),
    check('agents_paused_keep_check', sql`${t.pausedKeepSeconds} between 3600 and 2592000`),
    check('agents_done_keep_check', sql`${t.doneKeepSeconds} between 0 and 604800`),
    check('agents_idle_end_check', sql`${t.idleEndSeconds} between 300 and 604800`),
    check('agents_auto_resume_max_check', sql`${t.autoResumeMax} between 0 and 10`),
    check(
      'agents_base_url_check',
      sql`${t.baseUrl} is null or (${t.baseUrl} like 'https://%' and char_length(${t.baseUrl}) <= 2048)`,
    ),
    check('agents_credential_type_check', sql`${t.credentialType} in ('oauth_token','api_key','auth_json')`),
    orgPolicy(),
  ],
);

/** jsonb shape of runners.size; mirrors RunnerSizeSchema in @agentdesk/contracts (db cannot import contracts). */
export type RunnerSize = { cpuMillicores: number; memoryMiB: number };

/** A named run environment of a project (size, env vars, setup script). Exactly one per project is the default. */
export const runners = pgTable(
  'runners',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    /** The project's default runner; at most one per project (runners_project_default_key). */
    isDefault: boolean('is_default').notNull().default(false),
    /** Null means the platform default size. */
    size: jsonb('size').$type<RunnerSize>(),
    /**
     * Network access of the runner's pods. The column default stays 'full' so a runner inserted by an older API is not
     * limited without anything enforcing it; the API writes 'limited' for a new runner.
     */
    networkLevel: text('network_level').$type<'none' | 'limited' | 'full'>().notNull().default('full'),
    /** Allowed rules of the 'limited' level; kept while another level is chosen. */
    allowedRules: text('allowed_rules')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    allowPackageManagers: boolean('allow_package_managers').notNull().default(true),
    createdBy: text('created_by'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('runners_org_idx').on(t.orgId),
    uniqueIndex('runners_project_name_lower_key').on(t.projectId, sql`lower(${t.name})`),
    uniqueIndex('runners_project_default_key')
      .on(t.projectId)
      .where(sql`${t.isDefault}`),
    check('runners_name_check', sql`char_length(${t.name}) between 1 and 64`),
    check('runners_network_level_check', sql`${t.networkLevel} in ('none','limited','full')`),
    check('runners_description_check', sql`${t.description} is null or char_length(${t.description}) <= 200`),
    check(
      'runners_size_check',
      sql`${t.size} is null or (jsonb_typeof(${t.size}) = 'object'
        and ${t.size} ?& array['cpuMillicores','memoryMiB']
        and ${t.size} - array['cpuMillicores','memoryMiB'] = '{}'::jsonb
        and jsonb_typeof(${t.size}->'cpuMillicores') = 'number'
        and jsonb_typeof(${t.size}->'memoryMiB') = 'number'
        and (${t.size}->>'cpuMillicores')::numeric >= 1
        and (${t.size}->>'memoryMiB')::numeric >= 1)`,
    ),
    orgPolicy(),
  ],
);

/**
 * The network access of a runner's pods, one row per profile. A runner with no row still reads its three columns on
 * `runners`. `profile_code` mirrors the contracts `NetworkProfile` enum.
 */
export const runnerNetworkProfiles = pgTable(
  'runner_network_profiles',
  {
    orgId: uuid('org_id').notNull(),
    projectId: uuid('project_id').notNull(),
    runnerId: uuid('runner_id')
      .notNull()
      .references(() => runners.id, { onDelete: 'cascade' }),
    profileCode: text('profile_code').$type<'setup' | 'agent'>().notNull(),
    /** No default: a writer must choose. */
    level: text('level').$type<'none' | 'limited' | 'full'>().notNull(),
    allowedRules: text('allowed_rules')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    allowPackageManagers: boolean('allow_package_managers').notNull().default(true),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'runner_network_profiles_pkey', columns: [t.runnerId, t.profileCode] }),
    index('runner_network_profiles_org_idx').on(t.orgId),
    check('runner_network_profiles_profile_code_check', sql`${t.profileCode} in ('setup','agent')`),
    check('runner_network_profiles_level_check', sql`${t.level} in ('none','limited','full')`),
    orgPolicy(),
  ],
);

// jsonb shapes of rules.trigger_config and runs.trigger_config. db cannot import contracts, so these mirror the
// contracts CommandTriggerConfig, ScheduleTriggerConfig, CommandRunTriggerConfig and ScheduleRunTriggerConfig; every
// read is parsed with the contracts union (parseTriggerConfig / parseRunTriggerConfig).
export type CommandTriggerConfig = { command: string; target: 'issue' | 'pr' | 'any'; labelFilter: string[] };
export type ScheduleTriggerConfig = { cron: string; timeZone: string };
export type CommandRunTriggerConfig = { command: string; args?: string };
export type ScheduleRunTriggerConfig = { cron: string; timeZone: string; scheduledFor?: string };

export const rules = pgTable(
  'rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Spawner name, unique per project ignoring case. Null only until the 0080 backfill; every new write sets it. */
    name: text('name'),
    /** Old column: still written for command spawners (null for schedule ones), read by no new code. */
    command: text('command'),
    /** Old column: still written for command spawners, read by no new code. */
    labelFilter: text('label_filter')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Old column: still written for command spawners, read by no new code. */
    target: text('target').notNull().default('any'),
    /** Which trigger the spawner has; mirrors RuleTriggerType in @agentdesk/contracts. */
    triggerType: text('trigger_type').notNull().default('command'),
    /**
     * Trigger settings, parsed on read with the contracts `TriggerConfig` union. Null only until the 0080 backfill
     * (a null row is skipped by routing and the firing intake).
     */
    triggerConfig: jsonb('trigger_config').$type<CommandTriggerConfig | ScheduleTriggerConfig>(),
    /** The person who last saved or turned on the spawner. */
    ownerUserId: text('owner_user_id').references(() => user.id, { onDelete: 'set null' }),
    /** Null follows the project's default agent. */
    agentId: uuid('agent_id').references(() => agents.id),
    /** Null follows the project's default runner. No action on delete: a runner a spawner names cannot be deleted. */
    runnerId: uuid('runner_id').references(() => runners.id),
    /** Exactly one of skillName and prompt is set (rules_skill_or_prompt_check). */
    skillName: text('skill_name'),
    /** Custom prompt, up to 4000 characters; stored as written. */
    prompt: text('prompt'),
    /** Model this rule runs with; null follows the agent's default model. */
    model: text('model'),
    /** Reasoning effort this rule runs with; null follows the agent's own default. */
    effort: text('effort'),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('rules_project_command_key').on(t.projectId, t.command),
    uniqueIndex('rules_project_name_lower_key').on(t.projectId, sql`lower(${t.name})`),
    // One command spawner per command in a project; a schedule spawner has no command.
    index('rules_runner_idx').on(t.runnerId),
    uniqueIndex('rules_project_trigger_command_key')
      .on(t.projectId, sql`(${t.triggerConfig}->>'command')`)
      .where(sql`${t.triggerType} = 'command'`),
    index('rules_org_idx').on(t.orgId),
    index('rules_agent_idx').on(t.agentId),
    index('rules_owner_user_idx').on(t.ownerUserId),
    check('rules_target_check', sql`${t.target} in ('issue','pr','any')`),
    // Literals mirror RuleTriggerType in @agentdesk/contracts.
    check('rules_trigger_type_check', sql`${t.triggerType} in ('command','schedule')`),
    // Added NOT VALID in 0079 (old rows have a null trigger_config until 0080; validated in the follow-up release).
    // Cron grammar, the 15-minute gap and the zone are checked only by the contracts Zod schema.
    check(
      'rules_trigger_config_check',
      sql`${t.triggerConfig} is null or (jsonb_typeof(${t.triggerConfig}) = 'object' and (
        (${t.triggerType} = 'command'
          and ${t.triggerConfig} ?& array['command','target','labelFilter']
          and ${t.triggerConfig} - array['command','target','labelFilter'] = '{}'::jsonb
          and jsonb_typeof(${t.triggerConfig}->'command') = 'string'
          and ${t.triggerConfig}->>'target' in ('issue','pr','any')
          and jsonb_typeof(${t.triggerConfig}->'labelFilter') = 'array')
        or (${t.triggerType} = 'schedule'
          and ${t.triggerConfig} ?& array['cron','timeZone']
          and ${t.triggerConfig} - array['cron','timeZone'] = '{}'::jsonb
          and jsonb_typeof(${t.triggerConfig}->'cron') = 'string'
          and jsonb_typeof(${t.triggerConfig}->'timeZone') = 'string')))`,
    ),
    check('rules_skill_or_prompt_check', sql`(${t.skillName} is null) <> (${t.prompt} is null)`),
    check('rules_prompt_length_check', sql`char_length(${t.prompt}) <= 4000`),
    check('rules_model_check', sql`${t.model} is null or char_length(${t.model}) between 1 and 200`),
    check('rules_effort_check', sql`${t.effort} is null or char_length(${t.effort}) between 1 and 32`),
    orgPolicy(),
  ],
);

export const inboundEvents = pgTable(
  'inbound_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: text('provider').notNull(),
    channel: text('channel').notNull(),
    deliveryId: text('delivery_id').notNull(),
    commentId: text('comment_id'),
    orgId: uuid('org_id'),
    projectId: uuid('project_id'),
    receivedAt: ts('received_at').notNull().defaultNow(),
    event: text('event'),
    action: text('action'),
    outcome: text('outcome').notNull(),
    ticketRef: text('ticket_ref'),
    author: text('author'),
    /** Provider user id of the event author (null when the event carried none). */
    authorExternalId: text('author_external_id'),
    /** The Agent Desk user the author id maps to; null when there is no mapping. */
    mappedUserId: text('mapped_user_id'),
    command: text('command'),
    detail: text('detail'),
    /** Which side of the project the delivery matched: 'board' or 'code'; null when not resolved. */
    side: text('side'),
  },
  (t) => [
    // Per org and project, so every org that shares an installation, and every project of an org on one board, records
    // the same delivery (ADR-0106). Deliveries with no project have a null org, which a plain unique key
    // treats as distinct, so a second key covers those replays.
    unique('inbound_events_org_provider_delivery_project_key').on(t.orgId, t.provider, t.deliveryId, t.projectId),
    uniqueIndex('inbound_events_null_org_delivery_key')
      .on(t.provider, t.deliveryId)
      .where(sql`${t.orgId} is null`),
    index('inbound_events_project_received_idx').on(t.projectId, t.receivedAt),
    // Serves the ignored-events list and the run stats count, which filter on this exact predicate.
    index('inbound_events_project_received_ignored_idx')
      .on(t.projectId, t.receivedAt.desc().nullsFirst(), t.id)
      .where(sql`starts_with(${t.outcome}, 'ignored_')`),
    // Serves the Ignored view's PR-state lookup: ticket_ref in (...) among a project's ignored events.
    index('inbound_events_project_ticket_ref_ignored_idx')
      .on(t.projectId, t.ticketRef)
      .where(sql`starts_with(${t.outcome}, 'ignored_')`),
    check('inbound_events_channel_check', sql`${t.channel} in ('webhook','poll')`),
    check('inbound_events_side_check', sql`${t.side} in ('board','code')`),
    orgPolicy(),
    // The intake records deliveries before the project is resolved, so it may insert rows with a null org.
    pgPolicy('intake_null_org_insert', { as: 'permissive', for: 'insert', withCheck: sql`org_id is null` }),
  ],
);

export const runs = pgTable(
  'runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Assigned by the runs_assign_number trigger; the inserted value is ignored. */
    number: integer('number').notNull().default(0),
    orgId: uuid('org_id').notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /**
     * The repository the run first started in: the project's code connection and path at that moment. Set once by the
     * worker at first start, null until then. No foreign key: it records the repository used, not a live link.
     * Resume compares the pair with the project's current code side (BR-10).
     */
    codeConnectionId: uuid('code_connection_id'),
    repoPath: text('repo_path'),
    ruleId: uuid('rule_id').references(() => rules.id, { onDelete: 'set null' }),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    /** The agent's name when the run was queued; shown once the agent is deleted. Null on older runs. */
    agentName: text('agent_name'),
    /** The runner the run was queued on; set null when the runner is deleted. Old runs and rows are null. */
    runnerId: uuid('runner_id').references(() => runners.id, { onDelete: 'set null' }),
    /** The runner's name when the run was queued; shown once the runner is deleted. Null on older runs. */
    runnerName: text('runner_name'),
    /** The secrets delivered to the pod, `{ name, mode }` only, never values; the union across resumes. Null on older runs. */
    deliveredSecrets: jsonb('delivered_secrets').$type<{ name: string; mode: string }[]>(),
    /**
     * The size the run was given. Intake writes it when the run is queued (the runner's size, or the RUN_POD_* limits when
     * the runner has none; null with no runner); the worker overwrites it with the size it reserves when the run starts.
     * Survives a resize or delete of the runner. Null only on a run from before this column.
     */
    runnerSize: jsonb('runner_size').$type<RunnerSize>(),
    /** Old column: still written for command runs (null for schedule and manual runs), read by no new code. */
    command: text('command'),
    /** The spawner's name when the run was queued; survives rename and delete. Null on older runs. */
    ruleName: text('rule_name'),
    /** Which trigger started the run; copied from the spawner at intake. Mirrors RuleTriggerType in @agentdesk/contracts. */
    triggerType: text('trigger_type').notNull().default('command'),
    /**
     * Trigger snapshot frozen at intake, parsed on read with the contracts `RunTriggerConfig` union. Null only until
     * the 0080 backfill.
     */
    triggerConfig: jsonb('trigger_config').$type<CommandRunTriggerConfig | ScheduleRunTriggerConfig>(),
    /** Null for a custom-prompt run. */
    skillName: text('skill_name'),
    /** Custom prompt copied from the rule at intake; null for a skill run. */
    prompt: text('prompt'),
    /** Model the run was queued with (frozen at intake); null for runs queued before models existed. */
    model: text('model'),
    /** Effort the run was queued with (frozen at intake); null follows the agent's default. */
    effort: text('effort'),
    /** Final prompt sent to the agent, redacted; written once, null until the Job is created. */
    finalPrompt: text('final_prompt'),
    /** Null only for schedule and manual runs (runs_ticket_check): a ticketless run works on the repository. */
    ticketRef: text('ticket_ref'),
    ticketKind: text('ticket_kind'),
    /** Which of the project's connections the ticket came from: 'board' or 'code'. */
    ticketSide: text('ticket_side').notNull().default('board'),
    /** No longer written or read (`runChangeRequests` replaces it); a later migration drops it. */
    changeRequestUrl: text('change_request_url'),
    /** No longer written or read, as `changeRequestUrl`. */
    changeRequestRef: text('change_request_ref'),
    /** The prompt of the run's trigger type (ticket or schedule), snapshotted at intake; null means the built-in default. */
    promptTemplate: text('prompt_template'),
    ticketNumber: integer('ticket_number'),
    ticketTitle: text('ticket_title'),
    ticketUrl: text('ticket_url'),
    ticketLabels: jsonb('ticket_labels')
      .$type<{ name: string; color: string }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    checkoutRef: text('checkout_ref').notNull(),
    args: text('args'),
    status: text('status').notNull().default('queued'),
    workflowId: text('workflow_id'),
    jobName: text('job_name'),
    triggerSource: text('trigger_source').notNull(),
    triggerCommentId: text('trigger_comment_id'),
    inboundEventId: uuid('inbound_event_id').references(() => inboundEvents.id, { onDelete: 'set null' }),
    triggeredBy: text('triggered_by'),
    /** The trigger person's user id at the provider (with `triggeredBy`, their login); null on older runs. */
    triggeredByExternalId: text('triggered_by_external_id'),
    queuedAt: ts('queued_at').notNull().defaultNow(),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
    idleSince: ts('idle_since'),
    /** The idle time the run started with; a later change of the project setting does not move it. Null before it starts. */
    idleEndSeconds: integer('idle_end_seconds'),
    /** The time limit the run started with; a later change of the project setting does not move it. Null before it starts. */
    timeoutSeconds: integer('timeout_seconds'),
    /** When the idle time frees the pod; null while it is not counting. */
    idleEndsAt: ts('idle_ends_at'),
    /** "Keep session" uses in a row, at most 2. */
    sessionExtensionsUsed: integer('session_extensions_used').notNull().default(0),
    exitCode: integer('exit_code'),
    failureReason: text('failure_reason'),
    costUsd: numeric('cost_usd', { precision: 12, scale: 4 }),
    outbox: jsonb('outbox').$type<Record<string, unknown>>().notNull().default({}),
    /** Rows in run_blocked_sites, so a run is read and its new sites are noticed without counting them. */
    blockedSiteCount: integer('blocked_site_count').notNull().default(0),
    /** Setup script version this run used; null until recorded, or when the project had no script. */
    setupScriptVersion: integer('setup_script_version'),
    /** Which phase failed: 'setup' (repo setup script) or 'agent'. Null otherwise. */
    failureStage: text('failure_stage'),
    /** Structured failure kind a screen can act on ('no_credential', 'run_exceeds_allocation'). Null otherwise. */
    failureCode: text('failure_code'),
    /** Why a running run is not busy with the agent itself: 'background' work. Null otherwise. */
    waitingOn: text('waiting_on'),
    /** One-line note the agent gave when it went idle or done. Null otherwise. */
    agentNote: text('agent_note'),
    /** When the run was paused (its pod stopped, files and conversation kept). Null otherwise. */
    pausedAt: ts('paused_at'),
    /** When the run's live pod started; null while no pod is up (queued, paused, final). */
    podStartedAt: ts('pod_started_at'),
    /** Seconds the run's earlier pods were up, summed; excludes the live pod and all time between pods. */
    podSeconds: integer('pod_seconds').notNull().default(0),
    /** Seconds the most recent stopped pod was up. */
    lastPodSeconds: integer('last_pod_seconds').notNull().default(0),
    /** When the kept session (paused, or succeeded and kept) is discarded. Null when nothing is kept. */
    sessionExpiresAt: ts('session_expires_at'),
    /** When the live session is scheduled to end. Null when none is. */
    sessionEndingAt: ts('session_ending_at'),
    /** When a person reopened this succeeded run's kept session; null while it is not reopened. The result stays `succeeded`. */
    reopenedAt: ts('reopened_at'),
    /** Why the run is paused: 'idle_timeout', 'pod_lost', 'agent_crashed' or 'stopped'. Null otherwise. */
    pauseReason: text('pause_reason'),
    /** Issue refs a PR run was linked to when it was created (same repo, positive integers, at most 10); '{}' for issue runs and runs from before links. */
    linkedIssueRefs: text('linked_issue_refs')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** The user a run belongs to, resolved at intake. Null for older or ownerless runs. */
    ownerUserId: text('owner_user_id').references(() => user.id, { onDelete: 'set null' }),
    /** For a run started by a bot-authored comment: the run that comment came from. Null otherwise. */
    originRunId: uuid('origin_run_id').references((): AnyPgColumn => runs.id, { onDelete: 'set null' }),
    /** Resources held while the run holds a slot: set while starting/running/idle/done, cleared on end and pause. Written only by `setRunStatus`; null on older runs. */
    reservedCpuMillicores: integer('reserved_cpu_millicores'),
    reservedMemoryMib: integer('reserved_memory_mib'),
    /** Why a queued run is waiting (a code only, mirrors WaitReason in @agentdesk/contracts). Null otherwise. */
    waitReason: text('wait_reason'),
  },
  (t) => [
    unique('runs_project_trigger_comment_key').on(t.projectId, t.triggerCommentId),
    unique('runs_project_number_key').on(t.projectId, t.number),
    index('runs_org_idx').on(t.orgId),
    index('runs_org_queued_idx').on(t.orgId, t.queuedAt),
    index('runs_project_status_idx').on(t.projectId, t.status),
    index('runs_project_ticket_idx').on(t.projectId, t.ticketRef),
    // Reverse lookup (issue -> PR runs linked to it): `linked_issue_refs && $refs` over PR runs only.
    index('runs_linked_issue_refs_idx')
      .using('gin', t.linkedIssueRefs)
      .where(sql`${t.ticketKind} = 'pr'`),
    index('runs_rule_queued_idx').on(t.ruleId, t.queuedAt),
    index('runs_runner_idx').on(t.runnerId),
    // One run per firing: the dedupe on spawner id plus fire time. A Run now run has no scheduledFor.
    uniqueIndex('runs_rule_scheduled_for_key')
      .on(t.ruleId, sql`(${t.triggerConfig}->>'scheduledFor')`)
      .where(sql`${t.triggerType} = 'schedule' and ${t.triggerConfig} ? 'scheduledFor'`),
    index('runs_project_queued_idx').on(t.projectId, t.queuedAt.desc().nullsFirst(), t.id),
    index('runs_agent_idx').on(t.agentId),
    index('runs_inbound_event_idx').on(t.inboundEventId),
    index('runs_project_session_idx').on(t.projectId, t.sessionExpiresAt),
    // Bot-origin lookup: project runs still active (finished_at null) or finished at/after a comment time.
    index('runs_project_finished_idx').on(t.projectId, t.finishedAt),
    index('runs_owner_user_idx').on(t.ownerUserId),
    index('runs_origin_run_id_idx').on(t.originRunId),
    // Status literals mirror RUN_STATUSES in @agentdesk/contracts (db cannot import contracts).
    check(
      'runs_status_check',
      sql`${t.status} in ('queued','starting','running','idle','paused','done','succeeded','failed','cancelled','timed_out','expired')`,
    ),
    // Literals mirror PauseReason in @agentdesk/contracts.
    check(
      'runs_pause_reason_check',
      sql`${t.pauseReason} in ('idle_timeout','pod_lost','agent_crashed','stopped','time_limit')`,
    ),
    check('runs_session_extensions_check', sql`${t.sessionExtensionsUsed} between 0 and 2`),
    check('runs_waiting_on_check', sql`${t.waitingOn} in ('background')`),
    check('runs_ticket_kind_check', sql`${t.ticketKind} in ('issue','pr')`),
    check('runs_ticket_side_check', sql`${t.ticketSide} in ('board','code')`),
    check('runs_change_request_url_check', sql`${t.changeRequestUrl} like 'https://%'`),
    check('runs_trigger_source_check', sql`${t.triggerSource} in ('webhook','polling','manual','schedule')`),
    check(
      'runs_ticket_check',
      sql`(${t.ticketRef} is null and ${t.ticketKind} is null and ${t.triggerSource} in ('schedule','manual'))
        or (${t.ticketRef} is not null and ${t.ticketKind} is not null)`,
    ),
    check('runs_trigger_type_check', sql`${t.triggerType} in ('command','schedule')`),
    // Added NOT VALID in 0079 (old runs have a null trigger_config until 0080; validated in the follow-up release).
    check(
      'runs_trigger_config_check',
      sql`${t.triggerConfig} is null or (jsonb_typeof(${t.triggerConfig}) = 'object' and (
        (${t.triggerType} = 'command'
          and ${t.triggerConfig} ? 'command'
          and ${t.triggerConfig} - array['command','args'] = '{}'::jsonb
          and jsonb_typeof(${t.triggerConfig}->'command') = 'string'
          and (not ${t.triggerConfig} ? 'args' or jsonb_typeof(${t.triggerConfig}->'args') = 'string'))
        or (${t.triggerType} = 'schedule'
          and ${t.triggerConfig} ?& array['cron','timeZone']
          and ${t.triggerConfig} - array['cron','timeZone','scheduledFor'] = '{}'::jsonb
          and jsonb_typeof(${t.triggerConfig}->'cron') = 'string'
          and jsonb_typeof(${t.triggerConfig}->'timeZone') = 'string'
          and (not ${t.triggerConfig} ? 'scheduledFor'
            or (jsonb_typeof(${t.triggerConfig}->'scheduledFor') = 'string'
              and ${t.triggerConfig}->>'scheduledFor' ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ$')))))`,
    ),
    check('runs_failure_stage_check', sql`${t.failureStage} in ('setup','agent')`),
    // Literals mirror FailureCode in @agentdesk/contracts.
    check(
      'runs_failure_code_check',
      sql`${t.failureCode} in ('no_credential', 'run_exceeds_allocation', 'plugin_disabled')`,
    ),
    check('runs_effort_check', sql`${t.effort} is null or char_length(${t.effort}) between 1 and 32`),
    orgPolicy(),
  ],
);

export const runEvents = pgTable(
  'run_events',
  {
    orgId: uuid('org_id').notNull(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    ts: ts('ts').notNull().defaultNow(),
    type: text('type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [
    primaryKey({ name: 'run_events_pkey', columns: [t.runId, t.seq] }),
    index('run_events_org_idx').on(t.orgId),
    check('run_events_type_check', sql`${t.type} in ('lifecycle','status','scrollback','comment')`),
    orgPolicy(),
  ],
);

/** The agent conversation saved for a run (agent-neutral wire entries). `source_id` dedupes entries a later pod re-sends. */
export const runTranscriptEntries = pgTable(
  'run_transcript_entries',
  {
    orgId: uuid('org_id').notNull(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    sourceId: text('source_id').notNull(),
    at: ts('at').notNull(),
    kind: text('kind').notNull(),
    tool: text('tool'),
    text: text('text').notNull(),
    truncated: boolean('truncated').notNull().default(false),
    /** The tool call this entry is, or answers. */
    callId: text('call_id'),
    /** The call that started the subagent this entry belongs to; null in the main thread. */
    parentCallId: text('parent_call_id'),
    failed: boolean('failed').notNull().default(false),
    format: text('format'),
    moreLines: integer('more_lines'),
    note: text('note'),
  },
  (t) => [
    primaryKey({ name: 'run_transcript_entries_pkey', columns: [t.runId, t.seq] }),
    unique('run_transcript_entries_source_key').on(t.runId, t.sourceId),
    index('run_transcript_entries_org_idx').on(t.orgId),
    index('run_transcript_entries_parent_idx')
      .on(t.runId, t.parentCallId, t.seq)
      .where(sql`${t.parentCallId} is not null`),
    // Literals mirror TranscriptKind in @agentdesk/contracts.
    check('run_transcript_entries_kind_check', sql`${t.kind} in ('user','agent','tool','result','notice')`),
    // Literals mirror TranscriptFormat in @agentdesk/contracts.
    check('run_transcript_entries_format_check', sql`${t.format} in ('diff')`),
    orgPolicy(),
  ],
);

/**
 * What the agent is doing, one row per item of a run: a task, subagent or background job, plus the single declared
 * current task (`focus`) and the single observed action (`action`), both with item id `current`. `src_seq` makes an
 * op idempotent (ignored when its seq is at most this value); `rev` is the per-run counter SSE patches are cut by.
 */
export const runActivity = pgTable(
  'run_activity',
  {
    orgId: uuid('org_id').notNull(),
    projectId: uuid('project_id').notNull(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    itemId: text('item_id').notNull(),
    /** Redacted, at most 200 characters. */
    text: text('text').notNull(),
    status: text('status').notNull(),
    source: text('source').notNull(),
    srcSeq: bigint('src_seq', { mode: 'number' }).notNull(),
    startedAt: ts('started_at'),
    endedAt: ts('ended_at'),
    rev: bigint('rev', { mode: 'number' }).notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'run_activity_pkey', columns: [t.runId, t.kind, t.itemId] }),
    index('run_activity_org_idx').on(t.orgId),
    index('run_activity_run_rev_idx').on(t.runId, t.rev),
    // Literals mirror ActivityKind, ActivityStatus and ActivitySource in @agentdesk/contracts (db cannot import contracts).
    check('run_activity_kind_check', sql`${t.kind} in ('task','subagent','background','focus','action')`),
    check('run_activity_status_check', sql`${t.status} in ('running','completed','failed','cancelled')`),
    check('run_activity_source_check', sql`${t.source} in ('declared','delegated','observed')`),
    check('run_activity_item_id_check', sql`${t.itemId} ~ '^[A-Za-z0-9._:-]{1,128}$'`),
    orgPolicy(),
  ],
);

/** One row per run that reported activity: the writer lock and counter (`rev`), the kinds the provider reports, and the cap flags. */
export const runActivityState = pgTable(
  'run_activity_state',
  {
    runId: uuid('run_id')
      .primaryKey()
      .references(() => runs.id, { onDelete: 'cascade' }),
    orgId: uuid('org_id').notNull(),
    projectId: uuid('project_id').notNull(),
    rev: bigint('rev', { mode: 'number' }).notNull().default(0),
    /** Per kind `reported` or `unsupported`; `unknown` is derived by the API and never stored. */
    capabilities: jsonb('capabilities').$type<Record<string, 'reported' | 'unsupported'>>().notNull(),
    capReached: boolean('cap_reached').notNull().default(false),
    dropped: integer('dropped').notNull().default(0),
  },
  (t) => [index('run_activity_state_org_idx').on(t.orgId), orgPolicy()],
);

/**
 * The comment ids a run posted, reported by its pod and stored by the worker. A bot command's run is the owner of the
 * one run that claimed its comment. A hook claim may become a broker claim, never the reverse; removed with the run or
 * project.
 */
export const runCommentClaims = pgTable(
  'run_comment_claims',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    commentId: text('comment_id').notNull(),
    /** SHA-256 hex digests of the command words of the call that posted the comment; null for a single-post claim. */
    commandDigests: text('command_digests').array(),
    /** Who reported the claim: the broker saw the host create the comment, the hook only saw its id in some output. */
    source: text('source').$type<'broker' | 'hook'>().notNull().default('hook'),
    /** Only the hook saw this, in a run whose broker may still report it. */
    awaitsBroker: boolean('awaits_broker').notNull().default(false),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('run_comment_claims_run_comment_key').on(t.runId, t.commentId),
    index('run_comment_claims_project_comment_idx').on(t.projectId, t.commentId),
    index('run_comment_claims_org_idx').on(t.orgId),
    check('run_comment_claims_comment_id_check', sql`char_length(${t.commentId}) between 1 and 64`),
    check(
      'run_comment_claims_command_digests_size_check',
      sql`${t.commandDigests} is null or cardinality(${t.commandDigests}) between 1 and 16`,
    ),
    check(
      'run_comment_claims_command_digests_value_check',
      sql`${t.commandDigests} is null or array_to_string(${t.commandDigests}, ',', '*') ~ '^[0-9a-f]{64}(,[0-9a-f]{64})*$'`,
    ),
    check('run_comment_claims_source_check', sql`${t.source} in ('broker','hook')`),
    check('run_comment_claims_awaits_broker_check', sql`not (${t.source} = 'broker' and ${t.awaitsBroker})`),
    orgPolicy(),
  ],
);

/**
 * The change requests runs created (ADR 0106), as the code host named them: told by the credential broker or by the
 * run's hook, never guessed from a pushed branch. One run has many; a change request has one run. Org, project and run
 * come from the followed run. Removed with the run or project.
 */
export const runChangeRequests = pgTable(
  'run_change_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    ref: text('ref').notNull(),
    /** Who reported it: the broker saw the code host create it, the hook only saw its link in a command's output. */
    source: text('source').$type<'broker' | 'hook'>().notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('run_change_requests_project_url_key').on(t.projectId, t.url),
    index('run_change_requests_run_idx').on(t.runId),
    index('run_change_requests_org_idx').on(t.orgId),
    check('run_change_requests_url_check', sql`${t.url} like 'https://%' and char_length(${t.url}) <= 500`),
    check('run_change_requests_ref_check', sql`char_length(${t.ref}) between 1 and 64`),
    check('run_change_requests_source_check', sql`${t.source} in ('broker','hook')`),
    orgPolicy(),
  ],
);

/** One row per host the run's gateway refused; `path` means only some paths of the host were refused. */
export const runBlockedSites = pgTable(
  'run_blocked_sites',
  {
    orgId: uuid('org_id').notNull(),
    projectId: uuid('project_id').notNull(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    host: text('host').notNull(),
    kind: text('kind').$type<'site' | 'path'>().notNull(),
    firstBlockedAt: ts('first_blocked_at').notNull().defaultNow(),
    /** The kind per network profile, keyed by profile code; `{}` for a row from before profiles. Parse on read. */
    profileKinds: jsonb('profile_kinds').$type<unknown>().notNull().default({}),
  },
  (t) => [
    primaryKey({ name: 'run_blocked_sites_pkey', columns: [t.runId, t.host] }),
    index('run_blocked_sites_org_idx').on(t.orgId),
    index('run_blocked_sites_list_idx').on(t.runId, t.firstBlockedAt, t.host),
    check('run_blocked_sites_host_check', sql`char_length(${t.host}) between 1 and 253`),
    check('run_blocked_sites_kind_check', sql`${t.kind} in ('site','path')`),
    orgPolicy(),
  ],
);

/** Literals mirror the `pending_triggers.status` check. */
export type PendingTriggerStatus = 'waiting' | 'refused' | 'started' | 'adopted';
/** Literals mirror the `pending_triggers.reason` check (the ignored outcome of a refusal). */
export type PendingTriggerReason = 'ignored_owner_unlinked' | 'ignored_owner_not_permitted';

/**
 * A bot command comment that is held until a run claims it, refused, or turned into a run. One per project and
 * comment. `args`, `command` and `author` are untrusted ticket text, used only as the run's own values.
 */
export const pendingTriggers = pgTable(
  'pending_triggers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** The original held or refused event. */
    inboundEventId: uuid('inbound_event_id').references(() => inboundEvents.id, { onDelete: 'set null' }),
    commentId: text('comment_id').notNull(),
    side: text('side').notNull(),
    ticketRef: text('ticket_ref').notNull(),
    ticketKind: text('ticket_kind'),
    command: text('command').notNull(),
    args: text('args'),
    author: text('author').notNull(),
    authorExternalId: text('author_external_id'),
    /** The raw provider string, stored as-is so a bad date cannot fail the insert; never used to pick an owner. */
    commentCreatedAt: text('comment_created_at').notNull(),
    channel: text('channel').notNull(),
    status: text('status').$type<PendingTriggerStatus>().notNull(),
    reason: text('reason').$type<PendingTriggerReason>(),
    holdUntil: ts('hold_until'),
    /** The started or adopted run; set null with the run (no status check depends on it). */
    runId: uuid('run_id').references(() => runs.id, { onDelete: 'set null' }),
    adoptedByUserId: text('adopted_by_user_id').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('pending_triggers_project_comment_key').on(t.projectId, t.commentId),
    index('pending_triggers_org_idx').on(t.orgId),
    index('pending_triggers_inbound_event_idx').on(t.inboundEventId),
    index('pending_triggers_waiting_hold_idx')
      .on(t.holdUntil)
      .where(sql`${t.status} = 'waiting'`),
    check('pending_triggers_side_check', sql`${t.side} in ('board','code')`),
    check('pending_triggers_ticket_kind_check', sql`${t.ticketKind} is null or ${t.ticketKind} in ('issue','pr')`),
    check('pending_triggers_channel_check', sql`${t.channel} in ('webhook','poll')`),
    check('pending_triggers_status_check', sql`${t.status} in ('waiting','refused','started','adopted')`),
    check(
      'pending_triggers_reason_check',
      sql`${t.reason} is null or ${t.reason} in ('ignored_owner_unlinked','ignored_owner_not_permitted')`,
    ),
    check('pending_triggers_reason_status_check', sql`(${t.reason} is not null) = (${t.status} = 'refused')`),
    check('pending_triggers_waiting_hold_check', sql`${t.status} <> 'waiting' or ${t.holdUntil} is not null`),
    check('pending_triggers_comment_id_check', sql`char_length(${t.commentId}) between 1 and 64`),
    orgPolicy(),
  ],
);
/**
 * One row per distinct model call of a run (`source_id` is the adapter's stable call id). Token counters only grow;
 * the price columns are a snapshot (USD per million tokens) fixed at the first insert, all null when the model had no price.
 */
export const runUsageEntries = pgTable(
  'run_usage_entries',
  {
    orgId: uuid('org_id').notNull(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    sourceId: text('source_id').notNull(),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
    cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
    cacheWriteLongTokens: integer('cache_write_long_tokens').notNull().default(0),
    reasoningTokens: integer('reasoning_tokens'),
    priceInput: numeric('price_input', { precision: 12, scale: 6, mode: 'string' }),
    priceOutput: numeric('price_output', { precision: 12, scale: 6, mode: 'string' }),
    priceCacheRead: numeric('price_cache_read', { precision: 12, scale: 6, mode: 'string' }),
    priceCacheWrite: numeric('price_cache_write', { precision: 12, scale: 6, mode: 'string' }),
    priceCacheWriteLong: numeric('price_cache_write_long', { precision: 12, scale: 6, mode: 'string' }),
    priceAsOf: ts('price_as_of'),
    priceSource: text('price_source'),
    priceVersionId: uuid('price_version_id').references(() => modelPriceVersions.id, { onDelete: 'set null' }),
  },
  (t) => [
    primaryKey({ name: 'run_usage_entries_pkey', columns: [t.runId, t.sourceId] }),
    index('run_usage_entries_org_idx').on(t.orgId),
    check(
      'run_usage_entries_tokens_check',
      sql`${t.inputTokens} >= 0 and ${t.outputTokens} >= 0 and ${t.cacheReadTokens} >= 0 and ${t.cacheWriteTokens} >= 0 and ${t.cacheWriteLongTokens} >= 0 and (${t.reasoningTokens} is null or (${t.reasoningTokens} >= 0 and ${t.reasoningTokens} <= ${t.outputTokens}))`,
    ),
    check(
      'run_usage_entries_rates_check',
      sql`coalesce(${t.priceInput}, 0) >= 0 and coalesce(${t.priceOutput}, 0) >= 0 and coalesce(${t.priceCacheRead}, 0) >= 0 and coalesce(${t.priceCacheWrite}, 0) >= 0 and coalesce(${t.priceCacheWriteLong}, 0) >= 0`,
    ),
    check(
      'run_usage_entries_price_all_or_none_check',
      sql`(${t.priceInput} is null and ${t.priceOutput} is null and ${t.priceCacheRead} is null and ${t.priceCacheWrite} is null and ${t.priceCacheWriteLong} is null and ${t.priceAsOf} is null and ${t.priceSource} is null) or (${t.priceInput} is not null and ${t.priceOutput} is not null and ${t.priceCacheRead} is not null and ${t.priceCacheWrite} is not null and ${t.priceCacheWriteLong} is not null and ${t.priceAsOf} is not null and ${t.priceSource} is not null)`,
    ),
    orgPolicy(),
  ],
);

/** A project setup script run in a throwaway sandbox. `scriptBody` is cleared when the test ends. */
export const setupTests = pgTable(
  'setup_tests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** The runner the script was tested on; set null when it is deleted so a running test ends normally. */
    runnerId: uuid('runner_id').references(() => runners.id, { onDelete: 'set null' }),
    /**
     * The agent the test ran with, as it was when the test started; all three null when not recorded. No FK on
     * `agentId`: the record outlives a deleted agent.
     */
    agentId: uuid('agent_id'),
    agentName: text('agent_name'),
    agentKind: text('agent_kind'),
    status: text('status').notNull(),
    scriptSha256: text('script_sha256').notNull(),
    scriptBody: text('script_body'),
    /** The size asked of the resource gate at admission (null until then, and on older tests): the pod's limits and a restored lease use it, never the runner's later size. */
    reservedCpuMillicores: integer('reserved_cpu_millicores'),
    reservedMemoryMib: integer('reserved_memory_mib'),
    checkoutSha: text('checkout_sha'),
    plugins: jsonb('plugins')
      .$type<{ installed: unknown[]; skipped: unknown[]; failed: unknown[] }>()
      .notNull()
      .default({ installed: [], skipped: [], failed: [] }),
    exitCode: integer('exit_code'),
    startedBy: text('started_by').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    /** The setup result is known. */
    finishedAt: ts('finished_at'),
    /** The workspace was deleted. */
    endedAt: ts('ended_at'),
  },
  (t) => [
    index('setup_tests_project_created_idx').on(t.projectId, t.createdAt.desc()),
    index('setup_tests_runner_created_idx').on(t.runnerId, t.createdAt.desc()),
    index('setup_tests_org_idx').on(t.orgId),
    check('setup_tests_status_check', sql`${t.status} in ('queued','running','passed','failed','ended')`),
    check('setup_tests_script_body_check', sql`octet_length(${t.scriptBody}) <= 65536`),
    check('setup_tests_agent_check', sql`num_nulls(${t.agentId}, ${t.agentName}, ${t.agentKind}) in (0, 3)`),
    orgPolicy(),
  ],
);

export const setupTestEvents = pgTable(
  'setup_test_events',
  {
    orgId: uuid('org_id').notNull(),
    setupTestId: uuid('setup_test_id')
      .notNull()
      .references(() => setupTests.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    ts: ts('ts').notNull().defaultNow(),
    type: text('type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [
    primaryKey({ name: 'setup_test_events_pkey', columns: [t.setupTestId, t.seq] }),
    index('setup_test_events_org_idx').on(t.orgId),
    check('setup_test_events_type_check', sql`${t.type} in ('lifecycle','status')`),
    orgPolicy(),
  ],
);

export const pollCursors = pgTable(
  'poll_cursors',
  {
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Which of the project's connections this cursor polls: 'board' (tickets) or 'code' (change request comments). */
    side: text('side').notNull().default('board'),
    orgId: uuid('org_id').notNull(),
    since: ts('since'),
    etag: text('etag'),
    lastPolledAt: ts('last_polled_at'),
    lastError: text('last_error'),
    failures: integer('failures').notNull().default(0),
    nextPollAt: ts('next_poll_at'),
    pausedReason: text('paused_reason'),
  },
  (t) => [
    primaryKey({ name: 'poll_cursors_pkey', columns: [t.projectId, t.side] }),
    index('poll_cursors_org_idx').on(t.orgId),
    check('poll_cursors_side_check', sql`${t.side} in ('board','code')`),
    orgPolicy(),
  ],
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    actorUserId: text('actor_user_id'),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
    at: ts('at').notNull().defaultNow(),
    /** Projects the entry concerns, for the per-project audit log; no foreign key (a deleted project keeps its rows). */
    projectIds: uuid('project_ids')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
  },
  (t) => [
    index('audit_log_org_at_idx').on(t.orgId, t.at),
    index('audit_log_project_ids_idx').using('gin', t.projectIds),
    orgPolicy(),
  ],
);

/** Append-only history of a project's setup script; the highest version is current. No UPDATE/DELETE grant. */
export const setupScriptVersions = pgTable(
  'setup_script_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Versions are numbered per runner. Null only until the backfill; the rollout trigger fills it. */
    runnerId: uuid('runner_id').references(() => runners.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    body: text('body').notNull(),
    note: text('note'),
    createdBy: text('created_by').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('setup_script_versions_runner_version_key').on(t.runnerId, t.version),
    index('setup_script_versions_org_idx').on(t.orgId),
    check('setup_script_versions_body_check', sql`octet_length(${t.body}) <= 65536`),
    check('setup_script_versions_note_check', sql`${t.note} is null or char_length(${t.note}) <= 200`),
    orgPolicy(),
  ],
);

export const projectEnvVars = pgTable(
  'project_env_vars',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Each runner owns its entries. Null only until the backfill; the rollout trigger fills it. */
    runnerId: uuid('runner_id').references(() => runners.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: text('kind').notNull(),
    /** Plain values only. A secret row keeps null: its value lives in a per-entry Kubernetes Secret. */
    value: text('value'),
    /** How a secret reaches the run: `gateway`, `setup_only` or `exposed`. Null for a plain variable. */
    mode: text('mode').$type<'gateway' | 'setup_only' | 'exposed'>(),
    /** The gateway spec (hosts and injection); non-null only for `mode = 'gateway'`. Validated by Zod at the API edge. */
    gateway: jsonb('gateway').$type<unknown>(),
    sizeBytes: integer('size_bytes').notNull(),
    updatedBy: text('updated_by').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('project_env_vars_runner_name_key').on(t.runnerId, t.name),
    index('project_env_vars_runner_kind_name_idx').on(t.runnerId, t.kind, sql`${t.name} COLLATE "C"`),
    index('project_env_vars_org_idx').on(t.orgId),
    index('project_env_vars_project_kind_name_idx').on(t.projectId, t.kind, sql`${t.name} COLLATE "C"`),
    check('project_env_vars_name_check', sql`${t.name} ~ '^[A-Za-z_][A-Za-z0-9_]*$'`),
    check('project_env_vars_kind_check', sql`${t.kind} in ('plain','secret')`),
    check(
      'project_env_vars_value_check',
      sql`(${t.kind} = 'plain' and ${t.value} is not null and octet_length(${t.value}) <= 8192 and ${t.value} !~ '[\\r\\n]') or (${t.kind} = 'secret' and ${t.value} is null)`,
    ),
    check('project_env_vars_size_check', sql`${t.sizeBytes} between 1 and 8320`),
    check(
      'project_env_vars_mode_check',
      sql`(${t.kind} = 'plain' and ${t.mode} is null) or (${t.kind} = 'secret' and coalesce(${t.mode} in ('gateway','setup_only','exposed'), false))`,
    ),
    check('project_env_vars_gateway_check', sql`(${t.gateway} is not null) = coalesce(${t.mode} = 'gateway', false)`),
    orgPolicy(),
  ],
);

/** A project's guaranteed and maximum limit per resource dimension. No row means no explicit limit (inherits the org's). */
export const resourceAllocations = pgTable(
  'resource_allocations',
  {
    orgId: uuid('org_id').notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** 'cpu' (millicores) or 'memory' (MiB). */
    dimension: text('dimension').notNull(),
    guaranteed: bigint('guaranteed', { mode: 'number' }).notNull(),
    maximum: bigint('maximum', { mode: 'number' }).notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    updatedBy: text('updated_by'),
  },
  (t) => [
    primaryKey({ name: 'resource_allocations_pkey', columns: [t.orgId, t.projectId, t.dimension] }),
    index('resource_allocations_project_idx').on(t.projectId),
    check('resource_allocations_dimension_check', sql`${t.dimension} in ('cpu','memory')`),
    check('resource_allocations_guaranteed_check', sql`${t.guaranteed} >= 0`),
    check('resource_allocations_maximum_check', sql`${t.maximum} >= ${t.guaranteed}`),
    orgPolicy(),
  ],
);

/**
 * One row per open terminal socket, the count the per-run cap is checked against (shared by every api process). The
 * row is deleted when the socket closes; `expires_at` is pushed forward by a heartbeat, so the row of a crashed api
 * process stops counting once it passes. `target_key` is the gateway's `kind:id` key of the run or setup test.
 */
export const terminalLeases = pgTable(
  'terminal_leases',
  {
    connId: uuid('conn_id').primaryKey(),
    orgId: uuid('org_id').notNull(),
    targetKey: text('target_key').notNull(),
    userId: text('user_id').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    expiresAt: ts('expires_at').notNull(),
  },
  (t) => [index('terminal_leases_org_target_idx').on(t.orgId, t.targetKey), orgPolicy()],
);

/**
 * One org's rule for Exposed runner secrets: `allowed`, `owner_only` or `forbidden`. No row means `allowed`.
 * Its own table: better-auth owns `organization`. Forced RLS by org (no foreign key: `organization.id` is text).
 */
export const orgSecretPolicies = pgTable(
  'org_secret_policies',
  {
    orgId: uuid('org_id').primaryKey(),
    exposedSecrets: text('exposed_secrets').$type<'allowed' | 'owner_only' | 'forbidden'>().notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    updatedBy: text('updated_by'),
  },
  (t) => [
    check(
      'org_secret_policies_exposed_secrets_check',
      sql`${t.exposedSecrets} in ('allowed','owner_only','forbidden')`,
    ),
    orgPolicy(),
  ],
);

/** One org's on/off switch for a plugin (a missing row means enabled). Forced RLS by org. */
export const orgPluginSettings = pgTable(
  'org_plugin_settings',
  {
    orgId: uuid('org_id').notNull(),
    pluginId: text('plugin_id').notNull(),
    enabled: boolean('enabled').notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    updatedBy: text('updated_by'),
  },
  (t) => [
    primaryKey({ name: 'org_plugin_settings_pkey', columns: [t.orgId, t.pluginId] }),
    // Mirrors the ProviderId pattern in @agentdesk/contracts.
    check('org_plugin_settings_plugin_id_check', sql`${t.pluginId} ~ '^[a-z][a-z0-9-]{1,31}$'`),
    orgPolicy(),
  ],
);
