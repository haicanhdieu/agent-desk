import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ParsedWebhook, WebhookPart } from '@agentdesk/plugin-sdk';
import { humanAuthorId } from './directory';
import { formatGithubRef } from './refs';

const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/** Comment authors who may command the desk: people with a standing on the repository. */
export function authorTrusted(authorAssociation: string): boolean {
  return TRUSTED_ASSOCIATIONS.has(authorAssociation);
}

/** The event's `authorId`, only for a human: a ghost, bot or app account has none, so it never maps to a member. */
export function authorIdOf(user: { login: string; id: number; type?: string | undefined } | null): {
  authorId?: string;
} {
  const id = humanAuthorId(user);
  return id === undefined ? {} : { authorId: id };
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
    user: z.object({ login: z.string(), id: z.number(), type: z.string().optional() }).nullable(),
    created_at: z.string(),
    author_association: z.string(),
  }),
  repository: z.object({ full_name: z.string() }),
  installation: z.object({ id: z.number() }).optional(),
});

/**
 * Parses an already-verified delivery. Only newly created issue/PR comments produce an event. The event is tied to the
 * payload `installation`; a repo-level hook (token and person connections) sends none, so the route's own connection
 * (`fallbackExternalId`) stands in. The deployment-wide route passes none and ignores such a delivery.
 */
export function parseIssueComment(
  headers: Record<string, string>,
  rawBody: string,
  fallbackExternalId?: string,
): ParsedWebhook | null {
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
  const externalId = p.installation ? String(p.installation.id) : fallbackExternalId;
  if (externalId === undefined) return null;
  return {
    side: 'board',
    event: {
      deliveryId,
      commentId: String(p.comment.id),
      externalId,
      path: p.repository.full_name,
      ticketRef: formatGithubRef(p.issue.number),
      ticketKind: p.issue.pull_request !== undefined ? 'pr' : 'issue',
      body: p.comment.body ?? '',
      author: p.comment.user?.login ?? 'ghost',
      ...authorIdOf(p.comment.user),
      authorTrusted: authorTrusted(p.comment.author_association),
      createdAt: p.comment.created_at,
    },
  };
}

export function createWebhookPart(): WebhookPart {
  return {
    // Every project has its own App and webhook secret, so the operator has nothing to set up. Deliveries are verified
    // on the per-connection route; the deployment-wide route has no secret and still rejects them.
    deploymentReady() {
      return true;
    },
    verifyWebhook({ headers, rawBody, secret }) {
      const sig = headerValue(headers, 'x-hub-signature-256');
      return Promise.resolve(secret && sig && verifyGithubSignature(rawBody, sig, secret) ? 'ok' : 'bad_signature');
    },
    parseWebhook({ headers, rawBody, connection }) {
      return Promise.resolve(parseIssueComment(headers, rawBody, connection?.externalId));
    },
  };
}
