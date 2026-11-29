-- Expand step, schema only: nullable columns, safe with the previous app live. CHECKs are added NOT VALID and validated in the same migration, so the validating scan still runs inside it.
ALTER TABLE "rules" ADD COLUMN "effort" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "effort" text;--> statement-breakpoint
ALTER TABLE "rules" ADD CONSTRAINT "rules_effort_check" CHECK ("rules"."effort" is null or char_length("rules"."effort") between 1 and 32) NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_effort_check" CHECK ("runs"."effort" is null or char_length("runs"."effort") between 1 and 32) NOT VALID;--> statement-breakpoint
ALTER TABLE "rules" VALIDATE CONSTRAINT "rules_effort_check";
--> statement-breakpoint
ALTER TABLE "runs" VALIDATE CONSTRAINT "runs_effort_check";
