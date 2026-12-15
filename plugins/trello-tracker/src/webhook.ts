import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  PluginError,
  type ConnectionContext,
  type ParsedWebhook,
  type WebhookAdminPart,
  type WebhookPart,
} from '@agentdesk/plugin-sdk';
import { boardSegment, type TrelloClient } from './client';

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
      // The desk is the connection's own member, matched on the member id (a username is not stable).
      authorIsDesk: !!connectionExternalId && action.idMemberCreator === connectionExternalId,
      authorTrusted: true,
      createdAt: new Date(at).toISOString(),
    },
  };
}

export function createWebhookPart(): WebhookPart {
  return {
    // The secret is the connection's own, handed over by the host; a delivery with none stored is refused.
    verifyWebhook({ headers, rawBody, callbackUrl, secret }) {
      const header = headerValue(headers, 'x-trello-webhook');
      const ok =
        !!header && !!callbackUrl && !!secret && sameSecret(header, trelloSignature(rawBody, callbackUrl, secret));
      return Promise.resolve(ok ? 'ok' : 'bad_signature');
    },
    parseWebhook({ rawBody, connection }) {
      return Promise.resolve(parseCommentCard(rawBody, connection?.externalId));
    },
  };
}

const HOOK_ID = /^[0-9a-f]{24}$/;

const TrelloHooks = z.array(z.object({ id: z.string().min(1), callbackURL: z.string(), idModel: z.string() }));
const TrelloHook = z.object({ id: z.string().min(1) });

/** Lists, creates and removes the webhooks of the connection's own token, so a person never configures one by hand. */
export function createWebhookAdmin(client: TrelloClient): WebhookAdminPart {
  async function hooksOf(ctx: ConnectionContext, url: string): Promise<{ id: string; path: string }[]> {
    const auth = client.authFor(ctx);
    const res = await client.request(auth, 'GET', `/tokens/${encodeURIComponent(auth.token)}/webhooks`);
    return client
      .parse(TrelloHooks, res.data)
      .filter((h) => h.callbackURL === url)
      .map((h) => ({ id: h.id, path: h.idModel }));
  }

  return {
    list: (ctx, { url }) => hooksOf(ctx, url),

    async create(ctx, { url, path }) {
      const board = boardSegment(path);
      // Trello refuses a second webhook for the same callback and board, so look first and reuse.
      const existing = (await hooksOf(ctx, url)).find((h) => h.path === board);
      if (existing) return { id: existing.id };
      try {
        const res = await client.request(client.authFor(ctx), 'POST', '/webhooks', {
          body: { callbackURL: url, idModel: board, description: 'Agent Desk' },
        });
        return { id: client.parse(TrelloHook, res.data).id };
      } catch (e) {
        // Trello answers 400 when it cannot reach the callback URL, and when a concurrent create made the same hook
        // first: look again and reuse that one before calling it unreachable.
        if (e instanceof PluginError && e.upstreamStatus === 400) {
          // A failed re-list must not hide the 400: fall through to unreachable.
          const raced = await hooksOf(ctx, url)
            .then((hooks) => hooks.find((h) => h.path === board))
            .catch(() => undefined);
          if (raced) return { id: raced.id };
          throw new PluginError('conflict', { reason: 'webhook_unreachable', upstreamStatus: 400 });
        }
        throw e;
      }
    },

    async remove(ctx, { id }) {
      if (!HOOK_ID.test(id)) throw new PluginError('not_found');
      await client.request(client.authFor(ctx), 'DELETE', `/webhooks/${id}`);
    },
  };
}
