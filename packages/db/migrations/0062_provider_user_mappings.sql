CREATE TABLE "provider_user_mappings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"provider_user_id" text NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"user_id" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_user_mappings_connection_provider_user_key" UNIQUE("connection_id","provider_user_id"),
	CONSTRAINT "provider_user_mappings_provider_user_id_check" CHECK ("provider_user_mappings"."provider_user_id" <> '' and char_length("provider_user_mappings"."provider_user_id") <= 255)
);
--> statement-breakpoint
ALTER TABLE "provider_user_mappings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "inbound_events" ADD COLUMN "author_external_id" text;--> statement-breakpoint
ALTER TABLE "inbound_events" ADD COLUMN "mapped_user_id" text;--> statement-breakpoint
ALTER TABLE "provider_user_mappings" ADD CONSTRAINT "provider_user_mappings_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_user_mappings" ADD CONSTRAINT "provider_user_mappings_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "provider_user_mappings_org_user_idx" ON "provider_user_mappings" USING btree ("org_id","user_id");--> statement-breakpoint
CREATE POLICY "org_isolation" ON "provider_user_mappings" AS PERMISSIVE FOR ALL TO public USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
-- Hand-written below: FORCE RLS binds the owner too; the app role gets SELECT, INSERT and DELETE only (rows are never
-- edited, a change is delete and create).
ALTER TABLE "provider_user_mappings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "provider_user_mappings" TO agentdesk_app;--> statement-breakpoint

-- Hand-written data seed (pattern of 0036): owner and admin gain the three mapping permissions. Runs as agentdesk_owner.
-- Idempotent: every insert is `on conflict do nothing`. New orgs copy the templates, so they follow the catalog.
-- 1. The global template catalog (no org_id, no RLS).
INSERT INTO role_template_permissions (template_id, permission, condition)
SELECT t.id, p.permission, 'any'
FROM role_templates t
CROSS JOIN (VALUES
  ('connection-user-mapping:read'),
  ('connection-user-mapping:create'),
  ('connection-user-mapping:delete')
) AS p(permission)
WHERE t.key IN ('owner', 'admin')
ON CONFLICT DO NOTHING;--> statement-breakpoint

-- 2. The built-in copies in every existing org. role_permissions is a forced-RLS org table, so the org is set
--    transaction-locally for each org before its insert (same shape as 0036 step 2); non-uuid ids are skipped.
DO $$
DECLARE
  org record;
BEGIN
  FOR org IN
    SELECT id FROM organization
    WHERE id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ORDER BY id
  LOOP
    PERFORM set_config('app.org_id', org.id, true);

    INSERT INTO role_permissions (org_id, role_id, permission, condition)
    SELECT r.org_id, r.id, p.permission, 'any'
    FROM roles r
    CROSS JOIN (VALUES
      ('connection-user-mapping:read'),
      ('connection-user-mapping:create'),
      ('connection-user-mapping:delete')
    ) AS p(permission)
    WHERE r.org_id = org.id::uuid
      AND r.built_in
      AND r.key IN ('owner', 'admin')
    ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END
$$;
