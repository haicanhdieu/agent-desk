import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const LINK_STATE_TTL_MS = 10 * 60 * 1000;

const Payload = z.object({
  userId: z.string().min(1),
  provider: z.string().min(1),
  nonce: z.string().min(1),
  exp: z.number().int(),
});

/** What a link start commits to: who started it, at which provider. The nonce only makes each state distinct. */
export interface LinkState {
  userId: string;
  provider: string;
  nonce: string;
}

const mac = (secret: string, payload: string): Buffer => createHmac('sha256', secret).update(payload).digest();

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
