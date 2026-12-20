import { createHmac, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware, getOAuthState, getSessionFromCtx } from 'better-auth/api';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { genericOAuth, organization as organizationPlugin } from 'better-auth/plugins';
import { and, asc, eq, sql } from 'drizzle-orm';
import { NO_INVITATION_CODE } from '@agentdesk/contracts';
import type { ResolvedLoginMethod } from '@agentdesk/core';
import {
  account,
  invitation,
  member,
  organization,
  pendingInvitationsForEmail,
  session,
  user,
  verification,
  type Db,
} from '@agentdesk/db';
import { isPlatformAdmin } from '../access/platform-admin';
import { requestContext } from '../common/request-context';
import type { Config } from '../config/config.schema';
import { CLIENT_IP_HEADER } from './client-ip';
import { devSignUp } from './dev-signup';
import { isEmailTaken, mapLoginProfile } from './identity-provider-source';

export const AUTH = Symbol('AUTH');

const log = new Logger('Auth');

/** The handle an identity provider may claim: the same shape dev login accepts, so a copied or hostile value is dropped. */
const PROVIDER_HANDLE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,38}$/;

const schema = { user, session, account, verification, organization, member, invitation };

/** Never reachable over HTTP: dev-login uses auth.api directly, which skips the router. */
export const DISABLED_PATHS = [
  '/sign-in/email',
  '/sign-up/email',
  '/organization/create',
  '/organization/update',
  '/organization/delete',
  '/organization/invite-member',
  '/organization/remove-member',
  '/organization/leave',
  '/organization/update-member-role',
  '/organization/cancel-invitation',
  '/organization/accept-invitation',
  '/organization/reject-invitation',
];

/** Dev-login accounts are not guessable from outside: the password is an HMAC of the email under the server secret. */
export function devPassword(config: Pick<Config, 'BETTER_AUTH_SECRET'>, email: string): string {
  return createHmac('sha256', config.BETTER_AUTH_SECRET).update(`dev-login:${email}`).digest('hex');
}

/** The `code` of an `APIError` the OIDC profile gate threw; anything else is not ours to turn into a redirect. */
function refusalCode(error: unknown): string | undefined {
  if (!(error instanceof APIError)) return undefined;
  const body: unknown = error.body;
  if (typeof body !== 'object' || body === null || !('code' in body)) return undefined;
  return typeof body.code === 'string' ? body.code : undefined;
}

/** `errorURL` with `?error=<code>` (a relative url stays relative, like better-auth's own error redirects). */
function withErrorCode(errorURL: string, code: string, origin: string, requestId?: string): string {
  const url = new URL(errorURL, origin);
  url.searchParams.set('error', code);
  // The sign-in page shows the id so a person can quote it.
  if (requestId !== undefined) url.searchParams.set('requestId', requestId);
  return /^[a-z][a-z0-9+.-]*:/i.test(errorURL) ? url.toString() : `${url.pathname}${url.search}${url.hash}`;
}

function handleFromEmail(email: string): string {
  return email.split('@')[0] || 'user';
}

/** The account row without the provider's access, refresh and id tokens. */
function withoutProviderTokens<T extends Record<string, unknown>>(row: T): T {
  return {
    ...row,
    ...Object.fromEntries(
      ['accessToken', 'refreshToken', 'idToken'].filter((key) => key in row).map((key) => [key, null]),
    ),
  };
}

/**
 * `methods` are the enabled login methods stored in the database (secrets already read). Each becomes one
 * better-auth generic OAuth entry, whatever its plugin (GitHub, Google, Keycloak, OIDC).
 */
