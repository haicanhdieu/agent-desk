-- Hand-written parts: runs_runner_id_runners_id_fk is NOT VALID (validated in the follow-up release); FORCE RLS and the
-- app grants (same as agents); the rollout trigger below. The data backfill is 0082.
CREATE TABLE "runners" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"size" jsonb,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runners_name_check" CHECK (char_length("runners"."name") between 1 and 64),
	CONSTRAINT "runners_description_check" CHECK ("runners"."description" is null or char_length("runners"."description") <= 200),
	CONSTRAINT "runners_size_check" CHECK ("runners"."size" is null or (jsonb_typeof("runners"."size") = 'object'
        and "runners"."size" ?& array['cpuMillicores','memoryMiB']
        and "runners"."size" - array['cpuMillicores','memoryMiB'] = '{}'::jsonb
        and jsonb_typeof("runners"."size"->'cpuMillicores') = 'number'
        and jsonb_typeof("runners"."size"->'memoryMiB') = 'number'
        and ("runners"."size"->>'cpuMillicores')::numeric >= 1
        and ("runners"."size"->>'memoryMiB')::numeric >= 1))
);
--> statement-breakpoint
ALTER TABLE "runners" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "project_env_vars" DROP CONSTRAINT "project_env_vars_project_name_key";--> statement-breakpoint
ALTER TABLE "setup_script_versions" DROP CONSTRAINT "setup_script_versions_project_version_key";--> statement-breakpoint
ALTER TABLE "project_env_vars" ADD COLUMN "runner_id" uuid;--> statement-breakpoint
ALTER TABLE "rules" ADD COLUMN "runner_id" uuid;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "runner_id" uuid;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "runner_name" text;--> statement-breakpoint
ALTER TABLE "setup_script_versions" ADD COLUMN "runner_id" uuid;--> statement-breakpoint
ALTER TABLE "setup_tests" ADD COLUMN "runner_id" uuid;--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runners_org_idx" ON "runners" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "runners_project_name_lower_key" ON "runners" USING btree ("project_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "runners_project_default_key" ON "runners" USING btree ("project_id") WHERE "runners"."is_default";--> statement-breakpoint
ALTER TABLE "project_env_vars" ADD CONSTRAINT "project_env_vars_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rules" ADD CONSTRAINT "rules_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "setup_script_versions" ADD CONSTRAINT "setup_script_versions_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "setup_tests" ADD CONSTRAINT "setup_tests_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_env_vars_runner_kind_name_idx" ON "project_env_vars" USING btree ("runner_id","kind","name" COLLATE "C");--> statement-breakpoint
CREATE INDEX "rules_runner_idx" ON "rules" USING btree ("runner_id");--> statement-breakpoint
CREATE INDEX "runs_runner_idx" ON "runs" USING btree ("runner_id");--> statement-breakpoint
CREATE INDEX "setup_tests_runner_created_idx" ON "setup_tests" USING btree ("runner_id","created_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "project_env_vars" ADD CONSTRAINT "project_env_vars_runner_name_key" UNIQUE("runner_id","name");--> statement-breakpoint
ALTER TABLE "setup_script_versions" ADD CONSTRAINT "setup_script_versions_runner_version_key" UNIQUE("runner_id","version");--> statement-breakpoint
CREATE POLICY "org_isolation" ON "runners" AS PERMISSIVE FOR ALL TO public USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
-- FORCE RLS binds the owner too.
ALTER TABLE "runners" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "runners" TO agentdesk_app;--> statement-breakpoint
-- Rollout: the previous app version still inserts rows without a runner. A null runner_id becomes the project's default
-- runner, if it has one. SECURITY INVOKER: the lookup runs under the caller's RLS, so it never sees another org's runner.
CREATE FUNCTION "set_default_runner_id"() RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.runner_id IS NULL THEN
    SELECT r.id INTO NEW.runner_id FROM runners r WHERE r.project_id = NEW.project_id AND r.is_default LIMIT 1;
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "project_env_vars_default_runner" BEFORE INSERT ON "project_env_vars" FOR EACH ROW EXECUTE FUNCTION "set_default_runner_id"();--> statement-breakpoint
CREATE TRIGGER "setup_script_versions_default_runner" BEFORE INSERT ON "setup_script_versions" FOR EACH ROW EXECUTE FUNCTION "set_default_runner_id"();--> statement-breakpoint
CREATE TRIGGER "setup_tests_default_runner" BEFORE INSERT ON "setup_tests" FOR EACH ROW EXECUTE FUNCTION "set_default_runner_id"();
