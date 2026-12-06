import { and, eq } from 'drizzle-orm';
import { linkedAccounts, type Tx } from '@agentdesk/db';

/**
 * The Agent Desk user who linked this provider account (linked_accounts), or null. The pair is unique, so there is
 * one user or none; signing in with an account does not link it.
 */
export async function findLinkedUser(tx: Tx, provider: string, externalId: string): Promise<string | null> {
  const rows = await tx
    .selectDistinct({ userId: linkedAccounts.userId })
    .from(linkedAccounts)
    .where(and(eq(linkedAccounts.provider, provider), eq(linkedAccounts.externalId, externalId)))
    .limit(2);
  // The pair is unique, so this is one user or none; an impossible second user still fails closed.
  return rows.length === 1 ? (rows[0]?.userId ?? null) : null;
}
