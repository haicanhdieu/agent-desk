import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ParsedWebhook, WebhookPart } from '@agentdesk/plugin-sdk';
import type { TrelloClient } from './client';

export function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === wanted) return v;
  return undefined;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Constant-time comparison of two strings, both hashed so lengths never leak. */
function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

/** Trello signs the body followed by the callback URL with HMAC-SHA1, keyed by the app secret, as base64. */
export function trelloSignature(rawBody: string, callbackUrl: string, apiSecret: string): string {
  return createHmac('sha1', apiSecret)
    .update(rawBody + callbackUrl)
    .digest('base64');
}

const ActionPayload = z.object({
  model: z.object({ id: z.string().min(1) }).optional(),
  action: z.object({
    id: z.string().min(1),
    idMemberCreator: z.string().optional(),
    type: z.string(),
    date: z.string(),
    data: z.object({
      text: z.string(),
      card: z.object({ idShort: z.number().int() }),
      board: z.object({ id: z.string().min(1) }).optional(),
    }),
    memberCreator: z
      .object({ username: z.string().min(1) })
      .nullable()
      .optional(),
  }),
});

/**
 * Parses an already-verified delivery. Only a newly created card comment produces an event. Comment text stays text:
 * Trello's markdown is never rendered or executed. Whoever may comment on the board is a member of it, so the author
 * is trusted (T4).
 */
export function parseCommentCard(rawBody: string, connectionExternalId?: string): ParsedWebhook | null {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const parsed = ActionPayload.safeParse(json);
  if (!parsed.success) return null;
  const { action, model } = parsed.data;
  if (action.type !== 'commentCard') return null;
  const boardId = action.data.board?.id ?? model?.id;
  const at = Date.parse(action.date);
  if (!boardId || !Number.isFinite(at)) return null;
  return {
    side: 'board',
    event: {
      deliveryId: action.id,
      commentId: action.id,
      externalId: connectionExternalId ?? boardId,
      path: boardId,
      ticketRef: String(action.data.card.idShort),
      ticketKind: 'issue',
      body: action.data.text,
      author: action.memberCreator?.username ?? 'unknown',
      // A member Trello no longer knows has no author id: the comment cannot be tied to a person.
      ...(action.idMemberCreator && action.memberCreator ? { authorId: action.idMemberCreator } : {}),
      authorTrusted: true,
      createdAt: new Date(at).toISOString(),
    },
  };
}

export function createWebhookPart(client: TrelloClient): WebhookPart {
  return {
    // Trello deliveries are signed with the deployment's own app secret, so without it every delivery is refused.
    deploymentReady() {
      return !!client.config.apiSecret;
    },
    verifyWebhook({ headers, rawBody, callbackUrl }) {
      const header = headerValue(headers, 'x-trello-webhook');
      const secret = client.config.apiSecret;
      const ok =
        !!header && !!callbackUrl && !!secret && sameSecret(header, trelloSignature(rawBody, callbackUrl, secret));
      return Promise.resolve(ok ? 'ok' : 'bad_signature');
    },
    parseWebhook({ rawBody, connection }) {
      return Promise.resolve(parseCommentCard(rawBody, connection?.externalId));
    },
  };
}
