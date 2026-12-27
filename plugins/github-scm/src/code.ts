import { z } from 'zod';
import {
  PluginError,
  withClosingLine,
  type CodePart,
  type ConnectionContext,
  type PluginDeps,
  type PrState,
  type RepoInfo,
} from '@agentdesk/plugin-sdk';
import { createBoardPart } from './board';
import { sameOriginLink, splitRepoPath, type ApiResult, type GithubClient } from './client';
import { githubPodAccess } from './pod-access';
import { formatGithubRef, parseGithubRef } from './refs';
import {
  FileResponse,
  REPO_FILE_SEGMENT,
  createSkillStore,
  decodeFile,
  isSafeRef,
  pathSegments,
  safeRef,
} from './skills';

const MAX_PAGES = 10;
const DIGITS = /^\d+$/;
/** What a stored token is worth to a run: it does not expire on our side, so the host asks again after this. */
const STORED_TOKEN_TTL_MS = 3_600_000;
// A login and user id become env values in the run pod, so only what GitHub itself issues may get through.
const GITHUB_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$/;
const GITHUB_USER_ID = /^[0-9]+$/;

const RepoList = z.array(
  z.object({
    full_name: z.string(),
    private: z.boolean(),
    default_branch: z.string(),
    updated_at: z.string().nullish(),
  }),
);
const InstallationRepos = z.object({ repositories: RepoList });
const TokenResponse = z.object({ token: z.string().min(1), expires_at: z.string() });
const PullList = z.array(z.object({ number: z.number().int(), html_url: z.string() }));
const PullBody = z.object({ body: z.string().nullable() });
const PullOrigin = z.object({
  html_url: z.string(),
  created_at: z.string(),
  user: z.object({ login: z.string() }).nullable(),
});
/** A pull request's head and base repositories; GitHub answers `head.repo: null` once a fork is deleted. */
const PullSource = z.object({
  head: z.object({ repo: z.object({ id: z.number().int() }).nullable() }),
  base: z.object({ repo: z.object({ id: z.number().int() }) }),
});

const PrStateNode = z.object({
  number: z.number().int(),
  state: z.string(),
  isDraft: z.boolean(),
  merged: z.boolean(),
});
const GraphqlBody = z.object({
  data: z.object({ repository: z.record(z.string(), z.unknown()) }).nullish(),
  errors: z.unknown().optional(),
});
const GraphqlErrors = z.array(z.object({ type: z.string().optional(), path: z.array(z.unknown()).optional() }));
type GraphqlError = z.infer<typeof GraphqlErrors>[number];

/** The errors next to a GraphQL answer; ones that cannot be read count as a single error naming no node. */
function graphqlErrors(raw: unknown): GraphqlError[] {
  if (raw === undefined) return [];
  const parsed = GraphqlErrors.safeParse(raw);
  return parsed.success ? parsed.data : [{}];
}

/** A pull request link in `gh` output. */
export const PULL_LINK = 'https://github\\.com/[\\w.-]+/[\\w.-]+/pull/\\d+';

/**
 * `query PrStates($owner, $repo, $n0 … ) { repository(...) { p0: pullRequest(number: $n0) { … } … } }`. Variables only:
 * nothing from a ticket is ever interpolated into the query.
 */
export function prStatesQuery(count: number): string {
  const vars = Array.from({ length: count }, (_, i) => `$n${i}: Int!`).join(', ');
  const nodes = Array.from(
    { length: count },
    (_, i) => `p${i}: pullRequest(number: $n${i}) { number state isDraft merged }`,
  ).join(' ');
  return `query PrStates($owner: String!, $repo: String!${count ? ', ' : ''}${vars}) { repository(owner: $owner, name: $repo) { ${nodes} } }`;
}

