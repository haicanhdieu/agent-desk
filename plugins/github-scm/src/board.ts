import { z } from 'zod';
import {
  PluginError,
  type BoardPart,
  type ConnectionContext,
  type PluginDeps,
  type PollResult,
  type TicketEvent,
} from '@agentdesk/plugin-sdk';
import { sameOriginLink, splitRepoPath, type ApiResult, type GithubClient } from './client';
import { formatGithubRef, normalizeLinkedRefs, parseGithubRef } from './refs';
import { authorIdOf, authorTrusted } from './webhook';

const MAX_PAGES = 10;
const MAX_BODY_SCAN = 65_536;
const CLOSING_KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s{1,10}#(\d+)/gi;

/** Same-repo issue numbers named by closing keywords in a PR description (first 65,536 characters).
 *  `owner/repo#n`, URLs and a bare '#n' without a keyword are not matched. Raw strings: normalizeLinkedRefs cleans them. */
export function closingRefsInBody(body: string): string[] {
  const refs: string[] = [];
  for (const m of body.slice(0, MAX_BODY_SCAN).matchAll(CLOSING_KEYWORD)) if (m[1]) refs.push(m[1]);
  return refs;
}

/** Variables only: { owner, repo, number }. Nothing from a ticket is ever interpolated into the query. */
export const CLOSING_ISSUES_QUERY = `query ClosingIssues($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 10) {
        nodes { number repository { nameWithOwner } }
      }
    }
  }
}`;

const ClosingIssuesResponse = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        closingIssuesReferences: z.object({
          nodes: z.array(
            z.object({ number: z.number().int(), repository: z.object({ nameWithOwner: z.string() }) }).nullable(),
          ),
        }),
      }),
    }),
  }),
});

const CommentList = z.array(
  z.object({
    id: z.number(),
    issue_url: z.string(),
    html_url: z.string().nullable().optional(),
    user: z.object({ login: z.string(), id: z.number(), type: z.string().optional() }).nullable(),
    created_at: z.string(),
    updated_at: z.string(),
    author_association: z.string(),
    body: z.string().nullable().optional(),
  }),
);

const IssueBody = z.object({
  number: z.number().int(),
  title: z.string(),
  html_url: z.string(),
  pull_request: z.unknown().optional(),
  body: z.string().nullable().optional(),
  labels: z.array(
    z.union([z.string(), z.object({ name: z.string().optional(), color: z.string().nullable().optional() })]),
  ),
});

const CreatedComment = z.object({ id: z.number() });
const RepoList = z.array(
  z.object({ full_name: z.string(), open_issues_count: z.number().int().nullable().optional() }),
);
const InstallationRepos = z.object({ repositories: RepoList });

/** Issues and pull requests share the comment feed: the comment's own link tells them apart. */
function commentTicketKind(url: string | null | undefined): TicketEvent['ticketKind'] {
  const path = /\/(issues|pull)\/\d+#issuecomment-/.exec(url ?? '')?.[1];
  if (path === undefined) return undefined;
  return path === 'pull' ? 'pr' : 'issue';
}

function ticketNumber(ref: string): number {
  const n = parseGithubRef(ref);
  if (n === null) throw new PluginError('not_found');
  return n;
}

