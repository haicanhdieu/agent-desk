CREATE TABLE "run_activity" (
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"item_id" text NOT NULL,
	"text" text NOT NULL,
	"status" text NOT NULL,
	"source" text NOT NULL,
	"src_seq" bigint NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"rev" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_activity_pkey" PRIMARY KEY("run_id","kind","item_id"),
	CONSTRAINT "run_activity_kind_check" CHECK ("run_activity"."kind" in ('task','subagent','background','focus','action')),
	CONSTRAINT "run_activity_status_check" CHECK ("run_activity"."status" in ('running','completed','failed','cancelled')),
	CONSTRAINT "run_activity_source_check" CHECK ("run_activity"."source" in ('declared','delegated','observed')),
	CONSTRAINT "run_activity_item_id_check" CHECK ("run_activity"."item_id" ~ '^[A-Za-z0-9._:-]{1,128}$')
);
--> statement-breakpoint
ALTER TABLE "run_activity" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "run_activity_state" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"rev" bigint DEFAULT 0 NOT NULL,
	"capabilities" jsonb NOT NULL,
	"cap_reached" boolean DEFAULT false NOT NULL,
	"dropped" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "run_activity_state" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "run_activity" ADD CONSTRAINT "run_activity_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_activity_state" ADD CONSTRAINT "run_activity_state_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "run_activity_org_idx" ON "run_activity" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "run_activity_run_rev_idx" ON "run_activity" USING btree ("run_id","rev");--> statement-breakpoint
CREATE INDEX "run_activity_state_org_idx" ON "run_activity_state" USING btree ("org_id");--> statement-breakpoint
CREATE POLICY "org_isolation" ON "run_activity" AS PERMISSIVE FOR ALL TO public USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "run_activity_state" AS PERMISSIVE FOR ALL TO public USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
-- Hand-written: FORCE RLS binds the owner too; the app role gets the same grants as run_events (migration 0019).
ALTER TABLE "run_activity" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "run_activity_state" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "run_activity" TO agentdesk_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "run_activity_state" TO agentdesk_app;
