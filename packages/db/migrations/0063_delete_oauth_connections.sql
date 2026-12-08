-- Hand-written data migration (provider-user mapping, ADR 0050): account linking and every provider OAuth app are
-- removed, so the connections made through them (`config->>'method' = 'person'`) and the projects that use them
-- are deleted. Runs as agentdesk_owner. Sensitive: data delete. Token and app connections and their projects stay.
-- Projects go first (projects.*_connection_id has no cascade); a project delete cascades its runs and run data.
-- connections and projects are forced-RLS org tables, so the org is set transaction-locally for each org that owns
-- such a connection. No interpolation: the only literal is the fixed method name.
DO $$
DECLARE
  org record;
BEGIN
  FOR org IN
    SELECT DISTINCT org_id::text AS id FROM connections WHERE config->>'method' = 'person'
  LOOP
    PERFORM set_config('app.org_id', org.id, true);

    DELETE FROM projects
    WHERE org_id = org.id::uuid
      AND (code_connection_id IN (SELECT id FROM connections WHERE org_id = org.id::uuid AND config->>'method' = 'person')
        OR board_connection_id IN (SELECT id FROM connections WHERE org_id = org.id::uuid AND config->>'method' = 'person'));

    DELETE FROM connections WHERE org_id = org.id::uuid AND config->>'method' = 'person';
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END
$$;
