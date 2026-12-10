ALTER TABLE "connections" DROP CONSTRAINT "connections_org_provider_external_id_key";--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "code_connection_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "board_connection_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "owner_project_id" uuid;--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connections_owner_project_id_projects_id_fk" FOREIGN KEY ("owner_project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "connections_owner_project_idx" ON "connections" USING btree ("owner_project_id");--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connections_org_owner_provider_external_id_key" UNIQUE("org_id","owner_project_id","provider","external_id");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_code_side_check" CHECK (("projects"."code_connection_id" is null) = ("projects"."repo_path" = ''));--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_board_side_check" CHECK (("projects"."board_connection_id" is null) = ("projects"."board_path" = ''));--> statement-breakpoint

-- Hand-written. Blocks a new owner-null connection (SQLSTATE 23514) while a legacy owner-null row can still be updated
-- until the bootstrap copy step ends. A table check cannot do this: even NOT VALID, Postgres enforces it on UPDATE.
-- 0067 sets NOT NULL and drops the trigger. No UPDATE trigger on purpose.
CREATE OR REPLACE FUNCTION connections_require_owner() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.owner_project_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'a connection needs an owner project';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER connections_require_owner_trigger BEFORE INSERT ON "connections"
FOR EACH ROW EXECUTE FUNCTION connections_require_owner();--> statement-breakpoint

-- Hand-written. A project may now have no board, so the default board path (0055) is only copied from the repo path
-- when a board connection is set; with a null board side board_path stays '' (projects_board_side_check).
CREATE OR REPLACE FUNCTION projects_default_board_path() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.board_path = '' AND NEW.board_connection_id IS NOT NULL THEN
    NEW.board_path := NEW.repo_path;
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

-- Hand-written data migration, per org (FORCE RLS binds the owner, as in 0063), in the one migration transaction.
-- A connection referenced (code or board) by exactly one project gets that project as owner. A connection shared by
-- several projects, or used by none, stays owner-null: the api bootstrap copy step handles it. Idempotent: only
-- owner-null rows are touched.
DO $$
DECLARE
  org record;
BEGIN
  FOR org IN SELECT DISTINCT org_id::text AS id FROM connections WHERE owner_project_id IS NULL
  LOOP
    PERFORM set_config('app.org_id', org.id, true);
    UPDATE connections c
    SET owner_project_id = r.project_id
    FROM (
      SELECT refs.connection_id, min(refs.project_id::text)::uuid AS project_id
      FROM (
        SELECT code_connection_id AS connection_id, id AS project_id FROM projects
        WHERE org_id = org.id::uuid AND code_connection_id IS NOT NULL
        UNION
        SELECT board_connection_id, id FROM projects
        WHERE org_id = org.id::uuid AND board_connection_id IS NOT NULL
      ) refs
      GROUP BY refs.connection_id
      HAVING count(DISTINCT refs.project_id) = 1
    ) r
    WHERE c.id = r.connection_id AND c.org_id = org.id::uuid AND c.owner_project_id IS NULL;
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END
$$;