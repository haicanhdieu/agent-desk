-- Hand-written order: the columns, then the backfill, then the checks (an existing secret has no mode yet, so the
-- check can only go on after the backfill). Every existing secret keeps today's behaviour: it is delivered as Exposed.
ALTER TABLE "project_env_vars" ADD COLUMN "mode" text;--> statement-breakpoint
ALTER TABLE "project_env_vars" ADD COLUMN "gateway" jsonb;--> statement-breakpoint
-- project_env_vars is a forced-RLS org table, so the org is set transaction-locally for each org before its update
-- (same shape as 0075); non-uuid ids are skipped.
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
    UPDATE "project_env_vars" SET "mode" = 'exposed' WHERE "org_id" = org.id::uuid AND "kind" = 'secret';
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END
$$;--> statement-breakpoint
ALTER TABLE "project_env_vars" ADD CONSTRAINT "project_env_vars_mode_check" CHECK (("project_env_vars"."kind" = 'plain' and "project_env_vars"."mode" is null) or ("project_env_vars"."kind" = 'secret' and coalesce("project_env_vars"."mode" in ('gateway','setup_only','exposed'), false)));--> statement-breakpoint
ALTER TABLE "project_env_vars" ADD CONSTRAINT "project_env_vars_gateway_check" CHECK (("project_env_vars"."gateway" is not null) = coalesce("project_env_vars"."mode" = 'gateway', false));
