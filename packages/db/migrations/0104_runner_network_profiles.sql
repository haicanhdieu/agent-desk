CREATE TABLE "runner_network_profiles" (
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"runner_id" uuid NOT NULL,
	"profile_code" text NOT NULL,
	"level" text NOT NULL,
	"allowed_rules" text[] DEFAULT '{}'::text[] NOT NULL,
	"allow_package_managers" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runner_network_profiles_pkey" PRIMARY KEY("runner_id","profile_code"),
	CONSTRAINT "runner_network_profiles_profile_code_check" CHECK ("runner_network_profiles"."profile_code" in ('setup','agent')),
	CONSTRAINT "runner_network_profiles_level_check" CHECK ("runner_network_profiles"."level" in ('none','limited','full'))
);
--> statement-breakpoint
ALTER TABLE "runner_network_profiles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "runner_network_profiles" ADD CONSTRAINT "runner_network_profiles_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runner_network_profiles_org_idx" ON "runner_network_profiles" USING btree ("org_id");--> statement-breakpoint
CREATE POLICY "org_isolation" ON "runner_network_profiles" AS PERMISSIVE FOR ALL TO public USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint
-- Hand-written parts: FORCE RLS binds the owner too; the app grants (same as the other org tables).
ALTER TABLE "runner_network_profiles" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "runner_network_profiles" TO agentdesk_app;
