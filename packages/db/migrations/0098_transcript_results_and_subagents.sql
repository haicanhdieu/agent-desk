-- Tool results and subagent threads in the saved transcript. Every column has a constant default or is nullable, and
-- the previous code neither reads nor writes them, so it runs on this schema.
ALTER TABLE "run_transcript_entries" ADD COLUMN "call_id" text;--> statement-breakpoint
ALTER TABLE "run_transcript_entries" ADD COLUMN "parent_call_id" text;--> statement-breakpoint
ALTER TABLE "run_transcript_entries" ADD COLUMN "failed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "run_transcript_entries" ADD COLUMN "format" text;--> statement-breakpoint
ALTER TABLE "run_transcript_entries" ADD COLUMN "more_lines" integer;--> statement-breakpoint
ALTER TABLE "run_transcript_entries" ADD COLUMN "note" text;--> statement-breakpoint
-- Partial: only subagent entries, so it is empty when it is built.
CREATE INDEX "run_transcript_entries_parent_idx" ON "run_transcript_entries" USING btree ("run_id","parent_call_id","seq") WHERE "run_transcript_entries"."parent_call_id" is not null;--> statement-breakpoint
-- Hand-written: NOT VALID then VALIDATE (same shape as 0076).
ALTER TABLE "run_transcript_entries" ADD CONSTRAINT "run_transcript_entries_format_check" CHECK ("run_transcript_entries"."format" in ('diff')) NOT VALID;--> statement-breakpoint
ALTER TABLE "run_transcript_entries" VALIDATE CONSTRAINT "run_transcript_entries_format_check";--> statement-breakpoint
ALTER TABLE "run_transcript_entries" DROP CONSTRAINT "run_transcript_entries_kind_check";--> statement-breakpoint
ALTER TABLE "run_transcript_entries" ADD CONSTRAINT "run_transcript_entries_kind_check" CHECK ("run_transcript_entries"."kind" in ('user','agent','tool','result','notice')) NOT VALID;--> statement-breakpoint
ALTER TABLE "run_transcript_entries" VALIDATE CONSTRAINT "run_transcript_entries_kind_check";