export function createBoardPart(deps: PluginDeps, client: GithubClient): BoardPart {
  /** Same-repo issues GitHub links to a PR. Any failure yields [] and a warn with the error code only. */
  async function closingIssueRefs(
    ctx: ConnectionContext,
    owner: string,
    repo: string,
    number: number,
  ): Promise<string[]> {
    try {
      const res = await client.request(client.authOf(ctx), 'POST', '/graphql', {
        body: { query: CLOSING_ISSUES_QUERY, variables: { owner, repo, number } },
      });
      const parsed = ClosingIssuesResponse.parse(res.data);
      const repoPath = `${owner}/${repo}`.toLowerCase();
      return parsed.data.repository.pullRequest.closingIssuesReferences.nodes.flatMap((n) =>
        n && n.repository.nameWithOwner.toLowerCase() === repoPath ? [String(n.number)] : [],
      );
    } catch (e) {
      deps.log.warn({ err: e instanceof PluginError ? e.code : 'unknown' }, 'ticket links unavailable');
      return [];
    }
  }

  async function listRepos(ctx: ConnectionContext): Promise<ApiResult[]> {
    const auth = client.authOf(ctx);
    const pages: ApiResult[] = [];
    const first = auth.kind === 'bearer' ? '/user/repos' : '/installation/repositories';
    let next: string | undefined = first;
    for (let page = 0; page < MAX_PAGES && next; page++) {
      const res: ApiResult = await client.request(auth, 'GET', next, page === 0 ? { query: { per_page: 100 } } : {});
      pages.push(res);
      next = sameOriginLink(/<([^>]+)>;\s*rel="next"/.exec(res.headers.link ?? '')?.[1]);
    }
    return pages;
  }

  return {
    async listBoards(ctx) {
      const isToken = client.authOf(ctx).kind === 'bearer';
      const repos = (await listRepos(ctx)).flatMap((res) =>
        isToken ? client.parse(RepoList, res.data) : client.parse(InstallationRepos, res.data).repositories,
      );
      return repos.map((r) => ({ path: r.full_name, name: r.full_name, openTickets: r.open_issues_count ?? null }));
    },

    async pollEvents(ctx, { boardPath, cursor }): Promise<PollResult> {
      const { owner, repo } = splitRepoPath(boardPath);
      const auth = client.authOf(ctx);
      const events: TicketEvent[] = [];
      let since = cursor.since;
      let etag: string | null = cursor.etag;
      try {
        let next: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const res: ApiResult = next
            ? await client.request(auth, 'GET', next)
            : await client.request(auth, 'GET', `/repos/${owner}/${repo}/issues/comments`, {
                query: { since: cursor.since, sort: 'updated', direction: 'asc', per_page: 100 },
                accept: [304],
                ...(cursor.etag ? { headers: { 'if-none-match': cursor.etag } } : {}),
              });
          if (res.status === 304) return { kind: 'not_modified' };
          if (page === 0) etag = res.headers.etag ?? null;
          for (const c of client.parse(CommentList, res.data)) {
            if (c.updated_at > since) since = c.updated_at;
            if (Date.parse(c.created_at) < Date.parse(cursor.since)) continue;
            const ticket = parseGithubRef(c.issue_url.slice(c.issue_url.lastIndexOf('/') + 1));
            if (ticket === null) continue;
            const ticketKind = commentTicketKind(c.html_url);
            events.push({
              deliveryId: `poll-${c.id}`,
              commentId: String(c.id),
              externalId: ctx.externalId,
              path: boardPath,
              ticketRef: formatGithubRef(ticket),
              ...(ticketKind ? { ticketKind } : {}),
              body: c.body ?? '',
              author: c.user?.login ?? 'ghost',
              ...authorIdOf(c.user),
              authorTrusted: authorTrusted(c.author_association),
              createdAt: c.created_at,
            });
          }
          next = sameOriginLink(/<([^>]+)>;\s*rel="next"/.exec(res.headers.link ?? '')?.[1]);
          if (!next) break;
        }
      } catch (e) {
        // A repository the credential can no longer see means the access is gone.
        if (e instanceof PluginError && e.code === 'not_found')
          throw new PluginError('reauth', { upstreamStatus: 404 });
        throw e;
      }
      return { kind: 'events', events, cursor: { since, etag: since === cursor.since ? etag : null } };
    },

    async getTicket(ctx, { boardPath, ref }) {
      const { owner, repo } = splitRepoPath(boardPath);
      const number = ticketNumber(ref);
      const res = await client.request(client.authOf(ctx), 'GET', `/repos/${owner}/${repo}/issues/${number}`);
      const t = client.parse(IssueBody, res.data);
      const kind = t.pull_request !== undefined ? 'pr' : 'issue';
      const linkedRefs =
        kind === 'pr'
          ? normalizeLinkedRefs([
              ...closingRefsInBody(t.body ?? ''),
              ...(await closingIssueRefs(ctx, owner, repo, t.number)),
            ])
          : [];
      return {
        ref: formatGithubRef(t.number),
        kind,
        title: t.title,
        url: t.html_url,
        labels: t.labels.flatMap((l) =>
          typeof l === 'string' ? [{ name: l, color: '' }] : l.name ? [{ name: l.name, color: l.color ?? '' }] : [],
        ),
        linkedRefs,
      };
    },

    async comment(ctx, { boardPath, ref, text }) {
      const { owner, repo } = splitRepoPath(boardPath);
      const number = ticketNumber(ref);
      const res = await client.request(
        client.authOf(ctx),
        'POST',
        `/repos/${owner}/${repo}/issues/${number}/comments`,
        {
          body: { body: text },
        },
      );
      return { commentId: String(client.parse(CreatedComment, res.data).id) };
    },
  };
}
