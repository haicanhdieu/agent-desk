ALTER TABLE "projects" DROP CONSTRAINT "projects_trigger_mode_check";--> statement-breakpoint
ALTER TABLE "projects" DROP CONSTRAINT "projects_code_trigger_mode_check";--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_trigger_mode_check" CHECK ("projects"."trigger_mode" in ('webhook','polling','none'));--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_code_trigger_mode_check" CHECK ("projects"."code_trigger_mode" in ('webhook','polling','none'));