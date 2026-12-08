CREATE TABLE "webhook_targets" (
	"org_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"path" text NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"checked_at" timestamp with time zone,
	CONSTRAINT "webhook_targets_pkey" PRIMARY KEY("connection_id","path"),
	CONSTRAINT "webhook_targets_status_check" CHECK ("webhook_targets"."status" in ('registered','failed','skipped'))
);
--> statement-breakpoint
ALTER TABLE "webhook_targets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "trigger_mode" SET DEFAULT 'polling';--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "webhook_reason" text;--> statement-breakpoint
ALTER TABLE "inbound_events" ADD COLUMN "side" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "code_trigger_mode" text DEFAULT 'polling' NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "code_poll_interval_seconds" integer DEFAULT 600 NOT NULL;--> statement-breakpoint

-- Hand-written data migration, per org (FORCE RLS binds the owner), in the one migration transaction. Before this
-- migration one mode and one interval covered both sides, so every project's code side starts as a copy of its board
-- side. It runs before the CHECK constraints below, which the copy satisfies (same connection means same mode).
-- Idempotent. No webhook_targets rows are created: a registration is only recorded when one is attempted.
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
    UPDATE projects
    SET code_trigger_mode = trigger_mode, code_poll_interval_seconds = poll_interval_seconds
    WHERE org_id = org.id::uuid;
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END
$$;--> statement-breakpoint
ALTER TABLE "webhook_targets" ADD CONSTRAINT "webhook_targets_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "webhook_targets_org_idx" ON "webhook_targets" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "inbound_events" ADD CONSTRAINT "inbound_events_side_check" CHECK ("inbound_events"."side" in ('board','code'));--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_code_trigger_mode_check" CHECK ("projects"."code_trigger_mode" in ('webhook','polling'));--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_code_poll_interval_check" CHECK ("projects"."code_poll_interval_seconds" in (300,600,900,1800));--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_one_trigger_per_connection_check" CHECK ("projects"."code_connection_id" <> "projects"."board_connection_id" or "projects"."trigger_mode" = "projects"."code_trigger_mode");--> statement-breakpoint
CREATE POLICY "org_isolation" ON "webhook_targets" AS PERMISSIVE FOR ALL TO public USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
-- Hand-written: FORCE RLS binds the owner too; the app role gets DML only.
ALTER TABLE "webhook_targets" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "webhook_targets" TO agentdesk_app;
