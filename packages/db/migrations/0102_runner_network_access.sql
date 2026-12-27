ALTER TABLE "runners" ADD COLUMN "network_level" text DEFAULT 'full' NOT NULL;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "allowed_rules" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "allow_package_managers" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_network_level_check" CHECK ("runners"."network_level" in ('none','limited','full'));