ALTER TABLE "connections" ADD COLUMN "webhook_configured_at" timestamp with time zone;--> statement-breakpoint

-- Existing registered webhooks, and connections whose project already received a webhook delivery, are ready; every other connection starts not ready. webhook_targets stays, now unused.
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
    -- A hand-made hook that works today: the connection's project already received a webhook delivery on that side.
    UPDATE connections c SET webhook_configured_at = now()
      WHERE c.webhook_configured_at IS NULL
        AND EXISTS (
          SELECT 1 FROM inbound_events e JOIN projects p ON p.id = e.project_id
          WHERE e.channel = 'webhook'
            AND e.provider = c.provider
            AND ((p.code_connection_id = c.id AND e.side = 'code')
              OR (p.board_connection_id = c.id AND e.side IS DISTINCT FROM 'code'))
        );
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END $$;
