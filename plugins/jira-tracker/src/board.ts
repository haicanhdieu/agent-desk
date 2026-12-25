import { z } from 'zod';
import { PluginError, type BoardPart, type PollResult, type TicketEvent } from '@agentdesk/plugin-sdk';
import { adfToText, textToAdf } from './adf';
import { issueKey, projectKey, type JiraClient } from './client';
import { jiraPodAccess } from './pod-access';
import { atlassianAuthorId, isDeskAccount } from './directory';
import { isoTime } from './webhook';

/** Pages of issues read per poll. Later ones are picked up as the cursor moves on (the search is oldest first). */
const MAX_PAGES = 10;
/** How far before the cursor each poll reads again. */
const POLL_OVERLAP_MS = 5 * 60_000;
// Cursor marker (in `etag`) for a poll that stopped at the page cap with more issues left.
const CAPPED = 'page-cap';
/** Newest comments read from an issue whose search result was cut short. */
const MAX_COMMENTS = 100;
const PAGE_SIZE = 50;
/** Projects whose open count is read when listing boards, and how many counts run at once. */
const MAX_COUNTED = 25;
const COUNT_PARALLEL = 5;

const ProjectPage = z.object({
  values: z.array(z.object({ key: z.string().min(1), name: z.string().min(1) })),
  isLast: z.boolean().optional(),
});
const Count = z.object({ count: z.number().int().nonnegative() });
const IssueComment = z.object({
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
  updated: z.string().optional(),
});
const CommentPage = z.object({ comments: z.array(IssueComment) });
const Search = z.object({
  nextPageToken: z.string().nullish(),
  issues: z.array(
    z.object({
      key: z.string().min(1),
      fields: z.object({
        updated: z.string(),
        comment: z
          .object({ total: z.number().int().nonnegative().optional(), comments: z.array(IssueComment) })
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
    async podAccess(ctx, { run }) {
      return jiraPodAccess(ctx, run);
    },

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
      // Counts are a nicety, so they are capped, run a few at a time, and stop at the first rate limit; the rest show
      // an unknown count. Only a credential that no longer works stops the listing.
      const boards = projects.map((p) => ({ path: p.key, name: p.name, openTickets: null as number | null }));
      let next = 0;
      let limited = false;
      const countOne = async (): Promise<void> => {
        for (let i = next++; i < Math.min(boards.length, MAX_COUNTED) && !limited; i = next++) {
          const p = projects[i];
          const entry = boards[i];
          if (!p || !entry) continue;
          try {
            const counted = await client.request(target, 'POST', '/rest/api/3/search/approximate-count', {
              body: { jql: `project = "${projectKey(p.key)}" AND statusCategory != Done` },
            });
            entry.openTickets = client.parse(Count, counted.data).count;
          } catch (e) {
            if (e instanceof PluginError && e.code === 'reauth') throw e;
            if (e instanceof PluginError && e.code === 'rate_limited') limited = true;
          }
        }
      };
      await Promise.all(Array.from({ length: COUNT_PARALLEL }, countOne));
      return boards;
    },

    async pollEvents(ctx, { boardPath, cursor }): Promise<PollResult> {
      const key = projectKey(boardPath);
      const { target } = client.targetFor(ctx);
      // Jira's `updated` filter has minute precision and search lags, so each poll re-reads the last few minutes. The
      // overlapped comments carry stable delivery ids and the intake keeps one run per comment.
      // After a poll that hit the page cap the cursor is marked, and the next poll starts exactly at it: a burst of
      // more than a cap's worth of updates inside the overlap would otherwise be re-read forever and never advance.
      // Only the search starts there: comments keep the full look-back, since an issue in the unread tail may have a
      // comment older than the cursor, and the delivery ids keep the re-read ones from running twice.
      const commentFloorMs = Date.parse(cursor.since) - POLL_OVERLAP_MS;
      const sinceMs = cursor.etag === CAPPED ? Date.parse(cursor.since) : commentFloorMs;
      let since = cursor.since;
      const events: TicketEvent[] = [];
      const seen = new Set<string>();
      let pageToken: string | undefined;
      let capped = false;
      // A failure on any page (a rate limit included) rejects the whole poll, so the cursor does not move and the next
      // poll reads the same window again. Past the page cap the cursor stays at the last issue read in full.
      for (let page = 0; page < MAX_PAGES; page++) {
        const found = client.parse(
          Search,
          (
            await client.request(target, 'POST', '/rest/api/3/search/jql', {
              body: {
                jql: `project = "${key}" AND updated >= ${sinceMs} ORDER BY updated ASC`,
                fields: ['comment', 'updated'],
                maxResults: PAGE_SIZE,
                ...(pageToken ? { nextPageToken: pageToken } : {}),
              },
            })
          ).data,
        );
        for (const issue of found.issues) {
          since = later(since, isoTime(issue.fields.updated));
          let comments = issue.fields.comment?.comments ?? [];
          // Jira cuts the comments embedded in a search result on a busy issue, and the cut drops the newest: read them.
          const total = issue.fields.comment?.total;
          if (total !== undefined && total > comments.length) {
            const res = await client.request(
              target,
              'GET',
              `/rest/api/3/issue/${issueKey(boardPath, issue.key)}/comment`,
              {
                query: { orderBy: '-created', maxResults: MAX_COMMENTS },
              },
            );
            comments = client.parse(CommentPage, res.data).comments;
          }
          for (const c of comments) {
            const createdAt = isoTime(c.created);
            since = later(since, c.updated ? isoTime(c.updated) : null);
            if (!createdAt || Date.parse(createdAt) < commentFloorMs || seen.has(String(c.id))) continue;
            seen.add(String(c.id));
            const authorId = atlassianAuthorId(c.author);
            events.push({
              deliveryId: `poll-${c.id}`,
              commentId: String(c.id),
              externalId: ctx.externalId,
              path: boardPath,
              ticketRef: issue.key,
              ticketKind: 'issue',
              body: adfToText(c.body),
              author: c.author?.displayName ?? 'unknown',
              ...(authorId ? { authorId } : {}),
              authorIsDesk: isDeskAccount(c.author, ctx.externalId),
              authorTrusted: true,
              createdAt,
            });
          }
        }
        pageToken = found.nextPageToken ?? undefined;
        if (!pageToken || found.issues.length === 0) break;
        if (page === MAX_PAGES - 1) capped = true;
      }
      return { kind: 'events', events, cursor: { since, etag: capped ? CAPPED : null } };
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
