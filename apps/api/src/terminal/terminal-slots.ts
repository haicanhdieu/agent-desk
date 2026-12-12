import { sql } from 'drizzle-orm';
import { withOrg, type Db } from '@agentdesk/db';

export interface SlotRequest {
  orgId: string;
  /** The gateway's `kind:id` key of the run or setup test. */
  targetKey: string;
  connId: string;
  userId: string;
  /** Sockets one target may hold at once, across every api process. */
  max: number;
  /** How long the slot counts without a renewal. */
  ttlMs: number;
}

/**
 * The open terminal sockets of a target, counted in Postgres so the cap holds across api processes. One row per open
 * socket (`terminal_leases`): deleted on close, and expired after its window unless renewed, so a crashed process stops
 * holding slots on its own. The count and the insert run in one transaction under a per-target advisory lock, so two
 * processes cannot both take the last slot. Every query goes through `withOrg`.
 */
export class TerminalSlots {
  constructor(private readonly db: Db) {}

  /** Takes a slot; false when the target already holds `max` live ones. */
  async acquire(req: SlotRequest): Promise<boolean> {
    return withOrg(this.db, req.orgId, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${req.orgId + ':' + req.targetKey}, 0))`);
      await tx.execute(sql`delete from terminal_leases where org_id = ${req.orgId} and expires_at <= now()`);
      const inserted = await tx.execute(sql`
        insert into terminal_leases (conn_id, org_id, target_key, user_id, expires_at)
        select ${req.connId}::uuid, ${req.orgId}::uuid, ${req.targetKey}, ${req.userId},
               now() + make_interval(secs => ${req.ttlMs / 1000})
         where (select count(*) from terminal_leases
                 where org_id = ${req.orgId} and target_key = ${req.targetKey} and expires_at > now()) < ${req.max}
        returning conn_id`);
      return inserted.rows.length === 1;
    });
  }

  async release(orgId: string, connId: string): Promise<void> {
    await withOrg(this.db, orgId, (tx) => tx.execute(sql`delete from terminal_leases where conn_id = ${connId}::uuid`));
  }

  /** Pushes the expiry of the given sockets forward (the heartbeat). */
  async renew(orgId: string, connIds: string[], ttlMs: number): Promise<void> {
    if (connIds.length === 0) return;
    await withOrg(this.db, orgId, (tx) =>
      tx.execute(sql`
        update terminal_leases set expires_at = now() + make_interval(secs => ${ttlMs / 1000})
         where conn_id = any(string_to_array(${connIds.join(',')}, ',')::uuid[])`),
    );
  }
}
