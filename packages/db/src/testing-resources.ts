import type { Db } from './client';
import { resourceAllocations } from './schema/app';
import { platformOrgAllocations } from './schema/platform';
import { withOrg } from './withOrg';

/** Test only. A limit no test run reaches: 1000 cores and about 1 TiB. Never a production default. */
const AMPLE = { cpu: 1_000_000, memory: 1_000_000 } as const;
const DIMENSIONS = ['cpu', 'memory'] as const;

/**
 * Test only. Gives an org and its projects a limit row per dimension: ample (guaranteed 0, a very high maximum) by
 * default, or 0/0 with `ample: false`. Existing rows are kept, so re-running changes nothing.
 */
export async function seedAllocations(
  db: Db,
  opts: { orgId: string; projectIds: readonly string[]; ample?: boolean },
): Promise<void> {
  const ample = opts.ample ?? true;
  const limit = (dimension: (typeof DIMENSIONS)[number]) => ({
    dimension,
    guaranteed: 0,
    maximum: ample ? AMPLE[dimension] : 0,
  });
  await db.orm
    .insert(platformOrgAllocations)
    .values(DIMENSIONS.map((d) => ({ targetOrgId: opts.orgId, ...limit(d) })))
    .onConflictDoNothing();
  if (opts.projectIds.length === 0) return;
  await withOrg(db, opts.orgId, async (tx) => {
    await tx
      .insert(resourceAllocations)
      .values(
        opts.projectIds.flatMap((projectId) => DIMENSIONS.map((d) => ({ orgId: opts.orgId, projectId, ...limit(d) }))),
      )
      .onConflictDoNothing();
  });
}

/**
 * Test only. Sets the platform pool env values an api or worker test config needs, leaving a value already set
 * alone. Production has no default: an unset pool keeps every run waiting as `pool_unset`.
 */
export function ensurePool(env: Record<string, string | undefined>): void {
  env.RESOURCE_POOL_CPU_MILLICORES ??= String(AMPLE.cpu);
  env.RESOURCE_POOL_MEMORY_MIB ??= String(AMPLE.memory);
}
