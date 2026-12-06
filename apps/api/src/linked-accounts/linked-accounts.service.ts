import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { and, asc, eq, inArray, ne } from 'drizzle-orm';
import { connections, linkedAccounts, member, organization, projects, withOrg, type Db } from '@agentdesk/db';
import { visibleProjects, type LinkResult, type LinkedAccountsDto, type LinkStartResponse } from '@agentdesk/contracts';
import { loadAccess, type InstalledProvider, type PluginHost } from '@agentdesk/core';
import { CONFIG, type Config } from '../config/config.module';
import { DB } from '../db/db.module';
import { PLUGIN_HOST } from '../providers/plugin-host.module';
import { clearLinkNonceCookie, linkNonceCookie, nonceMatches, signLinkState, verifyLinkState } from './link-state';

type NeededBy = LinkedAccountsDto[number]['neededBy'];

const NOT_FOUND = 'Provider not found';

/**
 * A person's accounts at outside providers, linked from the Profile page. Platform data about the signed-in user only:
 * every query is keyed by the session user's id, never by a body or query value.
 */
@Injectable()
export class LinkedAccountsService {
  private readonly logger = new Logger(LinkedAccountsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(PLUGIN_HOST) private readonly host: PluginHost,
  ) {}

  /** Where the provider sends the browser back: our callback route, or the web landing page for a fragment return. */
  private redirectUri(provider: string): string {
    const id = encodeURIComponent(provider);
    return this.host.registry.get(provider)?.manifest.returnsInFragment
      ? `${this.config.PUBLIC_ORIGIN}/provider-return/link/${id}`
      : `${this.config.PUBLIC_ORIGIN}/api/me/linked-accounts/${id}/callback`;
  }

  /** An installed provider that can say who a person is, else the one 404. */
  private identityProvider(id: string): InstalledProvider {
    const provider = this.host.registry.get(id);
    if (!provider || !provider.capabilities.identity) throw new NotFoundException(NOT_FOUND);
    return provider;
  }

  private profileUrl(params: Record<string, string>): string {
    return `${this.config.PUBLIC_ORIGIN}/profile?${new URLSearchParams(params).toString()}`;
  }

  /** The person's own rows per installed identity provider, and the projects that still need an account at each. */
  async list(userId: string): Promise<LinkedAccountsDto> {
    const rows = await this.db.orm
      .select({
        id: linkedAccounts.id,
        provider: linkedAccounts.provider,
        login: linkedAccounts.login,
        at: linkedAccounts.linkedAt,
      })
      .from(linkedAccounts)
      .where(eq(linkedAccounts.userId, userId))
      .orderBy(asc(linkedAccounts.provider), asc(linkedAccounts.login), asc(linkedAccounts.id));
    const linked = new Set(rows.map((r) => r.provider));
    const needed = await this.neededBy(userId, linked);
    return this.host.registry
      .list()
      .filter((p) => p.capabilities.identity)
      .map((p) => p.manifest.id)
      .sort()
      .map((provider) => ({
        provider,
        accounts: rows
          .filter((r) => r.provider === provider)
          .map((r) => ({ id: r.id, login: r.login, linkedAt: r.at.toISOString() })),
        neededBy: needed.get(provider) ?? [],
      }));
  }

  /**
   * Projects, per provider, where the person may start runs (`run:create`) and has no account at that provider. Read per
   * org under `withOrg` and limited to `visibleProjects`; a suspended org is left out.
   */
  private async neededBy(userId: string, linked: Set<string>): Promise<Map<string, NeededBy>> {
    const identity = new Set(
      this.host.registry
        .list()
        .filter((p) => p.capabilities.identity)
        .map((p) => p.manifest.id),
    );
    const out = new Map<string, NeededBy>();
    const orgs = await this.db.orm
      .select({ id: organization.id, slug: organization.slug })
      .from(member)
      .innerJoin(organization, eq(organization.id, member.organizationId))
      .where(and(eq(member.userId, userId), ne(organization.status, 'suspended')))
      .orderBy(asc(organization.slug));
    for (const org of orgs) {
      const found = await withOrg(this.db, org.id, async (tx) => {
        const visible = visibleProjects(await loadAccess(tx, userId), 'run:create');
        if (visible !== 'all' && visible.length === 0) return [];
        const rows = await tx
          .select({
            id: projects.id,
            name: projects.name,
            code: projects.codeConnectionId,
            board: projects.boardConnectionId,
          })
          .from(projects)
          .where(and(eq(projects.orgId, org.id), visible === 'all' ? undefined : inArray(projects.id, visible)))
          .orderBy(asc(projects.name), asc(projects.id));
        const ids = [...new Set(rows.flatMap((r) => [r.code, r.board]))];
        const conns =
          ids.length === 0
            ? []
            : await tx
                .select({ id: connections.id, provider: connections.provider })
                .from(connections)
                .where(inArray(connections.id, ids));
        const providerOf = new Map(conns.map((c) => [c.id, c.provider]));
        return rows.map((r) => ({
          projectId: r.id,
          projectName: r.name,
          providers: new Set([providerOf.get(r.code), providerOf.get(r.board)]),
        }));
      });
      for (const p of found) {
        for (const provider of p.providers) {
          if (provider === undefined || !identity.has(provider) || linked.has(provider)) continue;
          const list = out.get(provider) ?? [];
          list.push({ projectId: p.projectId, projectName: p.projectName, orgSlug: org.slug });
          out.set(provider, list);
        }
      }
    }
    return out;
  }

