CREATE TABLE "linked_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
	"external_id" text NOT NULL,
	"login" text NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "linked_accounts_provider_external_id_key" UNIQUE("provider","external_id")
);
--> statement-breakpoint
ALTER TABLE "linked_accounts" ADD CONSTRAINT "linked_accounts_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "linked_accounts_user_provider_idx" ON "linked_accounts" USING btree ("user_id","provider");--> statement-breakpoint
-- Hand-written below: grants and the backfill. Runs as agentdesk_owner. Like the better-auth tables, linked_accounts has
-- no org_id and no RLS; the app role gets SELECT, INSERT and DELETE only (rows are never edited).
GRANT SELECT, INSERT, DELETE ON "linked_accounts" TO agentdesk_app;--> statement-breakpoint
-- Backfill: every GitHub or fake sign-in account becomes one linked account (login = the user's handle). An account
-- (provider_id, account_id) held by two users is ambiguous and skipped, so it is never linked to the wrong person
-- (fail closed, as the run owner backfill 0027 does). Idempotent.
INSERT INTO "linked_accounts" ("user_id", "provider", "external_id", "login")
SELECT a.user_id, a.provider_id, a.account_id, u.handle
FROM "account" a
JOIN "user" u ON u.id = a.user_id
WHERE a.provider_id IN ('github', 'fake')
  AND (
    SELECT count(DISTINCT a2.user_id) FROM "account" a2
    WHERE a2.provider_id = a.provider_id AND a2.account_id = a.account_id
  ) = 1
ON CONFLICT ("provider", "external_id") DO NOTHING;
