ALTER TABLE "projects" ADD CONSTRAINT "projects_idle_end_check" CHECK ("projects"."idle_end_seconds" between 30 and 600) NOT VALID;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_kept_done_check" CHECK ("projects"."kept_done_sessions_max" >= 0) NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_session_extensions_check" CHECK ("runs"."session_extensions_used" between 0 and 2) NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_pause_reason_check" CHECK ("runs"."pause_reason" in ('idle_timeout','pod_lost','agent_crashed','stopped','time_limit')) NOT VALID;--> statement-breakpoint
ALTER TABLE "projects" VALIDATE CONSTRAINT "projects_idle_end_check";--> statement-breakpoint
ALTER TABLE "projects" VALIDATE CONSTRAINT "projects_kept_done_check";--> statement-breakpoint
ALTER TABLE "runs" VALIDATE CONSTRAINT "runs_session_extensions_check";--> statement-breakpoint
ALTER TABLE "runs" VALIDATE CONSTRAINT "runs_pause_reason_check";
