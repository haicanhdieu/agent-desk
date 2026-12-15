CREATE TABLE "org_plugin_settings" (
	"org_id" uuid NOT NULL,
	"plugin_id" text NOT NULL,
	"enabled" boolean NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "org_plugin_settings_pkey" PRIMARY KEY("org_id","plugin_id"),
	CONSTRAINT "org_plugin_settings_plugin_id_check" CHECK ("org_plugin_settings"."plugin_id" ~ '^[a-z][a-z0-9-]{1,31}$')
);
--> statement-breakpoint
ALTER TABLE "org_plugin_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "platform_plugin_settings" (
	"plugin_id" text PRIMARY KEY NOT NULL,
	"enabled" boolean NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "platform_plugin_settings_plugin_id_check" CHECK ("platform_plugin_settings"."plugin_id" ~ '^[a-z][a-z0-9-]{1,31}$')
);
--> statement-breakpoint
CREATE POLICY "org_isolation" ON "org_plugin_settings" AS PERMISSIVE FOR ALL TO public USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
-- Hand-written: FORCE RLS binds the owner too; the app role gets DML only. platform_plugin_settings is a platform
-- table (no org_id, no RLS, like platform_login_methods).
ALTER TABLE "org_plugin_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "org_plugin_settings" TO agentdesk_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "platform_plugin_settings" TO agentdesk_app;
