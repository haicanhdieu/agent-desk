ALTER TABLE "setup_tests" ADD COLUMN "agent_id" uuid;--> statement-breakpoint
ALTER TABLE "setup_tests" ADD COLUMN "agent_name" text;--> statement-breakpoint
ALTER TABLE "setup_tests" ADD COLUMN "agent_kind" text;--> statement-breakpoint
ALTER TABLE "setup_tests" ADD CONSTRAINT "setup_tests_agent_check" CHECK (num_nulls("setup_tests"."agent_id", "setup_tests"."agent_name", "setup_tests"."agent_kind") in (0, 3));