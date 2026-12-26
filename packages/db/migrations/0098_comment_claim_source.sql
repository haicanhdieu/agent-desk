ALTER TABLE "run_comment_claims" ADD COLUMN "source" text DEFAULT 'hook' NOT NULL;--> statement-breakpoint
ALTER TABLE "run_comment_claims" ADD COLUMN "awaits_broker" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "run_comment_claims" ADD CONSTRAINT "run_comment_claims_source_check" CHECK ("run_comment_claims"."source" in ('broker','hook'));--> statement-breakpoint
ALTER TABLE "run_comment_claims" ADD CONSTRAINT "run_comment_claims_awaits_broker_check" CHECK (not ("run_comment_claims"."source" = 'broker' and "run_comment_claims"."awaits_broker"));