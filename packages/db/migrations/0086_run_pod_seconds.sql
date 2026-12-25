ALTER TABLE "runs" ADD COLUMN "pod_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "pod_seconds" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "last_pod_seconds" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Runs from before pod time was recorded: a run with a pod up started it at started_at; a stopped or finished run had one pod, up until it paused or finished. This is approximate for a run resumed before this migration: its earlier pause is counted in Last run and the total.
UPDATE "runs" SET "pod_started_at" = "started_at" WHERE "status" IN ('starting', 'running', 'idle', 'done') AND "started_at" IS NOT NULL;--> statement-breakpoint
UPDATE "runs" SET "pod_seconds" = GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (COALESCE("paused_at", "finished_at") - "started_at"))))::integer, "last_pod_seconds" = GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (COALESCE("paused_at", "finished_at") - "started_at"))))::integer WHERE "status" NOT IN ('starting', 'running', 'idle', 'done') AND "started_at" IS NOT NULL AND COALESCE("paused_at", "finished_at") IS NOT NULL;
