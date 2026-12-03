ALTER TABLE "runs" DROP CONSTRAINT "runs_failure_code_check";--> statement-breakpoint
-- Hand-written: NOT VALID then VALIDATE, so the check is added without holding a full-table lock while rows are scanned.
ALTER TABLE "runs" ADD CONSTRAINT "runs_failure_code_check" CHECK ("runs"."failure_code" in ('no_credential', 'run_exceeds_allocation')) NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" VALIDATE CONSTRAINT "runs_failure_code_check";
