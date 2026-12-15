import { APIError } from 'better-auth/api';

/** Refusal codes the sign-in page matches (they arrive as `?error=<code>` on the error callback). */
export const LOGIN_EMAIL_NOT_VERIFIED_CODE = 'LOGIN_EMAIL_NOT_VERIFIED';
export const LOGIN_EMAIL_MISSING_CODE = 'LOGIN_EMAIL_MISSING';
export const EMAIL_ALREADY_USED_CODE = 'EMAIL_ALREADY_USED';

/**
 * Whether an email blocks this login request. Free when no user owns it, or when the owner already has this provider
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
 * Decides whether a login profile may sign in. An unverified email is refused first (no lookup). An email that already
 * belongs to a user who has never signed in with this provider account is refused too: a new sign-in method is never
 * attached to an existing person by email, and no user row is written. `linkingUserId` is set only for an explicit
 * link (see `isEmailTaken`).
 */
export async function mapLoginProfile(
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
      code: LOGIN_EMAIL_NOT_VERIFIED_CODE,
    });
  }
  const email = (profile.email ?? '').trim().toLowerCase();
  if (email === '') {
    throw new APIError('FORBIDDEN', {
      message: 'The identity provider did not give an email',
      code: LOGIN_EMAIL_MISSING_CODE,
    });
  }
  if (await emailTaken(email, providerId, String(profile.sub ?? profile.id ?? ''), linkingUserId)) {
    throw new APIError('FORBIDDEN', { message: 'This email is already used', code: EMAIL_ALREADY_USED_CODE });
  }
  return {};
}
