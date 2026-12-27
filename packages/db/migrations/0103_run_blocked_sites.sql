CREATE TABLE "run_blocked_sites" (
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"host" text NOT NULL,
	"kind" text NOT NULL,
	"first_blocked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_blocked_sites_pkey" PRIMARY KEY("run_id","host"),
	CONSTRAINT "run_blocked_sites_host_check" CHECK (char_length("run_blocked_sites"."host") between 1 and 253),
	CONSTRAINT "run_blocked_sites_kind_check" CHECK ("run_blocked_sites"."kind" in ('site','path'))
);
--> statement-breakpoint
ALTER TABLE "run_blocked_sites" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "blocked_site_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "run_blocked_sites" ADD CONSTRAINT "run_blocked_sites_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "run_blocked_sites_org_idx" ON "run_blocked_sites" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "run_blocked_sites_list_idx" ON "run_blocked_sites" USING btree ("run_id","first_blocked_at","host");--> statement-breakpoint
CREATE POLICY "org_isolation" ON "run_blocked_sites" AS PERMISSIVE FOR ALL TO public USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint
-- Hand-written parts: FORCE RLS binds the owner too; the app grants (same as the other org tables).
ALTER TABLE "run_blocked_sites" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "run_blocked_sites" TO agentdesk_app;
