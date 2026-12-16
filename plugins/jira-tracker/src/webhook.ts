import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ParsedWebhook, WebhookPart } from '@agentdesk/plugin-sdk';
import { adfToText } from './adf';
import { projectOfIssue } from './client';
import { atlassianAuthorId, isDeskAccount } from './directory';

export function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === wanted) return v;
  return undefined;
}

const SIGNATURE = /^sha256=([0-9a-f]{64})$/i;

/** Constant-time check of `X-Hub-Signature: sha256=<hex>`, the HMAC-SHA256 of the raw body under the secret. */
export function verifySignature(header: string, rawBody: string, secret: string): boolean {
  const match = SIGNATURE.exec(header.trim());
  if (!match?.[1]) return false;
  const given = Buffer.from(match[1], 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return timingSafeEqual(given, expected);
}

/** Jira writes times as `2026-11-12T09:00:00.000+0000`; the offset has no colon. */
export function isoTime(value: string): string | null {
  const ms = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

const CommentPayload = z.object({
  webhookEvent: z.literal('comment_created'),
  comment: z.object({
    id: z.union([z.string(), z.number()]),
    author: z
      .object({
        accountId: z.string().optional(),
        displayName: z.string().optional(),
        accountType: z.string().optional(),
      })
      .nullish(),
    body: z.unknown(),
    created: z.string(),
  }),
  issue: z.object({
    key: z.string(),
    fields: z.object({ project: z.object({ id: z.union([z.string(), z.number()]).optional() }).optional() }).optional(),
  }),
});

/**
 * Parses an already-verified delivery: a newly created comment on an issue is a board event. The comment text is
 * turned into plain text. Whoever can comment on the project may command the desk, so the author is trusted.
 */
export function parseComment(
  headers: Record<string, string>,
  rawBody: string,
  connectionExternalId?: string,
): ParsedWebhook | null {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const parsed = CommentPayload.safeParse(json);
  if (!parsed.success) return null;
  const { comment, issue } = parsed.data;
  const path = projectOfIssue(issue.key);
  const createdAt = isoTime(comment.created);
  if (!path || !createdAt) return null;
  const projectId = issue.fields?.project?.id;
  const commentId = String(comment.id);
  const authorId = atlassianAuthorId(comment.author);
  return {
    side: 'board',
    event: {
      deliveryId: headerValue(headers, 'x-atlassian-webhook-identifier') || `comment-${commentId}`,
      commentId,
      externalId: connectionExternalId ?? (projectId !== undefined ? String(projectId) : path),
      path,
      ticketRef: issue.key,
      ticketKind: 'issue',
      body: adfToText(comment.body),
      author: comment.author?.displayName ?? 'unknown',
      ...(authorId ? { authorId } : {}),
      authorIsDesk: isDeskAccount(comment.author, connectionExternalId),
      authorTrusted: true,
      createdAt,
    },
  };
}

export function createWebhookPart(): WebhookPart {
  return {
    verifyWebhook({ headers, rawBody, secret }) {
      const header = headerValue(headers, 'x-hub-signature');
      const ok = !!secret && !!header && verifySignature(header, rawBody, secret);
      return Promise.resolve(ok ? 'ok' : 'bad_signature');
    },
    parseWebhook({ headers, rawBody, connection }) {
      return Promise.resolve(parseComment(headers, rawBody, connection?.externalId));
    },
  };
}
