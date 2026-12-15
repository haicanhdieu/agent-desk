CREATE TABLE "platform_login_methods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plugin_id" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"config" jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "platform_login_methods_slug_key" UNIQUE("slug"),
	CONSTRAINT "platform_login_methods_slug_format_check" CHECK ("platform_login_methods"."slug" ~ '^[a-z][a-z0-9-]{1,31}$'),
	CONSTRAINT "platform_login_methods_slug_plugin_check" CHECK ("platform_login_methods"."slug" = "platform_login_methods"."plugin_id" or "platform_login_methods"."slug" like "platform_login_methods"."plugin_id" || '-%')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "platform_login_methods_name_lower_key" ON "platform_login_methods" USING btree (lower("name"));
--> statement-breakpoint
-- Hand-written: a platform table (no org_id, no RLS, like platform_admins); the app role gets DML only.
GRANT SELECT, INSERT, UPDATE, DELETE ON "platform_login_methods" TO agentdesk_app;
