import { and, asc, eq } from 'drizzle-orm';
import { providerUserMappings, user, type Tx } from '@agentdesk/db';

/**
 * The Agent Desk user mapped to this provider user on this connection, or null. Always filtered by connection id:
 * the same provider user id on another connection is a different person (BR-11).
 */
export async function findProviderUserMapping(
  tx: Tx,
  connectionId: string,
  providerUserId: string,
): Promise<{ userId: string; mappingId: string } | null> {
  const [row] = await tx
    .select({ userId: providerUserMappings.userId, mappingId: providerUserMappings.id })
    .from(providerUserMappings)
    .where(
      and(eq(providerUserMappings.connectionId, connectionId), eq(providerUserMappings.providerUserId, providerUserId)),
    )
    .limit(1);
  return row ?? null;
}

/** The user's oldest mapping on a code connection (by created_at, then id), so repeat calls agree. */
export async function ownerCodeMapping(
  tx: Tx,
  userId: string,
  connectionId: string,
): Promise<{ providerUserId: string; label: string } | null> {
  const [row] = await tx
    .select({ providerUserId: providerUserMappings.providerUserId, label: providerUserMappings.label })
    .from(providerUserMappings)
    .where(and(eq(providerUserMappings.connectionId, connectionId), eq(providerUserMappings.userId, userId)))
    .orderBy(asc(providerUserMappings.createdAt), asc(providerUserMappings.id))
    .limit(1);
  return row ?? null;
}

/** What a run's commit author is built from: the owner's code-connection mapping and the owner's name and email. */
export async function loadRunAuthorSources(
  tx: Tx,
  input: { ownerUserId: string | null; codeConnectionId: string | null },
): Promise<{
  mapping: { providerUserId: string; label: string } | null;
  user: { name: string; email: string } | null;
}> {
  const { ownerUserId, codeConnectionId } = input;
  if (ownerUserId === null) return { mapping: null, user: null };
  const mapping = codeConnectionId === null ? null : await ownerCodeMapping(tx, ownerUserId, codeConnectionId);
  const [owner] = await tx
    .select({ name: user.name, email: user.email })
    .from(user)
    .where(eq(user.id, ownerUserId))
    .limit(1);
  return { mapping, user: owner ?? null };
}
