import { z } from 'zod';
import { PluginError, type BoardPart, type PollResult, type TicketEvent } from '@agentdesk/plugin-sdk';
import { adfToText, textToAdf } from './adf';
import { issueKey, projectKey, type JiraClient } from './client';
import { isoTime } from './webhook';

/** Issues looked at per poll. Later ones are picked up as the cursor moves on (the search is oldest first). */
const MAX_ISSUES = 50;
const MAX_PAGES = 10;
const PAGE_SIZE = 50;

const ProjectPage = z.object({
  values: z.array(z.object({ key: z.string().min(1), name: z.string().min(1) })),
  isLast: z.boolean().optional(),
});
const Count = z.object({ count: z.number().int().nonnegative() });
const Search = z.object({
  issues: z.array(
    z.object({
      key: z.string().min(1),
      fields: z.object({
        updated: z.string(),
        comment: z
          .object({
            comments: z.array(
              z.object({
                id: z.union([z.string(), z.number()]),
                author: z.object({ accountId: z.string().optional(), displayName: z.string().optional() }).nullish(),
                body: z.unknown(),
                created: z.string(),
                updated: z.string().optional(),
              }),
            ),
          })
          .optional(),
      }),
    }),
  ),
});
const IssueBody = z.object({
  key: z.string().min(1),
  fields: z.object({ summary: z.string(), labels: z.array(z.string()).optional() }),
});
const CreatedComment = z.object({ id: z.union([z.string(), z.number()]) });

const later = (a: string, b: string | null): string => (b !== null && Date.parse(b) > Date.parse(a) ? b : a);

export function createBoardPart(client: JiraClient): BoardPart {
  return {
    async listBoards(ctx) {
      const { target } = client.targetFor(ctx);
      const projects: { key: string; name: string }[] = [];
      for (let page = 0, isLast = false; page < MAX_PAGES && !isLast; page++) {
        const res = client.parse(
          ProjectPage,
          (
            await client.request(target, 'GET', '/rest/api/3/project/search', {
              query: { startAt: page * PAGE_SIZE, maxResults: PAGE_SIZE, orderBy: 'key' },
            })
          ).data,
        );
        projects.push(...res.values);
        isLast = res.isLast !== false || res.values.length === 0;
      }
      const boards = [];
      for (const p of projects) {
        let openTickets: number | null = null;
        try {
          const counted = await client.request(target, 'POST', '/rest/api/3/search/approximate-count', {
            body: { jql: `project = "${projectKey(p.key)}" AND statusCategory != Done` },
          });
          openTickets = client.parse(Count, counted.data).count;
        } catch (e) {
          // A count is a nicety: only a credential that no longer works stops the listing.
          if (e instanceof PluginError && e.code === 'reauth') throw e;
        }
        boards.push({ path: p.key, name: p.name, openTickets });
      }
      return boards;
    },

    async pollEvents(ctx, { boardPath, cursor }): Promise<PollResult> {
      const key = projectKey(boardPath);
      const { target } = client.targetFor(ctx);
      const sinceMs = Date.parse(cursor.since);
      const found = client.parse(
        Search,
        (
          await client.request(target, 'POST', '/rest/api/3/search/jql', {
            body: {
              jql: `project = "${key}" AND updated >= ${sinceMs} ORDER BY updated ASC`,
              fields: ['comment', 'updated'],
              maxResults: MAX_ISSUES,
            },
          })
        ).data,
      );
      let since = cursor.since;
      const events: TicketEvent[] = [];
      for (const issue of found.issues) {
        since = later(since, isoTime(issue.fields.updated));
        for (const c of issue.fields.comment?.comments ?? []) {
          const createdAt = isoTime(c.created);
          since = later(since, c.updated ? isoTime(c.updated) : null);
          if (!createdAt || Date.parse(createdAt) < sinceMs) continue;
          events.push({
            deliveryId: `poll-${c.id}`,
            commentId: String(c.id),
            externalId: ctx.externalId,
            path: boardPath,
            ticketRef: issue.key,
            ticketKind: 'issue',
            body: adfToText(c.body),
            author: c.author?.displayName ?? 'unknown',
            ...(c.author?.accountId ? { authorId: c.author.accountId } : {}),
            authorTrusted: true,
            createdAt,
          });
        }
      }
      return { kind: 'events', events, cursor: { since, etag: null } };
    },

    async getTicket(ctx, { boardPath, ref }) {
      const key = issueKey(boardPath, ref);
      const { target, siteUrl } = client.targetFor(ctx);
      const res = await client.request(target, 'GET', `/rest/api/3/issue/${key}`, {
        query: { fields: 'summary,labels' },
      });
      const t = client.parse(IssueBody, res.data);
      return {
        ref: key,
        kind: 'issue',
        title: t.fields.summary,
        url: `${siteUrl}/browse/${key}`,
        labels: (t.fields.labels ?? []).map((name) => ({ name, color: '' })),
        linkedRefs: [],
      };
    },

    async comment(ctx, { boardPath, ref, text }) {
      const key = issueKey(boardPath, ref);
      const { target } = client.targetFor(ctx);
      const res = await client.request(target, 'POST', `/rest/api/3/issue/${key}/comment`, {
        body: { body: textToAdf(text) },
      });
      return { commentId: String(client.parse(CreatedComment, res.data).id) };
    },
  };
}
