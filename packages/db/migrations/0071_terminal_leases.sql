CREATE TABLE "terminal_leases" (
	"conn_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"target_key" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "terminal_leases" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "terminal_leases_org_target_idx" ON "terminal_leases" USING btree ("org_id","target_key");--> statement-breakpoint
CREATE POLICY "org_isolation" ON "terminal_leases" AS PERMISSIVE FOR ALL TO public USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
-- Hand-written: FORCE RLS binds the owner too; the app role gets DML only.
ALTER TABLE "terminal_leases" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "terminal_leases" TO agentdesk_app;