export function createAuth(config: Config, db: Db, methods: readonly ResolvedLoginMethod[]) {
  const orm = db.orm;

  /** True when a user already owns this email and has never signed in with this provider account. */
  async function emailTaken(
    email: string,
    providerId: string,
    accountId: string,
    linkingUserId?: string,
  ): Promise<boolean> {
    const owners = await orm
      .select({ id: user.id })
      .from(user)
      .where(sql`lower(${user.email}) = ${email}`)
      .limit(1);
    const owner = owners[0];
    if (owner === undefined) return false;
    const own = await orm
      .select({ id: account.id })
      .from(account)
      .where(and(eq(account.userId, owner.id), eq(account.providerId, providerId), eq(account.accountId, accountId)))
      .limit(1);
    return isEmailTaken(owner.id, own.length > 0, linkingUserId);
  }

  /** The oldest membership: the org a session starts in. */
  async function oldestMembership(userId: string): Promise<string | null> {
    const rows = await orm
      .select({ organizationId: member.organizationId })
      .from(member)
      .where(eq(member.userId, userId))
      .orderBy(asc(member.createdAt), asc(member.organizationId))
      .limit(1);
    return rows[0]?.organizationId ?? null;
  }

  /**
   * The sign-up gate. An account is created only for a verified email that either has a pending, unexpired invitation
   * or has a `platform_admins` entry. Anything else (including a failed lookup) throws, so no user row is
   * written. The refusal carries `NO_INVITATION_CODE`, which the sign-in page matches, and never says which of the
   * two checks failed.
   */
  async function assertMaySignUp(candidate: { email: string; emailVerified?: boolean | null }): Promise<void> {
    const refuse = () =>
      new APIError('FORBIDDEN', { message: 'Sign-up needs an invitation', code: NO_INVITATION_CODE });
    const verified = devSignUp.getStore() === true || candidate.emailVerified === true;
    if (!verified) throw refuse();
    const email = candidate.email.trim().toLowerCase();
    if (email === '') throw refuse();
    if (await isPlatformAdmin(db, { email, emailVerified: true })) return;
    const pending = await pendingInvitationsForEmail(db, email);
    if (pending.length === 0) throw refuse();
  }

  const orgPlugin = organizationPlugin({
    allowUserToCreateOrganization: false,
    // The list and set-active answers carry `status` so the web can mark a suspended org. `input: false` keeps a
    // client from writing it; `suspended_at` is not declared, so it never reaches the client.
    schema: { organization: { additionalFields: { status: { type: 'string', required: false, input: false } } } },
  });

  return betterAuth({
    baseURL: config.PUBLIC_ORIGIN,
    basePath: '/auth',
    secret: config.BETTER_AUTH_SECRET,
    disabledPaths: DISABLED_PATHS,
    hooks: {
      // better-auth clears the session's active org before it refuses a non-member; refuse first so the session stays as it was.
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== '/organization/set-active') return;
        const body: unknown = ctx.body;
        if (typeof body !== 'object' || body === null) return;
        // Mirror better-auth's target choice: a null id only clears the active org, a non-empty id wins over the slug.
        const id = 'organizationId' in body ? body.organizationId : undefined;
        const slug = 'organizationSlug' in body ? body.organizationSlug : undefined;
        if (id === null) return;
        let targetId: string | undefined;
        if (typeof id === 'string' && id !== '') {
          targetId = id;
        } else if (typeof slug === 'string' && slug !== '') {
          const [bySlug] = await orm
            .select({ id: organization.id })
            .from(organization)
            .where(eq(organization.slug, slug))
            .limit(1);
          // An unknown slug is the library's plain 400 and changes nothing.
          targetId = bySlug?.id;
        }
        const current = await getSessionFromCtx(ctx);
        if (!current) return;
        // With neither id nor slug the library falls back to the session's active org and clears it on refusal.
        if ((id === undefined || id === '') && (slug === undefined || slug === '')) {
          targetId = current.session.activeOrganizationId ?? undefined;
        }
        if (targetId === undefined) return;
        const [m] = await orm
          .select({ id: member.id })
          .from(member)
          .where(and(eq(member.userId, current.user.id), eq(member.organizationId, targetId)))
          .limit(1);
        if (!m) throw APIError.from('FORBIDDEN', orgPlugin.$ERROR_CODES.USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION);
      }),
    },
    trustedOrigins: [config.PUBLIC_ORIGIN],
    database: drizzleAdapter(orm, { provider: 'pg', schema }),
    advanced: {
      // Ids double as uuid org ids for organizations, so every generated id is a uuid.
      database: { generateId: () => randomUUID() },
      // Rate limits count per client: the auth controller resolves the address (socket, or X-Forwarded-For from a
      // trusted proxy) and sets this header, dropping any value the client sent. Without it every client shares one bucket.
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    emailAndPassword: { enabled: config.AUTH_DEV_LOGIN && config.NODE_ENV !== 'production', autoSignIn: true },
    user: { additionalFields: { handle: { type: 'string', required: false, input: false } } },
    // Linking is on so the Profile's explicit `linkSocial` calls (GitHub and OIDC alike) work, but sign-in never attaches a
    // new method to an existing person by email (ADR 0103): implicit linking stays off.
    account: { accountLinking: { enabled: true, disableImplicitLinking: true } },
    plugins: [
      orgPlugin,
      ...(methods.length === 0
        ? []
        : [
            genericOAuth({
              config: methods.map((p) => ({
                providerId: p.slug,
                ...('discoveryUrl' in p.descriptor.endpoints
                  ? { discoveryUrl: p.descriptor.endpoints.discoveryUrl }
                  : {
                      authorizationUrl: p.descriptor.endpoints.authorizationUrl,
                      tokenUrl: p.descriptor.endpoints.tokenUrl,
                    }),
                clientId: p.clientId,
                clientSecret: p.clientSecret,
                scopes: p.descriptor.scopes,
                pkce: p.descriptor.pkce,
                // The login plugin reads the profile from its provider, so every kind of method reaches the same gates below.
                getUserInfo: async (tokens) => {
                  if (tokens.accessToken === undefined) return null;
                  // better-auth does not catch a throw from here, so a provider that is down, an answer that fails
                  // validation or a refused address would end on a raw error response. null becomes the redirect with
                  // unable_to_get_user_info that the sign-in page shows as "Sign-in failed".
                  let profile;
                  try {
                    profile = await p.profile({ accessToken: tokens.accessToken, idToken: tokens.idToken });
                  } catch (error) {
                    log.warn(
                      { slug: p.slug, error: error instanceof Error ? error.name : 'unknown' },
                      'login profile read failed',
                    );
                    return null;
                  }
                  const info = {
                    id: profile.subject,
                    sub: profile.subject,
                    email: profile.email,
                    emailVerified: profile.emailVerified,
                    name: profile.name ?? undefined,
                    handle: profile.handle,
                  };
                  return info;
                },
                // The generic-oauth callback runs this for a sign-in and for an explicit link alike (better-auth 1.7.22
                // plugins/generic-oauth/index.mjs:178 resolveUserInfo, called from oauth2/callback.mjs:39 before
                // api/routes/callback.mjs:116 branches on `link`). The request's OAuth state tells them apart:
                // parseState (oauth2/state.mjs:63) stores the parsed state, and `link` is set only by linkSocial from
                // the live session (api/routes/account.mjs:242-250); generateState (oauth2/state.mjs:23-29) puts
                // `link` after the client's additionalData, so a sign-in request cannot forge it.
                mapProfileToUser: async (profile) => {
                  const state = await getOAuthState();
                  try {
                    const mapped = await mapLoginProfile(profile, p.slug, emailTaken, state?.link?.userId);
                    const handle: unknown = profile['handle'];
                    // better-auth drops profile fields the user schema marks `input: false`, so the handle travels to the
                    // user-create hook in the request context instead.
                    if (typeof handle === 'string' && PROVIDER_HANDLE.test(handle))
                      requestContext.set({ providerHandle: handle });
                    return mapped;
                  } catch (error) {
                    // exchangeOAuthCallback (oauth2/callback.mjs:39) does not catch a throw from here, so a plain refusal
                    // would reach the browser as a JSON 403. Turn it into the redirect the sign-in page reads.
                    const code = refusalCode(error);
                    if (code === undefined) throw error;
                    throw new APIError('FOUND', undefined, {
                      Location: withErrorCode(
                        state?.errorURL ?? `${config.PUBLIC_ORIGIN}/auth/error`,
                        code,
                        config.PUBLIC_ORIGIN,
                        requestContext.get()?.requestId,
                      ),
                    });
                  }
                },
              })),
            }),
          ]),
    ],
    databaseHooks: {
      // Provider tokens are secrets and nothing uses them after sign-in, so they never reach Postgres.
      account: {
        create: { before: async (a) => ({ data: withoutProviderTokens(a) }) },
        update: { before: async (a) => ({ data: withoutProviderTokens(a) }) },
      },
      user: {
        create: {
          before: async (u) => {
            await assertMaySignUp(u);
            const handle =
              'handle' in u && typeof u.handle === 'string' && u.handle !== ''
                ? u.handle
                : (requestContext.get()?.providerHandle ?? handleFromEmail(u.email));
            return { data: devSignUp.getStore() === true ? { ...u, handle, emailVerified: true } : { ...u, handle } };
          },
        },
      },
      session: {
        create: {
          before: async (s) => {
            // The oldest membership, or none: a platform admin with no org, or a user nobody has granted yet.
            const activeOrganizationId = await oldestMembership(s.userId);
            return { data: { ...s, activeOrganizationId } };
          },
        },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
