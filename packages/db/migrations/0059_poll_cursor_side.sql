ALTER TABLE "poll_cursors" ADD COLUMN "side" text DEFAULT 'board' NOT NULL;--> statement-breakpoint
ALTER TABLE "poll_cursors" DROP CONSTRAINT "poll_cursors_pkey";--> statement-breakpoint
ALTER TABLE "poll_cursors" ADD CONSTRAINT "poll_cursors_pkey" PRIMARY KEY("project_id","side");--> statement-breakpoint
ALTER TABLE "poll_cursors" ADD CONSTRAINT "poll_cursors_side_check" CHECK ("poll_cursors"."side" in ('board','code'));
