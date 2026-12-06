CREATE TABLE "platform_prompt_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"purpose" text NOT NULL,
	"template" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text NOT NULL,
	CONSTRAINT "platform_prompt_templates_purpose_key" UNIQUE("purpose"),
	CONSTRAINT "platform_prompt_templates_purpose_check" CHECK ("platform_prompt_templates"."purpose" in ('ticket-execution'))
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "prompt_template" text;--> statement-breakpoint
-- Hand-written: a platform table (no org_id, no RLS, ADR-0048); the app role gets DML only.
GRANT SELECT, INSERT, UPDATE, DELETE ON "platform_prompt_templates" TO agentdesk_app;
