ALTER TABLE "connections" ADD COLUMN "webhook_configured_at" timestamp with time zone;--> statement-breakpoint

-- Existing registered webhooks are ready; every other connection starts not ready. webhook_targets stays, now unused.
-- Per org (FORCE RLS binds the owner, as in 0065/0068), in the one migration transaction. Idempotent: only null flags are set.
DO $$
DECLARE
  org record;
BEGIN
  FOR org IN SELECT id::text AS id FROM organization LOOP
    PERFORM set_config('app.org_id', org.id, true);
    UPDATE connections c SET webhook_configured_at = now()
      WHERE c.webhook_configured_at IS NULL
        AND EXISTS (SELECT 1 FROM webhook_targets t WHERE t.connection_id = c.id AND t.status = 'registered');
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END $$;
