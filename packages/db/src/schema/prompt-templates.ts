import { sql } from 'drizzle-orm';
import { check, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Platform-admin-edited prompt templates, one row per purpose. Platform data (ADR-0102): no `org_id`, no RLS.
 * A missing row means the built-in default text; a run snapshots the text into `runs.prompt_template` at intake.
 */
export const platformPromptTemplates = pgTable(
  'platform_prompt_templates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The literal mirrors the template purposes in @agentdesk/contracts. */
    purpose: text('purpose').notNull(),
    template: text('template').notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    /** The platform admin's user id, like `platform_audit_log.actor_user_id`. */
    updatedBy: text('updated_by').notNull(),
  },
  (t) => [
    unique('platform_prompt_templates_purpose_key').on(t.purpose),
    check('platform_prompt_templates_purpose_check', sql`${t.purpose} in ('ticket-execution','schedule-execution')`),
  ],
);
