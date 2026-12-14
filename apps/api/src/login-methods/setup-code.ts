import { randomBytes, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { platformLoginMethods, type Db } from '@agentdesk/db';
import type { SecretStore } from '@agentdesk/core';

/** The SecretStore name of the first-run setup code; its one key is `value`. */
export const SETUP_CODE_SECRET = 'platform-login-setup-code';

/**
 * Boot rule. No method row and no stored code: make one (32 random bytes, hex). No row and a stored code: keep it, so a
 * restart or a second replica never replaces it. A row exists: delete a stale code. The value is never logged.
 */
export async function ensureSetupCode(secrets: SecretStore, rowCount: number): Promise<void> {
  const existing = await secrets.get(SETUP_CODE_SECRET);
  if (rowCount > 0) {
    if (existing !== null) await secrets.delete(SETUP_CODE_SECRET);
    return;
  }
  if (existing !== null) return;
  await secrets.put(SETUP_CODE_SECRET, { value: randomBytes(32).toString('hex') });
}

/** Boot step: counts the method rows and applies `ensureSetupCode` under the table's advisory lock (replicas starting together). */
export async function runSetupCodeBoot(d: { db: Db; secrets: SecretStore }): Promise<void> {
  await d.db.orm.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('platform_login_methods'))`);
    const [counted] = await tx.select({ total: sql<number>`count(*)::int` }).from(platformLoginMethods);
    await ensureSetupCode(d.secrets, counted?.total ?? 0);
  });
}

/** Constant time over equal-length buffers; false for a missing, empty or wrong-length code, or when none is stored. */
export async function verifySetupCode(secrets: SecretStore, presented: string | undefined): Promise<boolean> {
  const stored = (await secrets.get(SETUP_CODE_SECRET))?.['value'];
  if (stored === undefined || stored === '' || presented === undefined || presented === '') return false;
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(stored, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function deleteSetupCode(secrets: SecretStore): Promise<void> {
  await secrets.delete(SETUP_CODE_SECRET);
}
