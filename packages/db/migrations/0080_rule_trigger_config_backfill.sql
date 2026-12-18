-- Hand-written data migration (spawners): fill trigger_type and trigger_config on rules and runs from their old columns,
-- and name = command on rules. No schema change; the config checks stay NOT VALID (validated in the follow-up release).
-- Runs as agentdesk_owner. rules and runs force RLS, so app.org_id is set transaction-locally for each org.
-- Idempotent: every statement only selects rows whose trigger_config is still null, so a second run changes nothing and
-- a row that already has trigger_config (a schedule spawner, a ticketless run, anything the new version wrote) is never
-- touched. Rows without a command (no old shape to fill from) are skipped. Batched: 1000 rows per UPDATE, per org.
DO $$
DECLARE
  org record;
  changed integer;
  uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  FOR org IN
    SELECT id FROM organization WHERE id ~* uuid_re ORDER BY id
  LOOP
    PERFORM set_config('app.org_id', org.id, true);
    LOOP
      UPDATE rules SET
        trigger_type = 'command',
        trigger_config = jsonb_build_object('command', command, 'target', target, 'labelFilter', to_jsonb(label_filter)),
        name = COALESCE(name, command)
      WHERE org_id = org.id::uuid
        AND id IN (
          SELECT id FROM rules
          WHERE org_id = org.id::uuid AND trigger_config IS NULL AND command IS NOT NULL
          LIMIT 1000
        );
      GET DIAGNOSTICS changed = ROW_COUNT;
      EXIT WHEN changed = 0;
    END LOOP;
    LOOP
      UPDATE runs SET
        trigger_type = 'command',
        trigger_config = jsonb_build_object('command', command)
          || CASE WHEN args IS NOT NULL THEN jsonb_build_object('args', args) ELSE '{}'::jsonb END
      WHERE org_id = org.id::uuid
        AND id IN (
          SELECT id FROM runs
          WHERE org_id = org.id::uuid AND trigger_config IS NULL AND command IS NOT NULL
          LIMIT 1000
        );
      GET DIAGNOSTICS changed = ROW_COUNT;
      EXIT WHEN changed = 0;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END
$$;
