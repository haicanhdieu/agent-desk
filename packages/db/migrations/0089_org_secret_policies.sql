-- Hand-written parts: FORCE RLS binds the owner too; the app role gets DML only; secret-policy:read (owner, admin)
-- and secret-policy:update (owner) join the role templates and the built-in role copies in every existing org
-- (same shape as 0075). Runs as agentdesk_owner. The seeds are idempotent.
CREATE TABLE "org_secret_policies" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"exposed_secrets" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "org_secret_policies_exposed_secrets_check" CHECK ("org_secret_policies"."exposed_secrets" in ('allowed','owner_only','forbidden'))
);
--> statement-breakpoint
ALTER TABLE "org_secret_policies" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "org_isolation" ON "org_secret_policies" AS PERMISSIVE FOR ALL TO public USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "org_secret_policies" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "org_secret_policies" TO agentdesk_app;--> statement-breakpoint

-- 1. The global template catalog (no org_id, no RLS).
INSERT INTO role_template_permissions (template_id, permission, condition)
SELECT t.id, v.permission, 'any'
FROM role_templates t
JOIN (VALUES ('owner', 'secret-policy:read'), ('admin', 'secret-policy:read'), ('owner', 'secret-policy:update')) AS v(key, permission)
  ON v.key = t.key
ON CONFLICT DO NOTHING;--> statement-breakpoint

-- 2. The built-in copies in every existing org. role_permissions is a forced-RLS org table, so the org is set
--    transaction-locally for each org before its insert (same shape as 0075); non-uuid ids are skipped.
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
    SELECT r.org_id, r.id, v.permission, 'any'
    FROM roles r
    JOIN (VALUES ('owner', 'secret-policy:read'), ('admin', 'secret-policy:read'), ('owner', 'secret-policy:update')) AS v(key, permission)
      ON v.key = r.key
    WHERE r.org_id = org.id::uuid
      AND r.built_in
    ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END
$$;