  /** The provider's authorize URL for a state bound to this user and provider; asks to choose an account when one is linked. */
  async start(userId: string, provider: string): Promise<{ body: LinkStartResponse; setCookie: string }> {
    const part = this.identityProvider(provider).runtime().identity;
    if (!part) throw new NotFoundException(NOT_FOUND);
    const [existing] = await this.db.orm
      .select({ id: linkedAccounts.id })
      .from(linkedAccounts)
      .where(and(eq(linkedAccounts.userId, userId), eq(linkedAccounts.provider, provider)))
      .limit(1);
    const nonce = randomUUID();
    const state = signLinkState(this.config.BETTER_AUTH_SECRET, { userId, provider, nonce });
    try {
      const body = await part.startLink({
        state,
        redirectUri: this.redirectUri(provider),
        ...(existing ? { selectAccount: true } : {}),
      });
      return { body, setCookie: linkNonceCookie(nonce, this.secureCookies()) };
    } catch (e) {
      this.logger.warn(`link start refused provider=${provider} error=${e instanceof Error ? e.name : 'unknown'}`);
      throw new ServiceUnavailableException('The provider is not available');
    }
  }

  /**
   * Finishes a link and answers the Profile address to send the browser to, and the cookie header that clears the
   * nonce. The state must be ours, unexpired, for this provider and for the user who is signed in now, and its nonce
   * must match the cookie set at start (so it is bound to that browser); the cookie is cleared here, so a state works
   * once (a forged, expired, foreign or replayed state is refused and adds no row). Tokens are never kept: only the
   * external id and login are stored.
   */
  async complete(
    provider: string,
    params: Record<string, string>,
    sessionUserId: string,
    cookieNonce: string | undefined,
  ): Promise<{ location: string; setCookie: string }> {
    const state = verifyLinkState(this.config.BETTER_AUTH_SECRET, params['state'] ?? '');
    if (!state) throw new BadRequestException('Invalid or expired link state');
    if (state.userId !== sessionUserId) throw new ForbiddenException('Link state belongs to another user');
    if (state.provider !== provider) throw new BadRequestException('Invalid or expired link state');
    if (!nonceMatches(state.nonce, cookieNonce)) throw new BadRequestException('Invalid or expired link state');
    const part = this.identityProvider(provider).runtime().identity;
    if (!part) throw new NotFoundException(NOT_FOUND);
    return {
      location: await this.finish(provider, params, sessionUserId, part),
      setCookie: clearLinkNonceCookie(this.secureCookies()),
    };
  }

  private secureCookies(): boolean {
    return this.config.PUBLIC_ORIGIN.startsWith('https://');
  }

  private async finish(
    provider: string,
    params: Record<string, string>,
    sessionUserId: string,
    part: NonNullable<ReturnType<InstalledProvider['runtime']>['identity']>,
  ): Promise<string> {
    let who: { externalId: string; login: string };
    try {
      const { state: _state, ...providerParams } = params;
      who = await part.completeLink({ params: providerParams, redirectUri: this.redirectUri(provider) });
    } catch (e) {
      this.logger.warn(`link refused provider=${provider} error=${e instanceof Error ? e.name : 'unknown'}`);
      return this.profileUrl({ link: 'failed' satisfies LinkResult });
    }

    const inserted = await this.db.orm
      .insert(linkedAccounts)
      .values({ userId: sessionUserId, provider, externalId: who.externalId, login: who.login })
      .onConflictDoNothing({ target: [linkedAccounts.provider, linkedAccounts.externalId] })
      .returning({ id: linkedAccounts.id });
    if (inserted.length > 0) return this.profileUrl({ link: 'linked', login: who.login });

    const [owner] = await this.db.orm
      .select({ userId: linkedAccounts.userId, login: linkedAccounts.login })
      .from(linkedAccounts)
      .where(and(eq(linkedAccounts.provider, provider), eq(linkedAccounts.externalId, who.externalId)))
      .limit(1);
    // Another person's account is reported without its name.
    if (!owner || owner.userId !== sessionUserId) return this.profileUrl({ link: 'linked_to_other' });
    return this.profileUrl({ link: 'already_yours', login: owner.login });
  }

  /** Removes one of the person's own rows; another person's or an unknown id is the same 404. */
  async unlink(userId: string, linkedAccountId: string): Promise<void> {
    const removed = await this.db.orm
      .delete(linkedAccounts)
      .where(and(eq(linkedAccounts.id, linkedAccountId), eq(linkedAccounts.userId, userId)))
      .returning({ id: linkedAccounts.id });
    if (removed.length === 0) throw new NotFoundException('Linked account not found');
  }
}
