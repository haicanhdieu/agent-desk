-- Provider user mapping (ADR 0050): account linking is removed, so its table goes. Nothing is copied into
-- provider_user_mappings. Runs keep their owner (runs.owner_user_id references the user, not this table).
DROP TABLE "linked_accounts" CASCADE;
