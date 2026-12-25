import type { Db } from '@agentdesk/db';
import { sql } from 'drizzle-orm';

/**
 * Runs `fn` while holding the database's lock named `key`, one holder at a time across every process. The lock ends
 * with its transaction, so a process that dies frees it. It guards state outside the database: `fn` gets no transaction.
 */
export function withAdvisoryLock<T>(db: Db, key: string, fn: () => Promise<T>): Promise<T> {
  return db.orm.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
    return fn();
  });
}
