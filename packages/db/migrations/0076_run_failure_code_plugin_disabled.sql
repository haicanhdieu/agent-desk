ALTER TABLE "runs" DROP CONSTRAINT "runs_failure_code_check";--> statement-breakpoint
-- Hand-written: NOT VALID then VALIDATE (same shape as 0054).
ALTER TABLE "runs" ADD CONSTRAINT "runs_failure_code_check" CHECK ("runs"."failure_code" in ('no_credential', 'run_exceeds_allocation', 'plugin_disabled')) NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" VALIDATE CONSTRAINT "runs_failure_code_check";
