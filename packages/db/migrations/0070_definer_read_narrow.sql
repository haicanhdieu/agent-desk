-- Hand-written: the owner role's definer_read policies (0001) matched every row of connections, projects and runs, so
-- any session on the owner role read all tenants. Each policy now matches only while one named definer function runs:
-- the function sets the transaction-local setting agentdesk.definer_fn to its own name for the one statement that
-- reads and clears it afterwards. With no setting the owner sees nothing outside its org context. The runs sweep is
-- further limited to the rows it returns (queued, no workflow). Same hardening as before: SECURITY DEFINER owned by
-- agentdesk_owner, pinned search_path, no PUBLIC execute, app role only (the app role is not bound by these policies).

DROP POLICY "definer_read" ON "connections";--> statement-breakpoint
DROP POLICY "definer_read" ON "projects";--> statement-breakpoint
DROP POLICY "definer_read" ON "runs";--> statement-breakpoint

CREATE POLICY "definer_resolve_project" ON "connections" AS PERMISSIVE FOR SELECT TO agentdesk_owner
  USING (nullif(current_setting('agentdesk.definer_fn', true), '') = 'resolve_project');--> statement-breakpoint
CREATE POLICY "definer_resolve_project" ON "projects" AS PERMISSIVE FOR SELECT TO agentdesk_owner
  USING (nullif(current_setting('agentdesk.definer_fn', true), '') = 'resolve_project');--> statement-breakpoint
CREATE POLICY "definer_platform_stats" ON "projects" AS PERMISSIVE FOR SELECT TO agentdesk_owner
  USING (nullif(current_setting('agentdesk.definer_fn', true), '') = 'platform_org_stats');--> statement-breakpoint
CREATE POLICY "definer_platform_stats" ON "runs" AS PERMISSIVE FOR SELECT TO agentdesk_owner
  USING (nullif(current_setting('agentdesk.definer_fn', true), '') = 'platform_org_stats');--> statement-breakpoint
CREATE POLICY "definer_queued_sweep" ON "runs" AS PERMISSIVE FOR SELECT TO agentdesk_owner
  USING (nullif(current_setting('agentdesk.definer_fn', true), '') = 'queued_runs_without_workflow'
    AND status = 'queued' AND workflow_id IS NULL);--> statement-breakpoint

CREATE OR REPLACE FUNCTION resolve_project(p_provider text, p_external_id text, p_path text, p_side text)
RETURNS TABLE (org_id uuid, project_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM set_config('agentdesk.definer_fn', 'resolve_project', true);
  RETURN QUERY
  SELECT p.org_id, p.id
  FROM projects p
  JOIN connections c ON c.org_id = p.org_id
    AND c.owner_project_id = p.id
    AND c.id = CASE p_side WHEN 'board' THEN p.board_connection_id WHEN 'code' THEN p.code_connection_id END
  WHERE c.provider = p_provider
    AND c.external_id = p_external_id
    AND CASE p_side WHEN 'board' THEN p.board_path WHEN 'code' THEN p.repo_path END = p_path
  ORDER BY p.created_at, p.id;
  PERFORM set_config('agentdesk.definer_fn', '', true);
END;
$$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION queued_runs_without_workflow(p_older_than_seconds integer)
RETURNS TABLE (org_id uuid, run_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM set_config('agentdesk.definer_fn', 'queued_runs_without_workflow', true);
  RETURN QUERY
  SELECT r.org_id, r.id
  FROM runs r
  WHERE r.status = 'queued' AND r.workflow_id IS NULL
    AND r.queued_at < now() - make_interval(secs => p_older_than_seconds);
  PERFORM set_config('agentdesk.definer_fn', '', true);
END;
$$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION platform_org_stats(p_org_ids uuid[])
RETURNS TABLE (org_id uuid, project_count integer, last_activity_at timestamptz, owner_user_id text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF coalesce(cardinality(p_org_ids), 0) > 100 THEN
    RAISE EXCEPTION 'platform_org_stats accepts at most 100 org ids';
  END IF;
  PERFORM set_config('agentdesk.definer_fn', 'platform_org_stats', true);
  RETURN QUERY
  SELECT o.id::uuid,
    (SELECT count(*)::integer FROM projects p WHERE p.org_id = o.id::uuid),
    (SELECT max(r.queued_at) FROM runs r WHERE r.org_id = o.id::uuid),
    (SELECT ra.user_id
       FROM role_assignments ra
       JOIN roles ro ON ro.org_id = ra.org_id AND ro.id = ra.role_id
      WHERE ra.org_id = o.id::uuid AND ra.scope_type = 'org' AND ro.key = 'owner'
      ORDER BY ra.granted_at ASC, ra.id ASC
      LIMIT 1)
  FROM organization o
  WHERE o.id = ANY (p_org_ids::text[]);
  PERFORM set_config('agentdesk.definer_fn', '', true);
END;
$$;--> statement-breakpoint

ALTER FUNCTION resolve_project(text, text, text, text) OWNER TO agentdesk_owner;--> statement-breakpoint
ALTER FUNCTION queued_runs_without_workflow(integer) OWNER TO agentdesk_owner;--> statement-breakpoint
ALTER FUNCTION platform_org_stats(uuid[]) OWNER TO agentdesk_owner;--> statement-breakpoint
REVOKE ALL ON FUNCTION resolve_project(text, text, text, text) FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION queued_runs_without_workflow(integer) FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION platform_org_stats(uuid[]) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION resolve_project(text, text, text, text) TO agentdesk_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION queued_runs_without_workflow(integer) TO agentdesk_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION platform_org_stats(uuid[]) TO agentdesk_app;
