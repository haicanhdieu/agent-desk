ALTER TABLE "runs" DROP CONSTRAINT "runs_failure_code_check";--> statement-breakpoint
-- Hand-written: NOT VALID then VALIDATE. The migrator runs in one transaction and the DROP above holds its lock to commit, so the scan still runs under that lock; the split is harmless and keeps the statements separate.
ALTER TABLE "runs" ADD CONSTRAINT "runs_failure_code_check" CHECK ("runs"."failure_code" in ('no_credential', 'run_exceeds_allocation')) NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" VALIDATE CONSTRAINT "runs_failure_code_check";
