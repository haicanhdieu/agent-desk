import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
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
