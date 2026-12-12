import type { Logger } from 'pino';
import { platformAdmins, platformAuditLog, type Db } from '@agentdesk/db';
import { sql } from 'drizzle-orm';

/** Fixed key of the Postgres advisory lock that makes two replicas starting together write each row once. */
const ADVISORY_LOCK_KEY = 4582200459;

export interface PlatformAdminAuditSeedResult {
  audited: number;
}

/**
 * Platform admins can be seeded by hand in SQL (no API call, no audit row). At boot, writes a `platform_admin.granted`
 * row, with no actor, for every platform admin that has no audit row about it. Runs before the API listens, in one
 * transaction under an advisory lock, so a repeat or a second replica writes nothing.
 */
export async function runPlatformAdminAuditSeed(d: { db: Db; log: Logger }): Promise<PlatformAdminAuditSeedResult> {
  const audited = await d.db.orm.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${ADVISORY_LOCK_KEY})`);
    const missing = await tx
      .select({ id: platformAdmins.id, email: platformAdmins.email })
      .from(platformAdmins)
      .where(
        sql`not exists (select 1 from ${platformAuditLog} where ${platformAuditLog.targetType} = 'platform_admin' and ${platformAuditLog.targetId} = ${platformAdmins.id}::text)`,
      );
    if (missing.length === 0) return 0;
    await tx.insert(platformAuditLog).values(
      missing.map((a) => ({
        actorUserId: null,
        action: 'platform_admin.granted',
        targetType: 'platform_admin',
        targetId: a.id,
        payload: { email: a.email, source: 'boot-seed' },
      })),
    );
    return missing.length;
  });
  if (audited > 0) d.log.info({ audited }, 'platform admins without an audit row now have one');
  return { audited };
}
