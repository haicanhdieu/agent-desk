ALTER TABLE "projects" ADD COLUMN "board_path" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "ticket_side" text DEFAULT 'board' NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "change_request_url" text;--> statement-breakpoint
CREATE INDEX "projects_board_connection_path_idx" ON "projects" USING btree ("board_connection_id","board_path");--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_ticket_side_check" CHECK ("runs"."ticket_side" in ('board','code'));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_change_request_url_check" CHECK ("runs"."change_request_url" like 'https://%');--> statement-breakpoint

-- Hand-written. A project's board path starts as its repo path, so a project created before this migration keeps
-- resolving by the same string. Inserts that name no board path (older code, raw SQL) get the repo path from the
-- trigger below; the column default '' only exists so those inserts still type-check and run.
CREATE FUNCTION projects_default_board_path() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.board_path = '' THEN
    NEW.board_path := NEW.repo_path;
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER projects_default_board_path BEFORE INSERT ON projects
  FOR EACH ROW EXECUTE FUNCTION projects_default_board_path();--> statement-breakpoint

-- Hand-written data migration, per org (FORCE RLS binds the owner), in the one migration transaction. Provider refs
-- are now given as the provider writes them: GitHub and fake refs become '#N'. runs.ticket_ref, each element of
-- runs.linked_issue_refs and inbound_events.ticket_ref that is a plain positive integer are rewritten, only on rows whose
-- provider is github or fake (a run's provider is its project's board connection, as in 0027). ticket_number is left
-- alone. Idempotent: '#N' no longer matches. Deliveries with no org are not reachable under RLS and are left as they are.
DO $$
DECLARE
  org record;
BEGIN
  FOR org IN
    SELECT id FROM organization
    WHERE id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ORDER BY id
  LOOP
    PERFORM set_config('app.org_id', org.id, true);
    UPDATE projects SET board_path = repo_path WHERE org_id = org.id::uuid AND board_path = '';
    UPDATE runs r
    SET ticket_ref = CASE WHEN r.ticket_ref ~ '^[1-9][0-9]*$' THEN '#' || r.ticket_ref ELSE r.ticket_ref END,
        linked_issue_refs = ARRAY(
          SELECT CASE WHEN u.e ~ '^[1-9][0-9]*$' THEN '#' || u.e ELSE u.e END
          FROM unnest(r.linked_issue_refs) WITH ORDINALITY AS u(e, ord)
          ORDER BY u.ord
        )
    FROM projects p
    JOIN connections c ON c.id = p.board_connection_id
    WHERE r.org_id = org.id::uuid
      AND p.id = r.project_id
      AND c.provider IN ('github', 'fake')
      AND (
        r.ticket_ref ~ '^[1-9][0-9]*$'
        OR EXISTS (SELECT 1 FROM unnest(r.linked_issue_refs) AS x(e) WHERE x.e ~ '^[1-9][0-9]*$')
      );
    UPDATE inbound_events
    SET ticket_ref = '#' || ticket_ref
    WHERE org_id = org.id::uuid AND provider IN ('github', 'fake') AND ticket_ref ~ '^[1-9][0-9]*$';
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END
$$;--> statement-breakpoint

-- Hand-written: resolve_project takes the side of the project the path belongs to. 'board' joins board_connection_id
-- and board_path, 'code' joins code_connection_id and repo_path; any other side matches nothing. The connection must
-- belong to the project's org (0003, 0045). Same hardening as 0045: SECURITY DEFINER owned by agentdesk_owner, pinned
-- search_path, no PUBLIC execute, app role only. The 3-argument function is dropped.
DROP FUNCTION resolve_project(text, text, text);--> statement-breakpoint
CREATE FUNCTION resolve_project(p_provider text, p_external_id text, p_path text, p_side text)
RETURNS TABLE (org_id uuid, project_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p.org_id, p.id
  FROM projects p
  JOIN connections c ON c.org_id = p.org_id
    AND c.id = CASE p_side WHEN 'board' THEN p.board_connection_id WHEN 'code' THEN p.code_connection_id END
  WHERE c.provider = p_provider
    AND c.external_id = p_external_id
    AND CASE p_side WHEN 'board' THEN p.board_path WHEN 'code' THEN p.repo_path END = p_path
  ORDER BY p.created_at, p.id;
$$;--> statement-breakpoint
ALTER FUNCTION resolve_project(text, text, text, text) OWNER TO agentdesk_owner;--> statement-breakpoint
REVOKE ALL ON FUNCTION resolve_project(text, text, text, text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION resolve_project(text, text, text, text) TO agentdesk_app;
