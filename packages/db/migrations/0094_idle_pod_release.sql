ALTER TABLE "projects" DROP CONSTRAINT "projects_idle_end_check";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "runs_pause_reason_check";--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "idle_end_seconds" SET DEFAULT 300;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "kept_done_sessions_max" integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "auto_requeue" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "idle_ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "session_extensions_used" integer DEFAULT 0 NOT NULL;
