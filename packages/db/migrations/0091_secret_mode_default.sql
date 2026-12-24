-- The previous app version keeps inserting secrets with no mode while the new one rolls out (expand, then contract):
-- without this the 0088 check would refuse them. A mode-less secret is delivered as before modes existed, as Exposed.
CREATE FUNCTION project_env_vars_default_mode() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.kind = 'secret' AND NEW.mode IS NULL THEN
    NEW.mode := 'exposed';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER project_env_vars_default_mode BEFORE INSERT ON "project_env_vars"
  FOR EACH ROW EXECUTE FUNCTION project_env_vars_default_mode();
