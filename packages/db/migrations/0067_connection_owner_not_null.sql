-- Hand-written. Applied in a LATER release, after the api bootstrap copy step (apps/api) has given every connection
-- an owner on every deployment; it is therefore not in meta/_journal.json yet (a migration cannot wait for code).
-- Fails loudly if any connection is still owner-null: SET NOT NULL raises not_null_violation (23502).
ALTER TABLE "connections" ALTER COLUMN "owner_project_id" SET NOT NULL;--> statement-breakpoint
DROP TRIGGER connections_require_owner_trigger ON "connections";--> statement-breakpoint
DROP FUNCTION connections_require_owner();
