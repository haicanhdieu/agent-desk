import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, notInArray, sql, type SQL } from 'drizzle-orm';
import { agents, auditLog, invitations, projects, rules, runners, runs, user, withOrg, type Db } from '@agentdesk/db';
import {
  Id,
  pageWindow,
  toPage,
  type Access,
  type AuditEntryDto,
  type Page,
  type PageQuery,
} from '@agentdesk/contracts';
import { DB } from '../db/db.module';
import { loadAllRoles } from '../orgs/roles';
import { auditViewerOf, toAuditEntry, type AuditLookups } from './audit-view';

/**
 * The interceptor's request rows of these routes stay in `audit_log` but are not listed: the typed
 * `project.runner_network.updated` entry says the same, and an unchanged save must show nothing.
 * `runners.networkAccess` is the removed route, whose rows are still stored.
 */
const HIDDEN_REQUEST_ACTIONS = ['PUT runners.networkAccess', 'PUT runners.networkProfile'];

@Injectable()
export class AuditService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /**
   * One page of the org's audit log, newest first (`at desc, id desc`), under `withOrg(orgId)` only. The caller's
   * `audit:read` was decided by the guard before this runs; `access` shapes what invitation rows show (see `page`).
   */
  list(access: Access, orgId: string, q: PageQuery): Promise<Page<AuditEntryDto>> {
    return this.page(access, orgId, q, eq(auditLog.orgId, orgId));
  }

  /**
   * One page of a project's audit log: the org's rows tagged with `projectId`, same order, paging and per-viewer
   * redaction as `list`. The caller's `project-audit:read` and the project's scope were decided by the guard
   * before this runs; the tag filter is still applied here, so no row of another project or org can show.
   */
  listProject(access: Access, orgId: string, projectId: string, q: PageQuery): Promise<Page<AuditEntryDto>> {
    return this.page(
      access,
      orgId,
      q,
      sql`${eq(auditLog.orgId, orgId)} and ${auditLog.projectIds} @> ARRAY[${projectId}]::uuid[]`,
    );
  }

  /**
   * One page of the rows matching `where` (the caller scopes it to `orgId`), newest first, under `withOrg(orgId)`.
   * Actor and user-target names, invitation emails (for invitation targets only), role names, the names of the listed
   * projects and of project targets, and the labels of run, rule and agent targets are read in the same transaction,
   * every one scoped to the org; invitee emails, project names and target labels are limited to what `access` may see; the payload is mapped by `toAuditEntry` and never returned.
   */
  private async page(access: Access, orgId: string, q: PageQuery, where: SQL): Promise<Page<AuditEntryDto>> {
    const { limit, offset } = pageWindow(q);
    const viewer = auditViewerOf(access);
    const shown = sql`${where} and ${notInArray(auditLog.action, HIDDEN_REQUEST_ACTIONS)}`;
    return withOrg(this.db, orgId, async (tx) => {
      const [counted] = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(auditLog)
        .where(shown);
      const rows = await tx
        .select()
        .from(auditLog)
        .where(shown)
        .orderBy(desc(auditLog.at), desc(auditLog.id))
        .limit(limit)
        .offset(offset);

      const userIds = new Set<string>();
      const invitationIds = new Set<string>();
      for (const r of rows) {
        if (r.actorUserId !== null) userIds.add(r.actorUserId);
        if (r.targetId === null) continue;
        if (r.targetType === 'user') userIds.add(r.targetId);
        // ids that are not uuids cannot name an invitation, and would fail the uuid comparison
        if (r.targetType === 'invitation' && Id.safeParse(r.targetId).success) invitationIds.add(r.targetId);
      }
      const users =
        userIds.size === 0
          ? []
          : await tx
              .select({ id: user.id, name: user.name, handle: user.handle })
              .from(user)
              .where(inArray(user.id, [...userIds]));
      const emails =
        invitationIds.size === 0
          ? []
          : await tx
              .select({ id: invitations.id, email: invitations.email })
              .from(invitations)
              .where(and(eq(invitations.orgId, orgId), inArray(invitations.id, [...invitationIds])));
      // run, rule and agent targets are named from the org's own rows; only uuids can name one
      const targetIds = (type: string): string[] => [
        ...new Set(
          rows.flatMap((r) =>
            r.targetType === type && r.targetId !== null && Id.safeParse(r.targetId).success ? [r.targetId] : [],
          ),
        ),
      ];
      const runIds = targetIds('runs');
      const ruleIds = targetIds('rules');
      const agentIds = targetIds('agents');
      const runTargets =
        runIds.length === 0
          ? []
          : await tx
              .select({ id: runs.id, number: runs.number, projectId: runs.projectId })
              .from(runs)
              .where(and(eq(runs.orgId, orgId), inArray(runs.id, runIds)));
      const ruleTargets =
        ruleIds.length === 0
          ? []
          : await tx
              // The label is the name; a null name reads as the command from trigger_config.
              .select({
                id: rules.id,
                name: rules.name,
                command: sql<string | null>`${rules.triggerConfig}->>'command'`,
                projectId: rules.projectId,
              })
              .from(rules)
              .where(and(eq(rules.orgId, orgId), inArray(rules.id, ruleIds)));
      const runnerIds = targetIds('runners');
      const runnerTargets =
        runnerIds.length === 0
          ? []
          : await tx
              .select({ id: runners.id, name: runners.name, projectId: runners.projectId })
              .from(runners)
              .where(and(eq(runners.orgId, orgId), inArray(runners.id, runnerIds)));
      const agentTargets =
        agentIds.length === 0
          ? []
          : await tx
              .select({ id: agents.id, name: agents.name, projectId: agents.projectId })
              .from(agents)
              .where(and(eq(agents.orgId, orgId), inArray(agents.id, agentIds)));
      const projectIds = [
        ...new Set([
          ...rows.flatMap((r) => r.projectIds),
          ...rows.flatMap((r) =>
            r.targetType === 'projects' && r.targetId !== null && Id.safeParse(r.targetId).success ? [r.targetId] : [],
          ),
        ]),
      ];
      const named =
        projectIds.length === 0
          ? []
          : await tx
              .select({ id: projects.id, name: projects.name })
              .from(projects)
              .where(and(eq(projects.orgId, orgId), inArray(projects.id, projectIds)));
      const lookups: AuditLookups = {
        projectNames: new Map(named.map((p) => [p.id, p.name])),
        users: new Map(users.map((u) => [u.id, { name: u.name, handle: u.handle ?? u.name }])),
        invitationEmails: new Map(emails.map((e) => [e.id, e.email])),
        targetLabels: new Map([
          ...runTargets.map((t) => [`runs:${t.id}`, { label: `#${t.number}`, projectId: t.projectId }] as const),
          ...ruleTargets.map(
            (t) => [`rules:${t.id}`, { label: t.name ?? t.command ?? '', projectId: t.projectId }] as const,
          ),
          ...agentTargets.map((t) => [`agents:${t.id}`, { label: t.name, projectId: t.projectId }] as const),
          ...runnerTargets.map((t) => [`runners:${t.id}`, { label: t.name, projectId: t.projectId }] as const),
        ]),
        roleNames: new Map((await loadAllRoles(tx)).map((r) => [r.key, r.name])),
      };
      return toPage(
        rows.map((r) => toAuditEntry(r, lookups, viewer)),
        counted?.total ?? 0,
        q,
      );
    });
  }
}
