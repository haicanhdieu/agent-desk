-- Hand-written: resolve_project (0055) also requires the connection to be owned by the project it resolves, so a
-- webhook for one project's installation never reaches another project that still links the same org-level
-- connection. A project with a null side never matches on it (the join yields no connection). Same hardening as 0055:
-- SECURITY DEFINER owned by agentdesk_owner, pinned search_path, no PUBLIC execute, app role only.
CREATE OR REPLACE FUNCTION resolve_project(p_provider text, p_external_id text, p_path text, p_side text)
RETURNS TABLE (org_id uuid, project_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p.org_id, p.id
  FROM projects p
  JOIN connections c ON c.org_id = p.org_id
    AND c.owner_project_id = p.id
    AND c.id = CASE p_side WHEN 'board' THEN p.board_connection_id WHEN 'code' THEN p.code_connection_id END
  WHERE c.provider = p_provider
    AND c.external_id = p_external_id
    AND CASE p_side WHEN 'board' THEN p.board_path WHEN 'code' THEN p.repo_path END = p_path
  ORDER BY p.created_at, p.id;
$$;--> statement-breakpoint
ALTER FUNCTION resolve_project(text, text, text, text) OWNER TO agentdesk_owner;--> statement-breakpoint
REVOKE ALL ON FUNCTION resolve_project(text, text, text, text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION resolve_project(text, text, text, text) TO agentdesk_app;
