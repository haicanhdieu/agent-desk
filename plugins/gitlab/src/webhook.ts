import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ParsedWebhook, WebhookPart } from '@agentdesk/plugin-sdk';
import type { GitlabClient } from './client';
import { authorIdField, deskUserIdOf, isDeskUser } from './directory';
import { formatIssueRef, formatMergeRequestRef } from './refs';

/** GitLab's Developer role: the lowest one that may command the desk. */
export const DEVELOPER_ACCESS_LEVEL = 30;

/** Comment authors who may command the desk: project members with at least the Developer role. */
export function authorTrusted(accessLevel: number | undefined): boolean {
  return accessLevel !== undefined && accessLevel >= DEVELOPER_ACCESS_LEVEL;
}

export function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === wanted) return v;
  return undefined;
}

/** How far the signed timestamp may be from now, either way, in seconds. */
const TOLERANCE_SECONDS = 300;
const SECRET_PREFIX = 'whsec_';
const SIGNATURE_PREFIX = 'v1,';

/**
 * Verifies a GitLab signing-token delivery: `v1,<base64 HMAC-SHA256 of "{id}.{timestamp}.{rawBody}">` with the key the
 * `whsec_<base64>` secret decodes to, compared in constant time against every space-separated entry.
 */
function verifySignature(headers: Record<string, string>, rawBody: string, secret: string | null, now: Date): boolean {
  const id = headerValue(headers, 'webhook-id');
  const timestamp = headerValue(headers, 'webhook-timestamp');
  const signature = headerValue(headers, 'webhook-signature');
  if (!secret?.startsWith(SECRET_PREFIX) || !id || !timestamp || !signature) return false;
  if (!/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return false;
  const key = Buffer.from(secret.slice(SECRET_PREFIX.length), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest();
  let match = false;
  for (const entry of signature.split(' ')) {
    if (!entry.startsWith(SIGNATURE_PREFIX)) continue;
    const given = Buffer.from(entry.slice(SIGNATURE_PREFIX.length), 'base64');
    if (given.length === expected.length && timingSafeEqual(given, expected)) match = true;
  }
  return match;
}

const NotePayload = z.object({
  user: z.object({ id: z.number().int(), username: z.string().min(1), bot: z.boolean().optional() }),
  project: z.object({ id: z.number().int(), path_with_namespace: z.string().min(1) }),
  object_attributes: z.object({
    id: z.number().int(),
    note: z.string().nullable(),
    noteable_type: z.string(),
    created_at: z.string(),
    system: z.boolean().optional(),
    action: z.string().optional(),
  }),
  issue: z.object({ iid: z.number().int() }).optional(),
  merge_request: z.object({ iid: z.number().int() }).optional(),
});

const NOTE_EVENTS = new Set(['Note Hook', 'Confidential Note Hook']);

/** GitLab writes times as `2015-05-17 17:06:40 UTC` in older payloads and ISO 8601 in newer ones. */
function isoTime(value: string): string | null {
  const plain = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?: UTC)?$/.exec(value);
  const ms = Date.parse(plain ? `${plain[1]}T${plain[2]}Z` : value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Parses an already-verified delivery. Only newly created notes on an issue (side board) or a merge request (side
 * code) produce an event. A delivery carries no access level, so the author is never marked trusted here.
 */
export function parseNote(headers: Record<string, string>, rawBody: string, deskUserId?: string): ParsedWebhook | null {
  if (!NOTE_EVENTS.has(headerValue(headers, 'x-gitlab-event') ?? '')) return null;
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const parsed = NotePayload.safeParse(json);
  if (!parsed.success) return null;
  const p = parsed.data;
  const note = p.object_attributes;
  if (note.system === true || (note.action !== undefined && note.action !== 'create')) return null;
  const createdAt = isoTime(note.created_at);
  if (!createdAt) return null;
  let side: ParsedWebhook['side'];
  let ticketRef: string;
  let ticketKind: 'issue' | 'pr';
  if (note.noteable_type === 'Issue' && p.issue) {
    side = 'board';
    ticketRef = formatIssueRef(p.issue.iid);
    ticketKind = 'issue';
  } else if (note.noteable_type === 'MergeRequest' && p.merge_request) {
    side = 'code';
    ticketRef = formatMergeRequestRef(p.merge_request.iid);
    ticketKind = 'pr';
  } else {
    return null;
  }
  return {
    side,
    event: {
      deliveryId: headerValue(headers, 'webhook-id') || `note-${note.id}`,
      commentId: String(note.id),
      externalId: String(p.project.id),
      path: p.project.path_with_namespace,
      ticketRef,
      ticketKind,
      body: note.note ?? '',
      author: p.user.username,
      ...authorIdField(p.user),
      authorIsDesk: isDeskUser(p.user, deskUserId),
      authorTrusted: false,
      createdAt,
    },
  };
}

const MemberList = z.array(z.object({ id: z.number().int(), access_level: z.number().int() }));

/**
 * Whether the author is a project member with at least the Developer role, asked of GitLab with the connection's
 * token at the numeric project id of the signed payload. Any failure (no token, network, status, body) is "not
 * trusted"; it never throws and never logs the token.
 */
async function lookupAuthorTrusted(
  client: GitlabClient,
  credential: Record<string, string> | undefined,
  projectId: string,
  authorId: string | undefined,
): Promise<boolean> {
  const token = credential?.token;
  if (!token || !authorId) return false;
  try {
    const members = await client.getPages(
      token,
      `/projects/${encodeURIComponent(projectId)}/members/all`,
      { user_ids: authorId, per_page: 100 },
      MemberList,
    );
    const member = members.find((m) => String(m.id) === authorId);
    return authorTrusted(member?.access_level);
  } catch {
    return false;
  }
}

export function createWebhookPart(client: GitlabClient, now: () => Date): WebhookPart {
  return {
    verifyWebhook({ headers, rawBody, secret }) {
      const ok = verifySignature(headers, rawBody, secret, now());
      return Promise.resolve(ok ? 'ok' : 'bad_signature');
    },
    async parseWebhook({ headers, rawBody, connection, credential }) {
      const parsed = parseNote(headers, rawBody, connection ? deskUserIdOf(connection) : undefined);
      if (!parsed) return null;
      const { event } = parsed;
      // The project id is the signed payload's own; `externalId` is the connection's when the route knows it.
      const trusted = await lookupAuthorTrusted(client, credential, event.externalId, event.authorId);
      return {
        ...parsed,
        event: { ...event, externalId: connection?.externalId ?? event.externalId, authorTrusted: trusted },
      };
    },
  };
}
