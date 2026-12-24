import { Inject, Injectable } from '@nestjs/common';
import { can, type Access, type ExposedSecretPolicy, type SecretPolicyDto } from '@agentdesk/contracts';
import { orgSecretPolicies, withOrg, type Db } from '@agentdesk/db';
import type { OrgContext } from '../auth/org-context';
import { writeAuditEntry } from '../audit/audit-entry';
import { DB } from '../db/db.module';

/** The org's rule for Exposed runner secrets (`org_secret_policies`; no row means `allowed`). */
@Injectable()
export class SecretPolicyService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** The rule in force for the org; no row is `allowed`. */
  async policyOf(org: OrgContext): Promise<ExposedSecretPolicy> {
    return (await this.get(org)).policy;
  }

  async get(org: OrgContext): Promise<SecretPolicyDto> {
    const [row] = await withOrg(this.db, org.orgId, (tx) => tx.select().from(orgSecretPolicies).limit(1));
    if (!row) return { policy: 'allowed', updatedAt: null, updatedBy: null };
    return { policy: row.exposedSecrets, updatedAt: row.updatedAt.toISOString(), updatedBy: row.updatedBy };
  }

  /** Upserts the org's row and writes one `org.updated` audit entry (`policy` from and to; the key `exposedSecrets` would be redacted). */
  async put(org: OrgContext, access: Access, body: { policy: ExposedSecretPolicy }): Promise<SecretPolicyDto> {
    const updatedAt = new Date();
    await withOrg(this.db, org.orgId, async (tx) => {
      const [before] = await tx.select().from(orgSecretPolicies).limit(1).for('update');
      await tx
        .insert(orgSecretPolicies)
        .values({ orgId: org.orgId, exposedSecrets: body.policy, updatedAt, updatedBy: access.userId })
        .onConflictDoUpdate({
          target: orgSecretPolicies.orgId,
          set: { exposedSecrets: body.policy, updatedAt, updatedBy: access.userId },
        });
      await writeAuditEntry(tx, {
        orgId: org.orgId,
        actorUserId: access.userId,
        actorKind: 'member',
        action: 'org.updated',
        targetType: 'org',
        targetId: org.orgId,
        payload: {
          from: { policy: before?.exposedSecrets ?? 'allowed' },
          to: { policy: body.policy },
        },
      });
    });
    return { policy: body.policy, updatedAt: updatedAt.toISOString(), updatedBy: access.userId };
  }

  /**
   * Whether the caller may add or switch a secret to Exposed on the project: the policy is `allowed`, or `owner_only`
   * and the caller holds org-level `secret-policy:update`; and the caller holds `secret:update` on the project.
   */
  async canAddExposed(org: OrgContext, access: Access, projectId: string): Promise<boolean> {
    if (!can(access, 'secret:update', { projectId })) return false;
    const policy = await this.policyOf(org);
    return policy === 'allowed' || (policy === 'owner_only' && can(access, 'secret-policy:update'));
  }
}
