import type pg from 'pg';

export interface TenantIsolationGap {
  table: string;
  problem: string;
}

/**
 * Walks the Postgres catalog: every ordinary table in `public` with an `org_id` column must have row level security
 * enabled and forced, and a policy named `org_isolation` that covers all commands. Returns the tables that do not.
 * Run it on a pool that can read the catalog (any role can).
 */
export async function findTenantIsolationGaps(pool: pg.Pool): Promise<TenantIsolationGap[]> {
  const r = await pool.query<{
    table: string;
    rls: boolean;
    forced: boolean;
    has_policy: boolean;
  }>(
    `select c.relname as "table", c.relrowsecurity as rls, c.relforcerowsecurity as forced,
            exists (select 1 from pg_policy p
                     where p.polrelid = c.oid and p.polname = 'org_isolation' and p.polcmd = '*') as has_policy
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p')
        and exists (select 1 from pg_attribute a
                     where a.attrelid = c.oid and a.attname = 'org_id' and a.attnum > 0 and not a.attisdropped)
      order by c.relname`,
  );
  const gaps: TenantIsolationGap[] = [];
  for (const t of r.rows) {
    if (!t.rls) gaps.push({ table: t.table, problem: 'row level security is off' });
    else if (!t.forced) gaps.push({ table: t.table, problem: 'FORCE ROW LEVEL SECURITY is off' });
    else if (!t.has_policy) gaps.push({ table: t.table, problem: 'no org_isolation policy for all commands' });
  }
  return gaps;
}
