import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ParsedWebhook, WebhookPart } from '@agentdesk/plugin-sdk';
import type { GitlabClient } from './client';
import { authorIdField, isDeskUser } from './directory';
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

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Constant-time comparison of the `X-Gitlab-Token` value with the secret, both hashed so lengths never leak. */
export function verifyGitlabToken(header: string, secret: string): boolean {
  return timingSafeEqual(digest(header), digest(secret));
}

function isJsonObject(rawBody: string): boolean {
  try {
    const parsed: unknown = JSON.parse(rawBody);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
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
      deliveryId: headerValue(headers, 'x-gitlab-event-uuid') || `note-${note.id}`,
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

export function createWebhookPart(client: GitlabClient): WebhookPart {
  return {
    verifyWebhook({ headers, rawBody, secret }) {
      const token = headerValue(headers, 'x-gitlab-token');
      // The token does not cover the body, so a body that is not a JSON object is refused as well.
      const ok = !!secret && !!token && verifyGitlabToken(token, secret) && isJsonObject(rawBody);
      return Promise.resolve(ok ? 'ok' : 'bad_signature');
    },
    async parseWebhook({ headers, rawBody, connection, credential }) {
      const parsed = parseNote(headers, rawBody, connection?.externalId);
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