function prStateOf(node: { state: string; isDraft: boolean; merged: boolean }): PrState | undefined {
  if (node.merged || node.state === 'MERGED') return 'merged';
  if (node.state === 'CLOSED') return 'closed';
  if (node.state === 'OPEN') return node.isDraft ? 'draft' : 'open';
  return undefined;
}

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function createCodePart(deps: PluginDeps, client: GithubClient): CodePart {
  // A GitHub PR is an issue with a pull_request key, so its read, comment and comment feed are the issue endpoints
  // the board part already speaks.
  const board = createBoardPart(deps, client);
  const skills = createSkillStore(deps, client);
  const unreadable = (): PluginError => new PluginError('unavailable', { reason: 'repo_file_unreadable' });

  async function readFile(
    ctx: ConnectionContext,
    t: { repoPath: string; defaultBranch?: string },
    path: string,
  ): Promise<unknown> {
    const { owner, repo } = splitRepoPath(t.repoPath);
    const ref = safeRef(t.defaultBranch ?? 'main');
    try {
      const res = await client.request(
        client.authOf(ctx),
        'GET',
        `/repos/${owner}/${repo}/contents/${pathSegments(path)}`,
        { query: { ref } },
      );
      return res.data;
    } catch (e) {
      if (e instanceof PluginError && e.code === 'not_found') return null;
      throw e;
    }
  }

  return {
    ...skills,
    commentIdShapes: [
      { kind: 'link', pattern: '#issuecomment-(\\d+)' },
      { kind: 'json', field: 'id', whenKey: 'issue_url' },
    ],
    // From `gh pr|issue comment --help` of the pinned version: these open a browser or delete, and post nothing.
    commentCommands: ['pr', 'issue'].map((kind) => ({
      words: ['gh', kind, 'comment'],
      notWith: ['--web', '-w', '--delete-last'],
    })),
    changeRequestCommands: ['create', 'new', 'revert', 'edit'].map((verb) => ({
      words: ['gh', 'pr', verb],
      notWith: ['--web', '-w', '--dry-run', '--help'],
      link: PULL_LINK,
      // Only `edit` takes the number or link of what it touches (`revert` names the one it reverts); a branch name is
      // not reported.
      ...(verb === 'edit'
        ? { ref: `#?\\d+|${PULL_LINK}` }
        : { creates: true, existing: 'a pull request for branch .+ into branch .+ already exists' }),
      otherRepo: ['--repo', '-R', 'GH_REPO'],
    })),
    runnerTools: [], // `gh` stays baked into the runner image

    async listRepos(ctx): Promise<RepoInfo[]> {
      const auth = client.authOf(ctx);
      const isToken = auth.kind === 'bearer';
      const repos: RepoInfo[] = [];
      let next: string | undefined = isToken ? '/user/repos' : '/installation/repositories';
      for (let page = 0; page < MAX_PAGES && next; page++) {
        const res: ApiResult = await client.request(auth, 'GET', next, page === 0 ? { query: { per_page: 100 } } : {});
        const items = isToken
          ? client.parse(RepoList, res.data)
          : client.parse(InstallationRepos, res.data).repositories;
        for (const r of items) {
          repos.push({
            repoPath: r.full_name,
            private: r.private,
            defaultBranch: r.default_branch,
            updatedAt: r.updated_at ?? null,
          });
        }
        next = sameOriginLink(/<([^>]+)>;\s*rel="next"/.exec(res.headers.link ?? '')?.[1]);
      }
      return repos;
    },

    async podAccess(_ctx, { run, workspaceToken }) {
      return githubPodAccess(run, workspaceToken);
    },

    async mintWorkspaceToken(ctx, { repoPath }) {
      const { repo } = splitRepoPath(repoPath);
      // Token and person connections run as the stored token itself.
      const stored = ctx.credential.token;
      if (stored)
        return { token: stored, expiresAt: new Date(deps.now().getTime() + STORED_TOKEN_TTL_MS).toISOString() };
      if (!DIGITS.test(ctx.externalId)) throw new PluginError('reauth');
      const app = client.appAuthOf(ctx);
      let res: ApiResult;
      try {
        res = await client.request(app, 'POST', `/app/installations/${ctx.externalId}/access_tokens`, {
          body: {
            repositories: [repo],
            permissions: { contents: 'write', pull_requests: 'write', issues: 'write' },
          },
        });
      } catch (e) {
        // The installation was removed or suspended: the owner has to reconnect.
        if (e instanceof PluginError && e.code === 'not_found')
          throw new PluginError('reauth', { upstreamStatus: 404 });
        throw e;
      }
      const minted = client.parse(TokenResponse, res.data);
      return { token: minted.token, expiresAt: minted.expires_at };
    },

    repoUrl(_ctx, { repoPath }) {
      const { owner, repo } = splitRepoPath(repoPath);
      return Promise.resolve(`https://github.com/${owner}/${repo}.git`);
    },

    fileUrlBase(_ctx, { repoPath, ref }) {
      const { owner, repo } = splitRepoPath(repoPath);
      return Promise.resolve(ref === '' ? null : `https://github.com/${owner}/${repo}/blob/${pathSegments(ref)}/`);
    },

    gitCredentialUsername: () => 'x-access-token',
    cliTokenEnvName: () => 'GH_TOKEN',
    cliName: () => 'gh',

    checkoutRef({ kind, ref, defaultBranch }) {
      if (kind === 'pr') {
        const n = parseGithubRef(ref);
        if (n === null) throw new PluginError('not_found');
        return `refs/pull/${n}/head`;
      }
      return safeRef(defaultBranch ?? 'main');
    },

    commitIdentity({ login, externalId }) {
      if (!GITHUB_LOGIN.test(login) || !GITHUB_USER_ID.test(externalId)) return null;
      return { name: login, email: `${externalId}+${login}@users.noreply.github.com` };
    },

    async readRepoFile(ctx, t, path) {
      if (path.split('/').some((s) => !REPO_FILE_SEGMENT.test(s) || s === '.' || s === '..')) throw unreadable();
      const data = await readFile(ctx, t, path);
      if (data === null) return null;
      if (Array.isArray(data)) throw unreadable();
      const file = FileResponse.safeParse(data);
      // Files over 1 MB come back with encoding "none" and no content.
      if (!file.success || file.data.encoding !== 'base64') throw unreadable();
      return decodeFile(file.data);
    },

    async changeRequestStates(ctx, { repoPath, refs }) {
      const { owner, repo } = splitRepoPath(repoPath);
      const states: Record<string, PrState> = {};
      // Refs that can never be a PR number are authoritatively absent; they are not sent.
      const unresolved: string[] = [];
      const asked = new Map<number, string[]>();
      for (const ref of refs) {
        const n = parseGithubRef(ref);
        if (n === null) unresolved.push(ref);
        else asked.set(n, [...(asked.get(n) ?? []), ref]);
      }
      const numbers = [...asked.keys()];
      if (numbers.length === 0) return { states, unresolved };

      const variables: Record<string, string | number> = { owner, repo };
      numbers.forEach((n, i) => (variables[`n${i}`] = n));
      const res = await client.request(client.authOf(ctx), 'POST', '/graphql', {
        body: { query: prStatesQuery(numbers.length), variables },
      });
      const body = client.parse(GraphqlBody, res.data);
      if (!body.data) throw new PluginError('unavailable');

      // Aliases (p0..pN) GitHub reported NOT_FOUND for, and whether any other error leaves a missing ref undecided.
      const notFound = new Set<string>();
      let undecided: Set<string> | 'all' = new Set();
      // GraphQL answers 200 with `errors` next to partial data; errors that cannot be read count as one that cannot be
      // attributed to a node.
      const errors = graphqlErrors(body.errors);
      const partialAnswer = errors.length > 0;
      if (partialAnswer) deps.log.warn({ errors: errors.length }, 'pr states partial');
      for (const err of errors) {
        const alias = err.path?.[0] === 'repository' ? err.path[1] : undefined;
        if (typeof alias !== 'string') undecided = 'all';
        else if (err.type === 'NOT_FOUND') notFound.add(alias);
        else if (undecided !== 'all') undecided.add(alias);
      }

      for (const value of Object.values(body.data.repository)) {
        const node = PrStateNode.safeParse(value);
        if (!node.success) continue;
        const state = prStateOf(node.data);
        if (!state) continue;
        for (const ref of asked.get(node.data.number) ?? []) states[ref] = state;
      }
      numbers.forEach((n, i) => {
        const missing = (asked.get(n) ?? []).filter((ref) => !(ref in states));
        if (missing.length === 0) return;
        const alias = `p${i}`;
        // A complete answer rules on every ask. In a partial one only a lone NOT_FOUND on the node does.
        if (!partialAnswer || (undecided !== 'all' && notFound.has(alias) && !undecided.has(alias))) {
          unresolved.push(...missing);
        }
      });
      return { states, unresolved };
    },

    async findChangeRequest(ctx, { repoPath, branch }) {
      const { owner, repo } = splitRepoPath(repoPath);
      // The branch comes from the runner: a name that could be read as an option has no change request to find.
      if (!isSafeRef(branch)) return null;
      const res = await client.request(client.authOf(ctx), 'GET', `/repos/${owner}/${repo}/pulls`, {
        query: { head: `${owner}:${branch}`, state: 'open', per_page: 1 },
      });
      const pr = client.parse(PullList, res.data)[0];
      if (!pr || !isHttps(pr.html_url)) return null;
      return { ref: formatGithubRef(pr.number), url: pr.html_url };
    },

    getChangeRequest: (ctx, { repoPath, ref }) => board.getTicket(ctx, { boardPath: repoPath, ref }),

    async changeRequestSource(ctx, { repoPath, ref }) {
      const { owner, repo } = splitRepoPath(repoPath);
      const n = parseGithubRef(ref);
      if (n === null) throw new PluginError('not_found');
      const res = await client.request(client.authOf(ctx), 'GET', `/repos/${owner}/${repo}/pulls/${n}`);
      const pr = client.parse(PullSource, res.data);
      // Compared by repository id, which a rename or transfer keeps; a deleted fork has no head repository at all.
      return pr.head.repo !== null && pr.head.repo.id === pr.base.repo.id ? 'same_repo' : 'fork';
    },
    async changeRequestOrigin(ctx, { repoPath, ref }) {
      const { owner, repo } = splitRepoPath(repoPath);
      const n = parseGithubRef(ref);
      if (n === null) return null;
      let res;
      try {
        res = await client.request(client.authOf(ctx), 'GET', `/repos/${owner}/${repo}/pulls/${n}`);
      } catch (e) {
        if (e instanceof PluginError && e.code === 'not_found') return null;
        throw e;
      }
      const pr = client.parse(PullOrigin, res.data);
      // The author as a ticket event names it (`board.ts`), so the desk is recognised the same way.
      return { url: pr.html_url, createdAt: pr.created_at, author: pr.user?.login ?? 'ghost' };
    },
    async ensureChangeRequestLine(ctx, { repoPath, ref, prefix, line, onlyIfMissing }) {
      const { owner, repo } = splitRepoPath(repoPath);
      const n = parseGithubRef(ref);
      if (n === null) throw new PluginError('not_found');
      const auth = client.authOf(ctx);
      const path = `/repos/${owner}/${repo}/pulls/${n}`;
      const res = await client.request(auth, 'GET', path);
      const body = withClosingLine(client.parse(PullBody, res.data).body ?? '', prefix, line, onlyIfMissing);
      if (body !== null) await client.request(auth, 'PATCH', path, { body: { body } });
    },
    changeRequestRefOf({ repoPath, text }) {
      // Owner and repository names are not case sensitive on GitHub.
      const link = `https://github.com/${repoPath}/pull/`.toLowerCase();
      const n = parseGithubRef(text.toLowerCase().startsWith(link) ? text.slice(link.length) : text);
      return n === null ? null : formatGithubRef(n);
    },

    commentOnChangeRequest: (ctx, { repoPath, ref, text }) => board.comment(ctx, { boardPath: repoPath, ref, text }),
    async pollChangeRequestEvents(ctx, { repoPath, cursor, issues }) {
      const res = await board.pollEvents(ctx, { boardPath: repoPath, cursor });
      if (issues || res.kind !== 'events') return res;
      return { ...res, events: res.events.filter((e) => e.ticketKind !== 'issue') };
    },
  };
}
