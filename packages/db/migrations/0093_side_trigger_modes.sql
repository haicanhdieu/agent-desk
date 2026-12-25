ALTER TABLE "projects" DROP CONSTRAINT "projects_one_trigger_per_connection_check";--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "board_chosen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "code_chosen_at" timestamp with time zone;--> statement-breakpoint

-- Hand-written data migration, per org (FORCE RLS binds the owner, as in 0065), in the one migration transaction.
-- Until now one connection serving both sides of a Polling project was polled once, as the board. From now on the
-- repository side is polled from its own cursor: it starts where the board's is (the time only, not the etag), so no
-- comment is missed, and a comment already read is deduped. A code cursor left from an earlier setup starts over.
-- The previous code reads only the board's cursor for these projects, so it runs on this schema.
DO $$
DECLARE
  org record;
BEGIN
  -- The orgs come from `organization`: under forced row-level security no tenant table lists them.
  FOR org IN
    SELECT id FROM organization
    WHERE id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ORDER BY id
  LOOP
    PERFORM set_config('app.org_id', org.id, true);
    INSERT INTO poll_cursors (project_id, org_id, side, since)
    SELECT p.id, p.org_id, 'code', c.since
    FROM projects p
    JOIN poll_cursors c ON c.project_id = p.id AND c.side = 'board'
    WHERE p.org_id = org.id::uuid
      AND p.code_connection_id = p.board_connection_id
      AND p.trigger_mode = 'polling'
      AND p.code_trigger_mode = 'polling'
    ON CONFLICT (project_id, side) DO UPDATE
    SET since = excluded.since, etag = NULL, last_polled_at = NULL, last_error = NULL, failures = 0,
        next_poll_at = NULL, paused_reason = NULL;
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END
$$;
