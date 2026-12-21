CREATE TABLE "pending_triggers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"inbound_event_id" uuid,
	"comment_id" text NOT NULL,
	"side" text NOT NULL,
	"ticket_ref" text NOT NULL,
	"ticket_kind" text,
	"command" text NOT NULL,
	"args" text,
	"author" text NOT NULL,
	"author_external_id" text,
	"comment_created_at" text NOT NULL,
	"channel" text NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"hold_until" timestamp with time zone,
	"run_id" uuid,
	"adopted_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pending_triggers_project_comment_key" UNIQUE("project_id","comment_id"),
	CONSTRAINT "pending_triggers_side_check" CHECK ("pending_triggers"."side" in ('board','code')),
	CONSTRAINT "pending_triggers_ticket_kind_check" CHECK ("pending_triggers"."ticket_kind" is null or "pending_triggers"."ticket_kind" in ('issue','pr')),
	CONSTRAINT "pending_triggers_channel_check" CHECK ("pending_triggers"."channel" in ('webhook','poll')),
	CONSTRAINT "pending_triggers_status_check" CHECK ("pending_triggers"."status" in ('waiting','refused','started','adopted')),
	CONSTRAINT "pending_triggers_reason_check" CHECK ("pending_triggers"."reason" is null or "pending_triggers"."reason" in ('ignored_owner_unlinked','ignored_owner_not_permitted')),
	CONSTRAINT "pending_triggers_reason_status_check" CHECK (("pending_triggers"."reason" is not null) = ("pending_triggers"."status" = 'refused')),
	CONSTRAINT "pending_triggers_waiting_hold_check" CHECK ("pending_triggers"."status" <> 'waiting' or "pending_triggers"."hold_until" is not null),
	CONSTRAINT "pending_triggers_comment_id_check" CHECK (char_length("pending_triggers"."comment_id") between 1 and 64)
);
--> statement-breakpoint
ALTER TABLE "pending_triggers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "run_comment_claims" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"comment_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_comment_claims_run_comment_key" UNIQUE("run_id","comment_id"),
	CONSTRAINT "run_comment_claims_comment_id_check" CHECK (char_length("run_comment_claims"."comment_id") between 1 and 64)
);
--> statement-breakpoint
ALTER TABLE "run_comment_claims" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pending_triggers" ADD CONSTRAINT "pending_triggers_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_triggers" ADD CONSTRAINT "pending_triggers_inbound_event_id_inbound_events_id_fk" FOREIGN KEY ("inbound_event_id") REFERENCES "public"."inbound_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_triggers" ADD CONSTRAINT "pending_triggers_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_triggers" ADD CONSTRAINT "pending_triggers_adopted_by_user_id_user_id_fk" FOREIGN KEY ("adopted_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_comment_claims" ADD CONSTRAINT "run_comment_claims_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_comment_claims" ADD CONSTRAINT "run_comment_claims_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pending_triggers_org_idx" ON "pending_triggers" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "pending_triggers_inbound_event_idx" ON "pending_triggers" USING btree ("inbound_event_id");--> statement-breakpoint
CREATE INDEX "pending_triggers_waiting_hold_idx" ON "pending_triggers" USING btree ("hold_until") WHERE "pending_triggers"."status" = 'waiting';--> statement-breakpoint
CREATE INDEX "run_comment_claims_project_comment_idx" ON "run_comment_claims" USING btree ("project_id","comment_id");--> statement-breakpoint
CREATE INDEX "run_comment_claims_org_idx" ON "run_comment_claims" USING btree ("org_id");--> statement-breakpoint
CREATE POLICY "org_isolation" ON "pending_triggers" AS PERMISSIVE FOR ALL TO public USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "run_comment_claims" AS PERMISSIVE FOR ALL TO public USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
-- Hand-written parts: FORCE RLS binds the owner too; the app grants (same as the other org tables); the sweep function.
ALTER TABLE "pending_triggers" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "run_comment_claims" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "pending_triggers" TO agentdesk_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "run_comment_claims" TO agentdesk_app;--> statement-breakpoint
-- Sweep: the owner role reads waiting pending triggers of every org only while waiting_pending_triggers() runs (the
-- same narrow definer policy as the queued runs sweep in 0070), and the function returns ids only.
CREATE POLICY "definer_waiting_triggers_sweep" ON "pending_triggers" AS PERMISSIVE FOR SELECT TO agentdesk_owner
  USING (nullif(current_setting('agentdesk.definer_fn', true), '') = 'waiting_pending_triggers'
    AND status = 'waiting');--> statement-breakpoint
CREATE FUNCTION waiting_pending_triggers()
RETURNS TABLE (org_id uuid, id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM set_config('agentdesk.definer_fn', 'waiting_pending_triggers', true);
  RETURN QUERY
  SELECT t.org_id, t.id
  FROM pending_triggers t
  WHERE t.status = 'waiting';
  PERFORM set_config('agentdesk.definer_fn', '', true);
END;
$$;--> statement-breakpoint
ALTER FUNCTION waiting_pending_triggers() OWNER TO agentdesk_owner;--> statement-breakpoint
REVOKE ALL ON FUNCTION waiting_pending_triggers() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION waiting_pending_triggers() TO agentdesk_app;
