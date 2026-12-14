import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { WebhookPart } from '@agentdesk/plugin-sdk';
import { parseTicketNumber } from './store';

export const FAKE_SIGNATURE_HEADER = 'x-fake-signature';
/** The external id of a delivery that names no connection. */
export const FAKE_EXTERNAL_ID = 'fake';

const FakeWebhookBody = z.object({
  deliveryId: z.string().min(1),
  commentId: z.string().min(1),
  repoPath: z.string().min(1),
  ticketRef: z.string().min(1),
  ticketKind: z.enum(['issue', 'pr']).optional(),
  body: z.string(),
  author: z.string(),
  /** The author's provider user id; absent gives an event without `authorId`. */
  authorId: z.string().optional(),
  /** A bot, app or ghost author carries no `authorId` into the event. */
  authorKind: z.enum(['user', 'bot', 'app', 'ghost']).default('user'),
  authorTrusted: z.boolean().default(true),
  /** The plugin's own call that the author is the connected account (the desk); absent leaves the event unflagged. */
  authorIsDesk: z.boolean().optional(),
  createdAt: z.string().optional(),
  /** The connection's external id (`fake-<orgId>`); defaults to the shared id. */
  externalId: z.string().min(1).optional(),
});

export function fakeSignature(secret: string, rawBody: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name) return v;
  return undefined;
}

function signatureMatches(rawBody: string, provided: string, secret: string): boolean {
  if (!/^[0-9a-fA-F]{64}$/.test(provided)) return false;
  const expected = Buffer.from(fakeSignature(secret, rawBody), 'hex');
  const got = Buffer.from(provided, 'hex');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** `defaultSecret` signs deliveries that have no per-connection secret. */
export function createWebhookPart(defaultSecret: string, now: () => Date): WebhookPart {
  return {
    /** The deployment can receive fake webhooks when FAKE_WEBHOOK_SECRET is set. */
    deploymentReady: () => defaultSecret !== '',
    verifyWebhook({ headers, rawBody, secret }) {
      const sig = headerValue(headers, FAKE_SIGNATURE_HEADER);
      return Promise.resolve(sig && signatureMatches(rawBody, sig, secret ?? defaultSecret) ? 'ok' : 'bad_signature');
    },
    parseWebhook({ rawBody }) {
      let json: unknown;
      try {
        json = JSON.parse(rawBody);
      } catch {
        return Promise.resolve(null); // authentic but not an event
      }
      const parsed = FakeWebhookBody.safeParse(json);
      if (!parsed.success) return Promise.resolve(null);
      const b = parsed.data;
      const n = parseTicketNumber(b.ticketRef);
      return Promise.resolve({
        side: b.ticketKind === 'pr' ? 'code' : 'board',
        event: {
          deliveryId: b.deliveryId,
          commentId: b.commentId,
          externalId: b.externalId ?? FAKE_EXTERNAL_ID,
          path: b.repoPath,
          ticketRef: n !== null && !b.ticketRef.startsWith('FB-') ? `#${n}` : b.ticketRef,
          ...(b.ticketKind ? { ticketKind: b.ticketKind } : {}),
          body: b.body,
          author: b.author,
          ...(b.authorId && b.authorKind === 'user' ? { authorId: b.authorId } : {}),
          authorTrusted: b.authorTrusted,
          ...(b.authorIsDesk === undefined ? {} : { authorIsDesk: b.authorIsDesk }),
          createdAt: b.createdAt ?? now().toISOString(),
        },
      });
    },
  };
}
