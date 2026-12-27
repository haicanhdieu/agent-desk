CREATE TABLE "run_change_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"url" text NOT NULL,
	"ref" text NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_change_requests_project_url_key" UNIQUE("project_id","url"),
	CONSTRAINT "run_change_requests_url_check" CHECK ("run_change_requests"."url" like 'https://%' and char_length("run_change_requests"."url") <= 500),
	CONSTRAINT "run_change_requests_ref_check" CHECK (char_length("run_change_requests"."ref") between 1 and 64),
	CONSTRAINT "run_change_requests_source_check" CHECK ("run_change_requests"."source" in ('broker','hook'))
);
--> statement-breakpoint
ALTER TABLE "run_change_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "run_change_requests" ADD CONSTRAINT "run_change_requests_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_change_requests" ADD CONSTRAINT "run_change_requests_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "run_change_requests_run_idx" ON "run_change_requests" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "run_change_requests_org_idx" ON "run_change_requests" USING btree ("org_id");--> statement-breakpoint
CREATE POLICY "org_isolation" ON "run_change_requests" AS PERMISSIVE FOR ALL TO public USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint
-- Hand-written parts: FORCE RLS binds the owner too; the app grants (same as the other org tables).
ALTER TABLE "run_change_requests" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "run_change_requests" TO agentdesk_app;
