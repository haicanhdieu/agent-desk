-- Hand-written data migration (spawners): fill trigger_type and trigger_config on rules and runs from their old columns,
-- and name = command on rules. No schema change; the config checks stay NOT VALID (validated in the follow-up release).
-- Runs as agentdesk_owner. rules and runs force RLS, so app.org_id is set transaction-locally for each org.
-- Idempotent: every statement only changes rows whose trigger_config is still null, so a second run changes nothing and
-- a row that already has trigger_config (a schedule spawner, a ticketless run, anything the new version wrote) is never
-- touched. Rows without a command (no old shape to fill from) are skipped. Batched by keyset: 1000 ids per step, per org,
-- each step continuing after the last id of the one before, so a row left alone is never scanned twice.
-- The name is the command, except that rules of one project whose commands differ only in case (the old unique key was
-- case-sensitive, the new name key is not) get " (2)", " (3)" ... in created_at, id order.
DO $$
DECLARE
  org record;
  batch uuid[];
  last_id uuid;
  uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  FOR org IN
    SELECT id FROM organization WHERE id ~* uuid_re ORDER BY id
  LOOP
    PERFORM set_config('app.org_id', org.id, true);
    last_id := '00000000-0000-0000-0000-000000000000';
    LOOP
      SELECT COALESCE(array_agg(b.id ORDER BY b.id), '{}') INTO batch
      FROM (
        SELECT id FROM rules WHERE org_id = org.id::uuid AND id > last_id ORDER BY id LIMIT 1000
      ) b;
      EXIT WHEN cardinality(batch) = 0;
      UPDATE rules r SET
        trigger_type = 'command',
        trigger_config = jsonb_build_object('command', r.command, 'target', r.target, 'labelFilter', to_jsonb(r.label_filter)),
        name = COALESCE(
          r.name,
          CASE WHEN d.rn = 1 THEN r.command ELSE r.command || ' (' || d.rn || ')' END
        )
      FROM (
        SELECT id, row_number() OVER (PARTITION BY project_id, lower(command) ORDER BY created_at, id) AS rn
        FROM rules
        WHERE org_id = org.id::uuid
          AND command IS NOT NULL
          AND project_id IN (SELECT project_id FROM rules WHERE id = ANY(batch))
      ) d
      WHERE r.id = d.id
        AND r.id = ANY(batch)
        AND r.org_id = org.id::uuid
        AND r.trigger_config IS NULL
        AND r.command IS NOT NULL;
      last_id := batch[cardinality(batch)];
    END LOOP;
    last_id := '00000000-0000-0000-0000-000000000000';
    LOOP
      SELECT COALESCE(array_agg(b.id ORDER BY b.id), '{}') INTO batch
      FROM (
        SELECT id FROM runs WHERE org_id = org.id::uuid AND id > last_id ORDER BY id LIMIT 1000
      ) b;
      EXIT WHEN cardinality(batch) = 0;
      UPDATE runs SET
        trigger_type = 'command',
        trigger_config = jsonb_build_object('command', command)
          || CASE WHEN args IS NOT NULL THEN jsonb_build_object('args', args) ELSE '{}'::jsonb END
      WHERE org_id = org.id::uuid
        AND id = ANY(batch)
        AND trigger_config IS NULL
        AND command IS NOT NULL;
      last_id := batch[cardinality(batch)];
    END LOOP;
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END
$$;
