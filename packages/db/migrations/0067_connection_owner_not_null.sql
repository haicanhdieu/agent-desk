-- Hand-written. Applied in a LATER release, after the api bootstrap copy step (apps/api) has given every connection
-- an owner on every deployment; it is therefore not in meta/_journal.json yet (a migration cannot wait for code).
-- When this is added to meta/_journal.json, its "when" MUST be greater than the "when" of 0068_run_repository:
-- drizzle skips a journal entry whose "when" is not above the last applied migration's, so a smaller one would never
-- run on a database that already applied 0068.
-- Fails loudly if any connection is still owner-null: SET NOT NULL raises not_null_violation (23502).
ALTER TABLE "connections" ALTER COLUMN "owner_project_id" SET NOT NULL;--> statement-breakpoint
DROP TRIGGER connections_require_owner_trigger ON "connections";--> statement-breakpoint
DROP FUNCTION connections_require_owner();
