import { z } from 'zod';
import {
  PluginError,
  type BoardPart,
  type ConnectionContext,
  type PollResult,
  type TicketEvent,
} from '@agentdesk/plugin-sdk';
import { projectSegment, type GitlabClient } from './client';
import { authorIdField, deskUserIdOf, isDeskUser } from './directory';
import { formatIssueRef, parseIssueRef } from './refs';
import { authorTrusted } from './webhook';

/** Issues looked at per poll: GitLab's page size limit. Later ones are picked up as the cursor moves on. */
const MAX_ISSUES = 100;

export const ProjectList = z.array(
  z.object({
    id: z.number().int().optional(),
    path_with_namespace: z.string().min(1),
    open_issues_count: z.number().int().nullable().optional(),
    namespace: z.object({ full_path: z.string().min(1) }).optional(),
  }),
);

const IssueList = z.array(z.object({ iid: z.number().int(), updated_at: z.string() }));
const NoteList = z.array(
  z.object({
    id: z.number().int(),
    body: z.string().nullable().optional(),
    author: z.object({ id: z.number().int(), username: z.string().min(1), bot: z.boolean().optional() }).nullable(),
    created_at: z.string(),
    updated_at: z.string(),
    system: z.boolean().optional(),
  }),
);
const MemberList = z.array(z.object({ id: z.number().int(), access_level: z.number().int() }));
const IssueBody = z.object({
  iid: z.number().int(),
  title: z.string(),
  web_url: z.string(),
  labels: z.array(
    z.union([z.string(), z.object({ name: z.string().min(1), color: z.string().nullable().optional() })]),
  ),
});
const CreatedNote = z.object({ id: z.number().int() });

function issueNumber(ref: string): number {
  const n = parseIssueRef(ref);
  if (n === null) throw new PluginError('not_found');
  return n;
}

const later = (a: string, b: string): string => (Date.parse(b) > Date.parse(a) ? b : a);

export function createBoardPart(client: GitlabClient): BoardPart {
  /** Project members and their roles, so a note's author can be judged against the Developer role. */
  async function accessLevels(token: string, project: string): Promise<Map<number, number>> {
    const members = await client.getPages(token, `/projects/${project}/members/all`, { per_page: 100 }, MemberList);
    return new Map(members.map((m) => [m.id, m.access_level]));
  }

  async function poll(
    ctx: ConnectionContext,
    boardPath: string,
    cursor: { since: string; etag: string | null },
  ): Promise<PollResult> {
    const project = projectSegment(boardPath);
    const token = client.tokenFor(ctx);
    const issues = client.parse(
      IssueList,
      (
        await client.request(token, 'GET', `/projects/${project}/issues`, {
          query: { updated_after: cursor.since, order_by: 'updated_at', sort: 'asc', per_page: MAX_ISSUES },
        })
      ).data,
    );
    let since = cursor.since;
    const found: { iid: number; note: z.infer<typeof NoteList>[number] }[] = [];
    for (const issue of issues) {
      since = later(since, issue.updated_at);
      const notes = await client.getPages(
        token,
        `/projects/${project}/issues/${issue.iid}/notes`,
        { order_by: 'created_at', sort: 'asc', per_page: 100 },
        NoteList,
      );
      for (const note of notes) {
        since = later(since, note.updated_at);
        if (note.system === true || Date.parse(note.created_at) < Date.parse(cursor.since)) continue;
        found.push({ iid: issue.iid, note });
      }
    }
    const levels = found.length > 0 ? await accessLevels(token, project) : new Map<number, number>();
    const events: TicketEvent[] = found.map(({ iid, note }) => ({
      deliveryId: `poll-${note.id}`,
      commentId: String(note.id),
      externalId: ctx.externalId,
      path: boardPath,
      ticketRef: formatIssueRef(iid),
      body: note.body ?? '',
      author: note.author?.username ?? 'ghost',
      ...authorIdField(note.author),
      authorIsDesk: isDeskUser(note.author, deskUserIdOf(ctx)),
      authorTrusted: note.author ? authorTrusted(levels.get(note.author.id)) : false,
      createdAt: note.created_at,
    }));
    return { kind: 'events', events, cursor: { since, etag: null } };
  }

  return {
    async listBoards(ctx) {
      const projects = await client.getPages(
        client.tokenFor(ctx),
        '/projects',
        { membership: true, order_by: 'path', sort: 'asc', per_page: 100 },
        ProjectList,
      );
      return projects.map((p) => ({
        path: p.path_with_namespace,
        name: p.path_with_namespace,
        openTickets: p.open_issues_count ?? null,
      }));
    },

    async pollEvents(ctx, { boardPath, cursor }) {
      try {
        return await poll(ctx, boardPath, cursor);
      } catch (e) {
        // A project the credential can no longer see means the access is gone.
        if (e instanceof PluginError && e.code === 'not_found' && e.upstreamStatus === 404) {
          throw new PluginError('reauth', { upstreamStatus: 404 });
        }
        throw e;
      }
    },

    async getTicket(ctx, { boardPath, ref }) {
      const project = projectSegment(boardPath);
      const iid = issueNumber(ref);
      const res = await client.request(client.tokenFor(ctx), 'GET', `/projects/${project}/issues/${iid}`, {
        query: { with_labels_details: true },
      });
      const t = client.parse(IssueBody, res.data);
      return {
        ref: formatIssueRef(t.iid),
        kind: 'issue',
        title: t.title,
        url: t.web_url,
        labels: t.labels.map((l) =>
          typeof l === 'string' ? { name: l, color: '' } : { name: l.name, color: (l.color ?? '').replace(/^#/, '') },
        ),
        linkedRefs: [],
      };
    },

    async comment(ctx, { boardPath, ref, text }) {
      const project = projectSegment(boardPath);
      const iid = issueNumber(ref);
      const res = await client.request(client.tokenFor(ctx), 'POST', `/projects/${project}/issues/${iid}/notes`, {
        body: { body: text },
      });
      return { commentId: String(client.parse(CreatedNote, res.data).id) };
    },
  };
}
