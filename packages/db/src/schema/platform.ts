import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Platform admins (ADR-0102). Documented exception to "every table has org_id": platform data, no org, no RLS.
 * Reached only through `scope: 'platform'` routes, `/me/access` and the sign-up gate. The app role may
 * SELECT, INSERT and DELETE; rows are granted or removed, never edited.
 */
export const platformAdmins = pgTable(
  'platform_admins',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    grantedBy: text('granted_by'),
    grantedAt: ts('granted_at').notNull().defaultNow(),
  },
  (t) => [
    unique('platform_admins_email_key').on(t.email),
    check('platform_admins_email_check', sql`${t.email} = lower(btrim(${t.email})) and ${t.email} <> ''`),
  ],
);

/**
 * Platform login methods: the sign-in providers a platform admin configures. Platform data with no `org_id` and no
 * RLS, like `platform_admins`. Holds non-secret config only; secrets live in the SecretStore. `slug` is the
 * better-auth providerId and callback segment; it equals the plugin id or starts with `<pluginId>-`.
 */
export const platformLoginMethods = pgTable(
  'platform_login_methods',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    pluginId: text('plugin_id').notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    config: jsonb('config').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    updatedBy: text('updated_by'),
  },
  (t) => [
    unique('platform_login_methods_slug_key').on(t.slug),
    uniqueIndex('platform_login_methods_name_lower_key').on(sql`lower(${t.name})`),
    check('platform_login_methods_slug_format_check', sql`${t.slug} ~ '^[a-z][a-z0-9-]{1,31}$'`),
    check(
      'platform_login_methods_slug_plugin_check',
      sql`${t.slug} = ${t.pluginId} or ${t.slug} like ${t.pluginId} || '-%'`,
    ),
  ],
);

/** Append-only platform audit trail (ADR-0102): no org_id, no RLS; the app role may SELECT and INSERT only. */
export const platformAuditLog = pgTable(
  'platform_audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actorUserId: text('actor_user_id'),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    /** The organization a row is about (suspend, reactivate); null for rows that target no org. */
    targetOrgId: uuid('target_org_id'),
    payload: jsonb('payload').notNull().default({}),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('platform_audit_log_created_at_idx').on(t.createdAt, t.id),
    index('platform_audit_log_target_org_idx').on(t.targetOrgId, t.createdAt, t.id),
  ],
);

/**
 * Per-org guaranteed and maximum resource limits, one row per org and dimension (ADR-0102). Documented exception to
 * "every table has org_id": platform data, no `org_id`, no RLS, because a platform admin saves every org's limits in
 * one transaction that sums all guarantees. The app role may SELECT, INSERT and UPDATE; org code reads its own row only
 * by filtering on the session org id. A missing row is read as 0/0.
 */
export const platformOrgAllocations = pgTable(
  'platform_org_allocations',
  {
    targetOrgId: uuid('target_org_id').notNull(),
    /** 'cpu' (millicores) or 'memory' (MiB). The literals mirror the resource dimensions in @agentdesk/contracts. */
    dimension: text('dimension').notNull(),
    guaranteed: bigint('guaranteed', { mode: 'number' }).notNull(),
    maximum: bigint('maximum', { mode: 'number' }).notNull(),
    /** Stale-save check for the bulk save. */
    version: integer('version').notNull().default(0),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    updatedBy: text('updated_by'),
  },
  (t) => [
    primaryKey({ name: 'platform_org_allocations_pkey', columns: [t.targetOrgId, t.dimension] }),
    check('platform_org_allocations_dimension_check', sql`${t.dimension} in ('cpu','memory')`),
    check('platform_org_allocations_guaranteed_check', sql`${t.guaranteed} >= 0`),
    check('platform_org_allocations_maximum_check', sql`${t.maximum} >= ${t.guaranteed}`),
  ],
);

/**
 * Platform-wide plugin on/off switch, one row per plugin id (a missing row means enabled). No org_id and no RLS:
 * only `scope: 'platform'` routes and the availability reader touch it (ADR-0114).
 */
export const platformPluginSettings = pgTable(
  'platform_plugin_settings',
  {
    pluginId: text('plugin_id').primaryKey(),
    enabled: boolean('enabled').notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    updatedBy: text('updated_by'),
  },
  (t) => [
    // Mirrors the ProviderId pattern in @agentdesk/contracts.
    check('platform_plugin_settings_plugin_id_check', sql`${t.pluginId} ~ '^[a-z][a-z0-9-]{1,31}$'`),
  ],
);
