import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const LINK_STATE_TTL_MS = 10 * 60 * 1000;

const Payload = z.object({
  userId: z.string().min(1),
  provider: z.string().min(1),
  nonce: z.string().min(1),
  exp: z.number().int(),
});

/** What a link start commits to: who started it, at which provider. The nonce is also set as a cookie at start and
 * cleared at the callback, so a state works once and only in the browser that started it. */
export interface LinkState {
  userId: string;
  provider: string;
  nonce: string;
}

/** A purpose tag keeps this key apart from every other use of the shared secret. */
const mac = (secret: string, payload: string): Buffer =>
  createHmac('sha256', secret).update(`agentdesk:link-state:v1:${payload}`).digest();

/** `<base64url payload>.<base64url HMAC-SHA256>`; the payload carries a 10 minute expiry. */
export function signLinkState(secret: string, state: LinkState, now: Date = new Date()): string {
  const payload = Buffer.from(JSON.stringify({ ...state, exp: now.getTime() + LINK_STATE_TTL_MS })).toString(
    'base64url',
  );
  return `${payload}.${mac(secret, payload).toString('base64url')}`;
}

/** Returns the signed state, or null when it is malformed, forged or expired. */
export function verifyLinkState(secret: string, state: string, now: Date = new Date()): LinkState | null {
  const parts = state.split('.');
  if (parts.length !== 2) return null;
  const [payload = '', sig = ''] = parts;
  const given = Buffer.from(sig, 'base64url');
  const expected = mac(secret, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const parsed = Payload.safeParse(json);
  if (!parsed.success || parsed.data.exp <= now.getTime()) return null;
  const { userId, provider, nonce } = parsed.data;
  return { userId, provider, nonce };
}

export const LINK_NONCE_COOKIE = 'ad_link_nonce';
const LINK_COOKIE_PATH = '/api/me/linked-accounts';

const cookieAttrs = (secure: boolean): string =>
  `Path=${LINK_COOKIE_PATH}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;

/** `Set-Cookie` value that binds a link start to this browser (Lax: the provider's redirect back is a top-level GET). */
export function linkNonceCookie(nonce: string, secure: boolean): string {
  return `${LINK_NONCE_COOKIE}=${nonce}; Max-Age=${LINK_STATE_TTL_MS / 1000}; ${cookieAttrs(secure)}`;
}

/** `Set-Cookie` value that removes the nonce cookie. */
export function clearLinkNonceCookie(secure: boolean): string {
  return `${LINK_NONCE_COOKIE}=; Max-Age=0; ${cookieAttrs(secure)}`;
}

/** The nonce from a request's `Cookie` header, or undefined. */
export function readLinkNonce(cookieHeader: string | undefined): string | undefined {
  for (const part of (cookieHeader ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === LINK_NONCE_COOKIE) return rest.join('=') || undefined;
  }
  return undefined;
}

/** Constant-time check that the cookie's nonce is the one the state carries. */
export function nonceMatches(stateNonce: string, cookieNonce: string | undefined): boolean {
  if (cookieNonce === undefined) return false;
  const a = Buffer.from(stateNonce);
  const b = Buffer.from(cookieNonce);
  return a.length === b.length && timingSafeEqual(a, b);
}
