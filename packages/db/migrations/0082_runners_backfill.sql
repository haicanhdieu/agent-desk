-- Hand-written data migration for named runners. Runs as agentdesk_owner, which forced RLS binds, so app.org_id is set
-- per org (as 0048 does). Per project, in id order:
--   1. a project with no runner gets one "Default" runner (is_default), sized from projects.runner_cpu_millicores and
--      runner_memory_mib, or null when either is null;
--   2. every env entry, setup script version and setup test of the project with a null runner_id gets the project's
--      default runner.
-- Idempotent: a project that already has a runner gets no second one, and only null runner_id values are filled.
-- Rules and runs are not touched (a null runner on a rule follows the default; old runs stay null). The old project
-- columns stay, unread by the new code.
DO $$
DECLARE
  org record;
  proj record;
  def_id uuid;
BEGIN
  FOR org IN
    SELECT id FROM organization
    WHERE id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ORDER BY id
  LOOP
    PERFORM set_config('app.org_id', org.id, true);
    FOR proj IN
      SELECT p.id, p.runner_cpu_millicores AS cpu, p.runner_memory_mib AS mem
      FROM projects p WHERE p.org_id = org.id::uuid ORDER BY p.id
    LOOP
      IF NOT EXISTS (SELECT 1 FROM runners r WHERE r.project_id = proj.id AND r.org_id = org.id::uuid) THEN
        INSERT INTO runners (org_id, project_id, name, is_default, size)
        VALUES (
          org.id::uuid, proj.id, 'Default', true,
          CASE WHEN proj.cpu IS NULL OR proj.mem IS NULL THEN NULL
               ELSE jsonb_build_object('cpuMillicores', proj.cpu, 'memoryMiB', proj.mem) END
        );
      END IF;
      SELECT r.id INTO def_id FROM runners r
      WHERE r.project_id = proj.id AND r.org_id = org.id::uuid AND r.is_default;
      IF def_id IS NOT NULL THEN
        UPDATE project_env_vars SET runner_id = def_id
        WHERE project_id = proj.id AND org_id = org.id::uuid AND runner_id IS NULL;
        UPDATE setup_script_versions SET runner_id = def_id
        WHERE project_id = proj.id AND org_id = org.id::uuid AND runner_id IS NULL;
        UPDATE setup_tests SET runner_id = def_id
        WHERE project_id = proj.id AND org_id = org.id::uuid AND runner_id IS NULL;
      END IF;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END
$$;
