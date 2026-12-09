import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, sql } from 'drizzle-orm';
import { connections, member, providerUserMappings, user, withOrg, type Db } from '@agentdesk/db';
import {
  pageWindow,
  toPage,
  type CreateUserMappingRequest,
  type Page,
  type PageQuery,
  type ProviderUsersResponse,
  type UserMappingDto,
} from '@agentdesk/contracts';
import type { PluginHost } from '@agentdesk/core';
import { writeAuditEntry } from '../audit/audit-entry';
import { isUniqueViolation } from '../common/pg-errors';
import { ConflictProblemException, UnprocessableProblemException } from '../common/zod-validation';
import { DB } from '../db/db.module';
import { PLUGIN_HOST } from '../providers/plugin-host.module';

/** The most provider users `provider-users` answers with; the list is not paged. */
export const PROVIDER_USERS_LIMIT = 50;

/** Machine codes the UI maps; they go in `errors[].detail`. */
export const USER_NOT_MEMBER = 'user_not_member';
export const ALREADY_MAPPED = 'already_mapped';
export const PROVIDER_USER_UNMAPPABLE = 'provider_user_unmappable';
export const PROVIDER_USER_NOT_FOUND = 'provider_user_not_found';

/** A purely numeric ref is a provider's stable id: when the provider knows no person behind it, it cannot be mapped. */
const NUMERIC_ID = /^\d+$/;

type MappingRow = typeof providerUserMappings.$inferSelect;

function toDto(row: MappingRow, who: { name: string; handle: string | null }): UserMappingDto {
  return {
    id: row.id,
    connectionId: row.connectionId,
    providerUserId: row.providerUserId,
    label: row.label,
    userId: row.userId,
    user: { name: who.name, handle: who.handle },
    createdAt: row.createdAt.toISOString(),
  };
}

function unprocessable(pointer: string, detail: string): UnprocessableProblemException {
  return new UnprocessableProblemException('Cannot map this user', [{ pointer, detail }]);
}

/**
 * Provider user mappings of one connection (`provider_user_mappings`), org scope. Permission is checked by the guard
 * before any of these run; every query goes through `withOrg` and filters by the connection.
 */
