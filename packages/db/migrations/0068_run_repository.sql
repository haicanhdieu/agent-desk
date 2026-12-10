ALTER TABLE "runs" ADD COLUMN "code_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "repo_path" text;--> statement-breakpoint

-- Hand-written data migration, per org (FORCE RLS binds the owner, as in 0065), in the one migration transaction.
-- A run that already started is stamped with its project's current code side, so a later resume can tell whether the
-- repository changed. A run that never started stays unstamped (null), and so has no check. Idempotent: only null
-- stamps are touched. There is no foreign key: the stamp is a record of the repository the run used, not a live link.
DO $$
DECLARE
  org record;
BEGIN
  FOR org IN SELECT DISTINCT org_id::text AS id FROM runs WHERE started_at IS NOT NULL AND code_connection_id IS NULL
  LOOP
    PERFORM set_config('app.org_id', org.id, true);
    UPDATE runs r
    SET code_connection_id = p.code_connection_id, repo_path = p.repo_path
    FROM projects p
    WHERE r.project_id = p.id
      AND r.org_id = org.id::uuid
      AND p.org_id = org.id::uuid
      AND r.started_at IS NOT NULL
      AND r.code_connection_id IS NULL
      AND p.code_connection_id IS NOT NULL;
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END
$$;
