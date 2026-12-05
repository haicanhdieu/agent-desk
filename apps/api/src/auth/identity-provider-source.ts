import { APIError } from 'better-auth/api';
import type { SignInMethodsDto } from '@agentdesk/contracts';
import type { Config, SecretStore } from '@agentdesk/core';

/** An OIDC identity provider ready for sign-in. The secret is in memory only: never log or return it. */
export interface OidcProvider {
  id: string;
  name: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
}

/** Where the installed OIDC sign-in providers come from. Today the operator config; a later source can add more. */
export interface IdentityProviderSource {
  list(): Promise<OidcProvider[]>;
}

/**
 * The providers named in `AUTH_OIDC_PROVIDERS`, each with its client secret read by name from the SecretStore
 * (key `value`). A provider whose secret is missing or empty is left out, so the sign-in page never offers a method
 * that cannot work.
 */
export function configIdentityProviderSource(
  config: Pick<Config, 'AUTH_OIDC_PROVIDERS'>,
  secrets: SecretStore,
): IdentityProviderSource {
  return {
    async list() {
      const providers: OidcProvider[] = [];
      for (const p of config.AUTH_OIDC_PROVIDERS) {
        const secret = (await secrets.get(p.clientSecretName))?.['value'];
        if (secret === undefined || secret === '') continue;
        providers.push({ id: p.id, name: p.name, issuer: p.issuer, clientId: p.clientId, clientSecret: secret });
      }
      return providers;
    },
  };
}

/**
 * Reads the providers once and serves that list from then on. The auth instance is built from the same list, so the
 * public `GET /api/auth-methods` never reads the SecretStore per request and never offers a provider auth does not know.
 */
export async function bootIdentityProviderSource(source: IdentityProviderSource): Promise<IdentityProviderSource> {
  const providers = await source.list();
  return { list: () => Promise.resolve(providers) };
}

/** Refusal codes the sign-in page matches (they arrive as `?error=<code>` on the error callback). */
export const OIDC_EMAIL_NOT_VERIFIED_CODE = 'OIDC_EMAIL_NOT_VERIFIED';
export const OIDC_EMAIL_MISSING_CODE = 'OIDC_EMAIL_MISSING';
export const EMAIL_ALREADY_USED_CODE = 'EMAIL_ALREADY_USED';

/** What the sign-in page needs: whether GitHub is offered and each OIDC method's id and name. Never a secret. */
export function signInMethods(github: boolean, providers: readonly OidcProvider[]): SignInMethodsDto {
  return { github, oidc: providers.map((p) => ({ id: p.id, name: p.name })) };
}

/**
 * Whether an email blocks this OIDC request. Free when no user owns it, or when the owner already has this provider
 * account. Otherwise it is taken, except when `linkingUserId` (the signed-in person of an explicit link) is the owner:
 * linking a new method to your own account is the point of the link. A sign-in passes no `linkingUserId`, so BR-26 holds.
 */
export function isEmailTaken(
  ownerId: string | undefined,
  ownerHasProviderAccount: boolean,
  linkingUserId: string | undefined,
): boolean {
  if (ownerId === undefined || ownerHasProviderAccount) return false;
  return ownerId !== linkingUserId;
}

/**
 * Decides whether an OIDC profile may sign in. An unverified email is refused first (no lookup). An email that already
 * belongs to a user who has never signed in with this provider account is refused too: a new sign-in method is never
 * attached to an existing person by email, and no user row is written. `linkingUserId` is set only for an explicit
 * link (see `isEmailTaken`).
 */
export async function mapOidcProfile(
  profile: {
    id?: string | number | null;
    sub?: string | number | null;
    email?: string | null;
    emailVerified?: boolean | null;
  },
  providerId: string,
  emailTaken: (email: string, providerId: string, accountId: string, linkingUserId?: string) => Promise<boolean>,
  linkingUserId?: string,
): Promise<Record<string, never>> {
  if (profile.emailVerified !== true) {
    throw new APIError('FORBIDDEN', {
      message: 'The identity provider did not verify the email',
      code: OIDC_EMAIL_NOT_VERIFIED_CODE,
    });
  }
  const email = (profile.email ?? '').trim().toLowerCase();
  if (email === '') {
    throw new APIError('FORBIDDEN', {
      message: 'The identity provider did not give an email',
      code: OIDC_EMAIL_MISSING_CODE,
    });
  }
  if (await emailTaken(email, providerId, String(profile.sub ?? profile.id ?? ''), linkingUserId)) {
    throw new APIError('FORBIDDEN', { message: 'This email is already used', code: EMAIL_ALREADY_USED_CODE });
  }
  return {};
}

/** Nest injection token for the source of OIDC sign-in providers. */
export const IDENTITY_PROVIDER_SOURCE = Symbol('IDENTITY_PROVIDER_SOURCE');