@Injectable()
export class UserMappingsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PLUGIN_HOST) private readonly host: PluginHost,
  ) {}

  /**
   * The connection exists in the org and, on a project route, is owned by that project (404 otherwise, also for
   * another org's id and for another project's connection). `projectId` is null only on the org routes, which stay
   * until Task 23.
   */
  async requireConnection(orgId: string, projectId: string | null, connectionId: string): Promise<void> {
    const found = await withOrg(this.db, orgId, async (tx) => {
      const [row] = await tx
        .select({ id: connections.id })
        .from(connections)
        .where(
          and(
            eq(connections.orgId, orgId),
            eq(connections.id, connectionId),
            ...(projectId === null ? [] : [eq(connections.ownerProjectId, projectId)]),
          ),
        )
        .limit(1);
      return row !== undefined;
    });
    if (!found) throw new NotFoundException('Connection not found');
  }

  async list(
    orgId: string,
    projectId: string | null,
    connectionId: string,
    q: PageQuery,
  ): Promise<Page<UserMappingDto>> {
    await this.requireConnection(orgId, projectId, connectionId);
    const { limit, offset } = pageWindow(q);
    return withOrg(this.db, orgId, async (tx) => {
      const where = and(eq(providerUserMappings.orgId, orgId), eq(providerUserMappings.connectionId, connectionId));
      const [counted] = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(providerUserMappings)
        .where(where);
      const rows = await tx
        .select({ mapping: providerUserMappings, name: user.name, handle: user.handle })
        .from(providerUserMappings)
        .innerJoin(user, eq(user.id, providerUserMappings.userId))
        .where(where)
        .orderBy(asc(providerUserMappings.createdAt), asc(providerUserMappings.id))
        .limit(limit)
        .offset(offset);
      return toPage(
        rows.map((r) => toDto(r.mapping, { name: r.name, handle: r.handle })),
        counted?.total ?? 0,
        q,
      );
    });
  }

  /** The `member` row for `(org, userId)`; `lock` shares it so a removal queued behind this save finds nothing to keep. */
  private isMember(
    tx: Parameters<Parameters<typeof withOrg>[2]>[0],
    orgId: string,
    userId: string,
    lock: boolean,
  ): Promise<boolean> {
    const query = tx
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
      .limit(1);
    return (lock ? query.for('share') : query).then((rows) => rows.length > 0);
  }

  /**
   * Order: connection (404), org member (422 `user_not_member`, one answer for unknown and non-member), provider
   * re-verify (422), insert (409 on the unique key). The label is the login the provider returns, never the request.
   */
  async create(
    orgId: string,
    actorUserId: string,
    projectId: string | null,
    connectionId: string,
    body: CreateUserMappingRequest,
  ): Promise<UserMappingDto> {
    await this.requireConnection(orgId, projectId, connectionId);
    const bound = await this.host.load(orgId, connectionId);
    if (!bound) throw new NotFoundException('Connection not found');
    const notMember = unprocessable('/userId', USER_NOT_MEMBER);
    if (!(await withOrg(this.db, orgId, (tx) => this.isMember(tx, orgId, body.userId, false)))) throw notMember;

    const directory = bound.directory();
    if (!directory) throw new ConflictException('This connection does not offer a user directory');
    // Provider failures arrive as the reauthorization and unavailable errors the problem filter answers (409, 503).
    const found = await directory.lookupUser({ ref: body.providerUserId });
    if (!found) {
      throw unprocessable(
        '/providerUserId',
        NUMERIC_ID.test(body.providerUserId) ? PROVIDER_USER_UNMAPPABLE : PROVIDER_USER_NOT_FOUND,
      );
    }

    try {
      return await withOrg(this.db, orgId, async (tx) => {
        // the user may have left between the check above and now; the shared lock makes a removal wait for this insert
        if (!(await this.isMember(tx, orgId, body.userId, true))) throw notMember;
        const [row] = await tx
          .insert(providerUserMappings)
          .values({
            orgId,
            connectionId,
            // the id the provider reports, so a typed login is stored as the stable id
            providerUserId: found.providerUserId,
            label: found.login,
            userId: body.userId,
            createdBy: actorUserId,
          })
          .returning();
        const [who] = await tx
          .select({ name: user.name, handle: user.handle })
          .from(user)
          .where(eq(user.id, body.userId))
          .limit(1);
        if (!row || !who) throw notMember;
        await writeAuditEntry(tx, {
          orgId,
          actorUserId,
          actorKind: 'member',
          action: 'connection.user_mapping_created',
          targetType: 'connection',
          targetId: connectionId,
          payload: { mappingId: row.id, providerUserId: row.providerUserId, userId: row.userId },
          ...(projectId === null ? {} : { projectIds: [projectId] }),
        });
        return toDto(row, who);
      });
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw new ConflictProblemException('Provider user already mapped', [
          { pointer: '/providerUserId', detail: ALREADY_MAPPED },
        ]);
      }
      throw e;
    }
  }

  /** 404 for an unknown connection, and for a mapping of another org or another connection. */
  async remove(
    orgId: string,
    actorUserId: string,
    projectId: string | null,
    connectionId: string,
    mappingId: string,
  ): Promise<void> {
    await this.requireConnection(orgId, projectId, connectionId);
    await withOrg(this.db, orgId, async (tx) => {
      const [row] = await tx
        .delete(providerUserMappings)
        .where(
          and(
            eq(providerUserMappings.orgId, orgId),
            eq(providerUserMappings.connectionId, connectionId),
            eq(providerUserMappings.id, mappingId),
          ),
        )
        .returning();
      if (!row) throw new NotFoundException('Mapping not found');
      await writeAuditEntry(tx, {
        orgId,
        actorUserId,
        actorKind: 'member',
        action: 'connection.user_mapping_deleted',
        targetType: 'connection',
        targetId: connectionId,
        payload: { mappingId: row.id, providerUserId: row.providerUserId, userId: row.userId },
        ...(projectId === null ? {} : { projectIds: [projectId] }),
      });
    });
  }

  /** At most 50 people the provider lists for `search`; bots and app accounts are never returned by a directory. */
  async providerUsers(
    orgId: string,
    projectId: string | null,
    connectionId: string,
    search: string | undefined,
  ): Promise<ProviderUsersResponse> {
    await this.requireConnection(orgId, projectId, connectionId);
    const bound = await this.host.load(orgId, connectionId);
    if (!bound) throw new NotFoundException('Connection not found');
    const directory = bound.directory();
    if (!directory) throw new ConflictException('This connection does not offer a user directory');
    const trimmed = search?.trim();
    const users = await directory.listUsers({
      // Empty: the whole connection. `externalId` is the connecting account (a Trello member id), never a board.
      scope: '',
      ...(trimmed ? { search: trimmed } : {}),
      limit: PROVIDER_USERS_LIMIT,
    });
    return {
      items: users
        .slice(0, PROVIDER_USERS_LIMIT)
        .map((u) => ({ providerUserId: u.providerUserId, login: u.login, displayName: u.displayName })),
    };
  }
}
