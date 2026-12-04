import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ParsedWebhook, WebhookPart } from '@agentdesk/plugin-sdk';
import { formatGithubRef } from './refs';

const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/** Comment authors who may command the desk: people with a standing on the repository. */
export function authorTrusted(authorAssociation: string): boolean {
  return TRUSTED_ASSOCIATIONS.has(authorAssociation);
}

export function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === wanted) return v;
  return undefined;
}

/** Constant-time check of an `X-Hub-Signature-256` value (`sha256=<hex>`) over the raw body. */
export function verifyGithubSignature(rawBody: string, header: string, secret: string): boolean {
  const prefix = 'sha256=';
  if (!header.startsWith(prefix)) return false;
  const hex = header.slice(prefix.length);
  if (!/^[0-9a-fA-F]+$/.test(hex)) return false;
  const got = Buffer.from(hex, 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const IssueCommentPayload = z.object({
  action: z.string(),
  issue: z.object({ number: z.number().int(), pull_request: z.unknown().optional() }),
  comment: z.object({
    id: z.number(),
    body: z.string().nullable(),
    user: z.object({ login: z.string(), id: z.number() }).nullable(),
    created_at: z.string(),
    author_association: z.string(),
  }),
  repository: z.object({ full_name: z.string() }),
  installation: z.object({ id: z.number() }).optional(),
});

/** Parses an already-verified delivery. Only newly created issue/PR comments on an installation produce an event. */
export function parseIssueComment(headers: Record<string, string>, rawBody: string): ParsedWebhook | null {
  if (headerValue(headers, 'x-github-event') !== 'issue_comment') return null;
  const deliveryId = headerValue(headers, 'x-github-delivery');
  if (!deliveryId) return null;
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const parsed = IssueCommentPayload.safeParse(json);
  if (!parsed.success || parsed.data.action !== 'created') return null;
  const p = parsed.data;
  const installation = p.installation;
  if (!installation) return null;
  return {
    side: 'board',
    event: {
      deliveryId,
      commentId: String(p.comment.id),
      externalId: String(installation.id),
      path: p.repository.full_name,
      ticketRef: formatGithubRef(p.issue.number),
      ticketKind: p.issue.pull_request !== undefined ? 'pr' : 'issue',
      body: p.comment.body ?? '',
      author: p.comment.user?.login ?? 'ghost',
      ...(p.comment.user ? { authorId: String(p.comment.user.id) } : {}),
      authorTrusted: authorTrusted(p.comment.author_association),
      createdAt: p.comment.created_at,
    },
  };
}

export function createWebhookPart(fallbackSecret: string | undefined): WebhookPart {
  return {
    verifyWebhook({ headers, rawBody, secret }) {
      const key = secret ?? fallbackSecret;
      const sig = headerValue(headers, 'x-hub-signature-256');
      return Promise.resolve(key && sig && verifyGithubSignature(rawBody, sig, key) ? 'ok' : 'bad_signature');
    },
    parseWebhook({ headers, rawBody }) {
      return Promise.resolve(parseIssueComment(headers, rawBody));
    },
  };
}
