import { auditLog, type Tx } from '@agentdesk/db';
import type { AuditAction } from '@agentdesk/contracts';
import { redactBody } from './redact-body';

export type { AuditAction } from '@agentdesk/contracts';

export interface AuditEntry {
  orgId: string;
  actorUserId: string;
  actorKind?: 'member' | 'platform_admin';
  action: AuditAction;
  targetType: 'user' | 'invitation' | 'org' | 'connection' | 'plugin' | 'runners';
  targetId: string;
  payload: Record<string, unknown>;
  /** The projects the event belongs to (audit_log.project_ids); absent = none. */
  projectIds?: readonly string[];
}

/** The audit_log row; payload = redactBody({ ...payload, actorKind }) (actorKind left out when undefined). */
export function buildAuditRow(entry: AuditEntry): typeof auditLog.$inferInsert {
  const payload = entry.actorKind === undefined ? entry.payload : { ...entry.payload, actorKind: entry.actorKind };
  return {
    orgId: entry.orgId,
    actorUserId: entry.actorUserId,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId,
    payload: redactBody(payload),
    projectIds: [...(entry.projectIds ?? [])],
  };
}

export async function writeAuditEntry(tx: Tx, entry: AuditEntry): Promise<void> {
  await tx.insert(auditLog).values(buildAuditRow(entry));
}
