import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import { connectionSecretName, connectionWebhookSecretName, type SecretStore } from '@agentdesk/core';
import { connections, organization, projects, providerUserMappings, runs, withOrg, type Db } from '@agentdesk/db';
import { and, asc, eq, isNull, or } from 'drizzle-orm';

/** Fixed key of the Postgres advisory lock that makes two replicas starting together run the step once. */
const ADVISORY_LOCK_KEY = 4582200458;

export interface OwnershipMigrationResult {
  copied: number;
  assigned: number;
  deleted: number;
}

/** A uuid-v5 (sha1) of `projectId` in the namespace of `connectionId`: the same pair always gives the same copy id. */
export function copyConnectionId(connectionId: string, projectId: string): string {
  const namespace = Buffer.from(connectionId.replace(/-/g, ''), 'hex');
  const bytes = createHash('sha1').update(namespace).update(projectId, 'utf8').digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface Deps {
  db: Db;
  secrets: SecretStore;
  log: Logger;
}

/**
 * Gives every legacy org-level connection (no owner project) to the projects that use it: one copy per project, with
 * its Secrets and provider-user mappings, or the row itself when one project uses it. Runs before the API listens,
 * under an advisory lock; a SecretStore failure aborts so the next start resumes where this one stopped.
 */
export async function runConnectionOwnershipMigration(d: Deps): Promise<OwnershipMigrationResult> {
  const result: OwnershipMigrationResult = { copied: 0, assigned: 0, deleted: 0 };
  const lockClient = await d.db.pool.connect();
  try {
    await lockClient.query('select pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
    try {
      const orgs = await d.db.orm.select({ id: organization.id }).from(organization);
      for (const org of orgs) await migrateOrg(d, org.id, result);
    } finally {
      await lockClient.query('select pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]);
    }
  } finally {
    lockClient.release();
  }
  if (result.copied + result.assigned + result.deleted > 0) d.log.info(result, 'connection ownership step finished');
  return result;
}

async function migrateOrg(d: Deps, orgId: string, result: OwnershipMigrationResult): Promise<void> {
  const legacy = await withOrg(d.db, orgId, (tx) =>
    tx
      .select({ id: connections.id })
      .from(connections)
      .where(and(eq(connections.orgId, orgId), isNull(connections.ownerProjectId)))
      .orderBy(asc(connections.createdAt), asc(connections.id)),
  );
  for (const { id } of legacy) await migrateConnection(d, orgId, id, result);
}

const refsOf = (d: Deps, orgId: string, connectionId: string) =>
  withOrg(d.db, orgId, (tx) =>
    tx
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.orgId, orgId),
          or(eq(projects.codeConnectionId, connectionId), eq(projects.boardConnectionId, connectionId)),
        ),
      )
      .orderBy(asc(projects.createdAt), asc(projects.id)),
  );

async function migrateConnection(
  d: Deps,
  orgId: string,
  connectionId: string,
  result: OwnershipMigrationResult,
): Promise<void> {
  const refs = await refsOf(d, orgId, connectionId);
  const [only] = refs;
  if (only && refs.length === 1) {
    await withOrg(d.db, orgId, (tx) =>
      tx
        .update(connections)
        .set({ ownerProjectId: only.id })
        .where(and(eq(connections.id, connectionId), isNull(connections.ownerProjectId))),
    );
    result.assigned += 1;
    return;
  }
  for (const ref of refs) {
    if (await copyForProject(d, orgId, connectionId, ref.id)) result.copied += 1;
  }
  // Remove the legacy row only when no project links it any more.
  if ((await refsOf(d, orgId, connectionId)).length > 0) return;
  await deleteConnection(d, orgId, connectionId);
  result.deleted += 1;
}

async function deleteConnection(d: Deps, orgId: string, connectionId: string): Promise<void> {
  await d.secrets.delete(connectionSecretName(orgId, connectionId));
  await d.secrets.delete(connectionWebhookSecretName(orgId, connectionId));
  await withOrg(d.db, orgId, (tx) =>
    tx.delete(connections).where(and(eq(connections.id, connectionId), eq(connections.orgId, orgId))),
  );
}

/** Copies connection `sourceId` for one project; false when the project is gone or no longer links it. */
async function copyForProject(d: Deps, orgId: string, sourceId: string, projectId: string): Promise<boolean> {
  const copyId = copyConnectionId(sourceId, projectId);
  const credentialName = connectionSecretName(orgId, copyId);
  const webhookName = connectionWebhookSecretName(orgId, copyId);

  const credential = await d.secrets.get(connectionSecretName(orgId, sourceId));
  const webhook = await d.secrets.get(connectionWebhookSecretName(orgId, sourceId));
  if (credential === null)
    d.log.warn({ orgId, connectionId: sourceId, projectId }, 'connection credential missing: copy needs reconnect');
  // Secrets first: a project is repointed only after its Secrets exist.
  if (credential !== null) await d.secrets.put(credentialName, credential);
  if (webhook !== null) await d.secrets.put(webhookName, webhook);

  const copied = await withOrg(d.db, orgId, async (tx) => {
    // The project can be deleted between listing and copying: lock its row and re-check the link.
    const [project] = await tx
      .select({ code: projects.codeConnectionId, board: projects.boardConnectionId })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.orgId, orgId)))
      .for('update');
    if (!project || (project.code !== sourceId && project.board !== sourceId)) return false;
    const [source] = await tx
      .select()
      .from(connections)
      .where(and(eq(connections.id, sourceId), eq(connections.orgId, orgId)));
    if (!source) return false;
    await tx
      .insert(connections)
      .values({
        id: copyId,
        orgId,
        provider: source.provider,
        capabilities: source.capabilities,
        externalId: source.externalId,
        accountName: source.accountName,
        config: source.config,
        status: source.status,
        linkedByUserId: source.linkedByUserId,
        webhookReason: null,
        webhookConfiguredAt: source.webhookConfiguredAt,
        ownerProjectId: projectId,
      })
      .onConflictDoNothing({ target: connections.id });
    const mappings = await tx
      .select()
      .from(providerUserMappings)
      .where(eq(providerUserMappings.connectionId, sourceId));
    if (mappings.length > 0) {
      await tx
        .insert(providerUserMappings)
        .values(
          mappings.map((m) => ({
            orgId,
            connectionId: copyId,
            providerUserId: m.providerUserId,
            label: m.label,
            userId: m.userId,
            createdBy: m.createdBy,
          })),
        )
        .onConflictDoNothing();
    }
    await tx
      .update(projects)
      .set({ codeConnectionId: copyId })
      .where(and(eq(projects.id, projectId), eq(projects.codeConnectionId, sourceId)));
    // A run's stored repository follows the project's code side to the copy, so resume still matches (BR-10).
    await tx
      .update(runs)
      .set({ codeConnectionId: copyId })
      .where(and(eq(runs.projectId, projectId), eq(runs.codeConnectionId, sourceId)));
    await tx
      .update(projects)
      .set({ boardConnectionId: copyId })
      .where(and(eq(projects.id, projectId), eq(projects.boardConnectionId, sourceId)));
    return true;
  });
  if (!copied) {
    // Nothing points at the copy: drop the Secrets written for it.
    await d.secrets.delete(credentialName);
    await d.secrets.delete(webhookName);
  }
  return copied;
}
