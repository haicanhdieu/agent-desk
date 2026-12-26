-- Hand-written data migration for the new idle time range (30 to 600 s, default 300). Runs as agentdesk_owner, which
-- forced RLS binds, so app.org_id is set per org (as 0048 does). The old default 1800 becomes the new default, any other
-- value above 600 becomes 600, and 300 to 600 stays. Idempotent. Runs before 0096 adds the new range check.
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
    UPDATE projects SET idle_end_seconds = 300 WHERE org_id = org.id::uuid AND idle_end_seconds = 1800;
    UPDATE projects SET idle_end_seconds = 600 WHERE org_id = org.id::uuid AND idle_end_seconds > 600;
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END
$$;
