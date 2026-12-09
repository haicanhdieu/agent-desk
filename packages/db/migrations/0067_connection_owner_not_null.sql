-- Hand-written. Applied in a LATER release, after the api bootstrap copy step (apps/api) has given every connection
-- an owner on every deployment; it is therefore not in meta/_journal.json yet (a migration cannot wait for code).
-- Fails loudly if any connection is still owner-null: VALIDATE raises check_violation (23514).
ALTER TABLE "connections" VALIDATE CONSTRAINT "connections_owner_set_check";--> statement-breakpoint
ALTER TABLE "connections" ALTER COLUMN "owner_project_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "connections" DROP CONSTRAINT "connections_owner_set_check";
