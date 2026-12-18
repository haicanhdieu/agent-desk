-- Hand-written parts: rules_trigger_config_check and runs_trigger_config_check are NOT VALID (old rows keep a null
-- trigger_config until 0080; validated in the follow-up release). No data change here: the backfill is 0080.
ALTER TABLE "runs" DROP CONSTRAINT "runs_trigger_source_check";--> statement-breakpoint
ALTER TABLE "rules" ALTER COLUMN "command" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "command" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "ticket_ref" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "ticket_kind" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "rules" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "rules" ADD COLUMN "trigger_type" text DEFAULT 'command' NOT NULL;--> statement-breakpoint
ALTER TABLE "rules" ADD COLUMN "trigger_config" jsonb;--> statement-breakpoint
ALTER TABLE "rules" ADD COLUMN "owner_user_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "rule_name" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "trigger_type" text DEFAULT 'command' NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "trigger_config" jsonb;--> statement-breakpoint
ALTER TABLE "rules" ADD CONSTRAINT "rules_owner_user_id_user_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "rules_project_name_lower_key" ON "rules" USING btree ("project_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "rules_project_trigger_command_key" ON "rules" USING btree ("project_id",("trigger_config"->>'command')) WHERE "rules"."trigger_type" = 'command';--> statement-breakpoint
CREATE INDEX "rules_owner_user_idx" ON "rules" USING btree ("owner_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "runs_rule_scheduled_for_key" ON "runs" USING btree ("rule_id",("trigger_config"->>'scheduledFor')) WHERE "runs"."trigger_type" = 'schedule' and "runs"."trigger_config" ? 'scheduledFor';--> statement-breakpoint
ALTER TABLE "rules" ADD CONSTRAINT "rules_trigger_type_check" CHECK ("rules"."trigger_type" in ('command','schedule'));--> statement-breakpoint
ALTER TABLE "rules" ADD CONSTRAINT "rules_trigger_config_check" CHECK ("rules"."trigger_config" is null or (jsonb_typeof("rules"."trigger_config") = 'object' and (
        ("rules"."trigger_type" = 'command'
          and "rules"."trigger_config" ?& array['command','target','labelFilter']
          and "rules"."trigger_config" - array['command','target','labelFilter'] = '{}'::jsonb
          and jsonb_typeof("rules"."trigger_config"->'command') = 'string'
          and "rules"."trigger_config"->>'target' in ('issue','pr','any')
          and jsonb_typeof("rules"."trigger_config"->'labelFilter') = 'array')
        or ("rules"."trigger_type" = 'schedule'
          and "rules"."trigger_config" ?& array['cron','timeZone']
          and "rules"."trigger_config" - array['cron','timeZone'] = '{}'::jsonb
          and jsonb_typeof("rules"."trigger_config"->'cron') = 'string'
          and jsonb_typeof("rules"."trigger_config"->'timeZone') = 'string')))) NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_ticket_check" CHECK (("runs"."ticket_ref" is null and "runs"."ticket_kind" is null and "runs"."trigger_source" in ('schedule','manual'))
        or ("runs"."ticket_ref" is not null and "runs"."ticket_kind" is not null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_trigger_type_check" CHECK ("runs"."trigger_type" in ('command','schedule'));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_trigger_config_check" CHECK ("runs"."trigger_config" is null or (jsonb_typeof("runs"."trigger_config") = 'object' and (
        ("runs"."trigger_type" = 'command'
          and "runs"."trigger_config" ? 'command'
          and "runs"."trigger_config" - array['command','args'] = '{}'::jsonb
          and jsonb_typeof("runs"."trigger_config"->'command') = 'string'
          and (not "runs"."trigger_config" ? 'args' or jsonb_typeof("runs"."trigger_config"->'args') = 'string'))
        or ("runs"."trigger_type" = 'schedule'
          and "runs"."trigger_config" ?& array['cron','timeZone']
          and "runs"."trigger_config" - array['cron','timeZone','scheduledFor'] = '{}'::jsonb
          and jsonb_typeof("runs"."trigger_config"->'cron') = 'string'
          and jsonb_typeof("runs"."trigger_config"->'timeZone') = 'string'
          and (not "runs"."trigger_config" ? 'scheduledFor'
            or (jsonb_typeof("runs"."trigger_config"->'scheduledFor') = 'string'
              and "runs"."trigger_config"->>'scheduledFor' ~ '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$')))))) NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_trigger_source_check" CHECK ("runs"."trigger_source" in ('webhook','polling','manual','schedule')) NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" VALIDATE CONSTRAINT "runs_trigger_source_check";--> statement-breakpoint
-- Hand-written: the ticket check scans existing rows (all have both ticket columns), so validate it here.
ALTER TABLE "runs" VALIDATE CONSTRAINT "runs_ticket_check";
