import { z } from 'zod';
import { Id, Timestamp } from './common';
import { NetworkProfile } from './network-access';

export const AuditAction = z.enum([
  'assignment.granted',
  'assignment.revoked',
  'invitation.created',
  'invitation.revoked',
  'invitation.expired',
  'invitation.accepted',
  'invitation.declined',
  'invitation.resent',
  'org.created',
  'member.role_changed',
  'member.removed',
  'org.updated',
  'org.suspended',
  'org.reactivated',
  'project_member.role_changed',
  'project_member.removed',
  'resource_allocation.updated',
  'project.runner_size.updated',
  'project.runner_network.updated',
  'connection.user_mapping_created',
  'connection.user_mapping_deleted',
  'connection.connected',
  'connection.connect_refused',
  'plugin.enabled',
  'plugin.disabled',
]);
export type AuditAction = z.infer<typeof AuditAction>;

/**
 * The fixed set of field keys an audit change may name: the member, org and platform fields, plus every field the API
 * writer allowlist records old and new values for (apps/api/src/audit/audit-changes.ts). The web app names each one.
 */
export const AUDIT_CHANGE_FIELDS = [
  'triggerType',
  'cron',
  'timeZone',
  'role',
  'name',
  'slug',
  'status',
  'triggerMode',
  'pollIntervalSeconds',
  'codeTriggerMode',
  'codePollIntervalSeconds',
  'maxRunsPerTicket',
  'timeoutSeconds',
  'pausedKeepSeconds',
  'doneKeepSeconds',
  'idleEndSeconds',
  'autoResumeMax',
  'keptDoneSessionsMax',
  'autoRequeue',
  'command',
  'labelFilter',
  'target',
  'enabled',
  'kind',
  'skillName',
  'model',
  'effort',
  'accountLabel',
  'maxTurns',
  'cpuMillicores',
  'memoryMiB',
  'cpuGuaranteed',
  'cpuMaximum',
  'memoryGuaranteed',
  'memoryMaximum',
  'networkLevel',
  'allowedRules',
  'allowPackageManagers',
] as const;
export const AuditChangeField = z.enum(AUDIT_CHANGE_FIELDS);
export type AuditChangeField = z.infer<typeof AuditChangeField>;

export const AuditChange = z.object({
  field: AuditChangeField,
  from: z.string().nullable(),
  to: z.string().nullable(),
});
export type AuditChange = z.infer<typeof AuditChange>;

export const AuditActorKind = z.enum(['member', 'platform_admin']);
export type AuditActorKind = z.infer<typeof AuditActorKind>;

export const AuditProjectRef = z.object({ id: Id, name: z.string() });
export type AuditProjectRef = z.infer<typeof AuditProjectRef>;

/** No raw payload: the API maps the stored payload to `changes` and never returns it. */
export const AuditEntryDto = z.object({
  id: Id,
  at: Timestamp,
  actor: z.object({ userId: z.string(), name: z.string(), handle: z.string() }).nullable(),
  actorKind: AuditActorKind.nullable(),
  action: z.string(),
  target: z.object({ type: z.string().nullable(), id: z.string().nullable(), label: z.string().nullable() }),
  changes: z.array(AuditChange),
  projects: z.array(AuditProjectRef),
  /** The network profile a runner network change saved; null for every other entry. */
  networkProfile: NetworkProfile.nullable(),
});
export type AuditEntryDto = z.infer<typeof AuditEntryDto>;
