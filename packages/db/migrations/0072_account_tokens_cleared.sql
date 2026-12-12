-- Hand-written: the sign-in hooks keep a provider's access, refresh and id tokens out of the account table, but rows
-- written before the hooks still hold them. Nothing reads them after sign-in, so they are cleared. No schema change.
UPDATE "account" SET "access_token" = NULL, "refresh_token" = NULL, "id_token" = NULL
WHERE "access_token" IS NOT NULL OR "refresh_token" IS NOT NULL OR "id_token" IS NOT NULL;
