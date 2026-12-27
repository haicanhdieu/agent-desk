import { z } from 'zod';
import {
  PluginError,
  withClosingLine,
  type CodePart,
  type ConnectionContext,
  type PluginDeps,
  type PollResult,
  type PrState,
  type RepoInfo,
  type TicketEvent,
} from '@agentdesk/plugin-sdk';
import { createBoardPart } from './board';
import { projectSegment, type GitlabClient } from './client';
import { gitlabPodAccess } from './pod-access';
import { formatIssueRef, formatMergeRequestRef } from './refs';
import { authorIdField, deskUserIdOf, isDeskUser } from './directory';
import { glabRunnerTool } from './runner-tools';
import { REPO_FILE_SEGMENT, FileResponse, createSkillStore, decodeFile, isSafeRef, safeRef } from './skills';
import { authorTrusted } from './webhook';

const MR_REF = /^!([1-9]\d{0,9})$/;
const MAX_REF = 2147483647;
/** What a stored token is worth to a run when the credential names no expiry: the host asks again after this. */
const STORED_TOKEN_TTL_MS = 3_600_000;
/** The longest poll interval a project can pick. */
const MAX_POLL_INTERVAL_MS = 30 * 60_000;
/** The bot user GitLab creates for a group access token. */
const GROUP_TOKEN_USER = /^group_\d+_bot/;
const MAX_MERGE_REQUESTS = 100;
// A username and user id become the commit identity in the run pod, so only what GitLab itself issues gets through.
const GITLAB_USERNAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const GITLAB_USER_ID = /^[0-9]+$/;
/** Developer: the lowest role that can push to a project. */
const DEVELOPER_ACCESS_LEVEL = 30;

const ProjectList = z.array(
  z.object({
    path_with_namespace: z.string().min(1),
    visibility: z.string(),
    default_branch: z.string().nullish(),
    last_activity_at: z.string().nullish(),
  }),
);
const MergeRequest = z.object({
  iid: z.number().int(),
  title: z.string(),
  state: z.string(),
  draft: z.boolean().optional(),
  web_url: z.string(),
  labels: z.array(z.union([z.string(), z.object({ name: z.string().min(1), color: z.string().nullish() })])),
});
/** A merge request's source and target projects: they differ when the source branch is in a fork. */
const MergeRequestSource = z.object({ source_project_id: z.number().int(), target_project_id: z.number().int() });
const MergeRequestFound = z.array(z.object({ iid: z.number().int(), web_url: z.string() }));
const MergeRequestOrigin = z.object({
  web_url: z.string(),
  created_at: z.string(),
  author: z.object({ id: z.number().int(), username: z.string() }),
});
const MergeRequestText = z.object({ description: z.string().nullable() });
const ClosedIssues = z.array(z.object({ iid: z.number().int() }));
const UpdatedList = z.array(z.object({ iid: z.number().int(), updated_at: z.string() }));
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
const CreatedNote = z.object({ id: z.number().int() });

const later = (a: string, b: string): string => (Date.parse(b) > Date.parse(a) ? b : a);

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

/** The number of a merge request ref (`!5`); an issue ref or anything else is null. */
function parseMergeRequestRef(ref: string): number | null {
  const m = MR_REF.exec(ref);
  if (!m?.[1]) return null;
  const n = Number(m[1]);
  return n <= MAX_REF ? n : null;
}

function mergeRequestNumber(ref: string): number {
  const n = parseMergeRequestRef(ref);
  if (n === null) throw new PluginError('not_found');
  return n;
}

function stateOf(mr: { state: string; draft?: boolean | undefined }): PrState | undefined {
  if (mr.state === 'merged') return 'merged';
  if (mr.state === 'closed') return 'closed';
  // `locked` is a merge in progress: still open to everyone watching it.
  if (mr.state === 'opened' || mr.state === 'locked') return mr.draft ? 'draft' : 'open';
  return undefined;
}

/** A merge request link in `glab` output, on any GitLab address: `changeRequestRefOf` checks which one. */
export const MERGE_REQUEST_LINK = 'https?://[\\w.:-]+/[\\w./-]+/-/merge_requests/\\d+';

export function createCodePart(deps: PluginDeps, client: GitlabClient): CodePart {
  const skills = createSkillStore(deps, client);
  const board = createBoardPart(client);
  const unreadable = (): PluginError => new PluginError('unavailable', { reason: 'repo_file_unreadable' });
  const host = new URL(client.config.baseUrl).hostname;
  /** A URL built from a repo path, which is untrusted: a path that is no project path is a rejected promise. */
  const checked = <T>(repoPath: string, build: () => T): Promise<T> => {
    try {
      projectSegment(repoPath);
      return Promise.resolve(build());
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new PluginError('not_found'));
    }
  };

  async function getMergeRequest(
    ctx: ConnectionContext,
    repoPath: string,
    iid: number,
  ): Promise<z.infer<typeof MergeRequest>> {
    const res = await client.request(
      client.tokenFor(ctx),
      'GET',
      `/projects/${projectSegment(repoPath)}/merge_requests/${iid}`,
      { query: { with_labels_details: true } },
    );
    return client.parse(MergeRequest, res.data);
  }

  /** New notes on merge requests since the position. */
  async function pollNotes(
    ctx: ConnectionContext,
    repoPath: string,
    cursor: { since: string; etag: string | null },
  ): Promise<PollResult> {
    const project = projectSegment(repoPath);
    const token = client.tokenFor(ctx);
    const updated = client.parse(
      UpdatedList,
      (
        await client.request(token, 'GET', `/projects/${project}/merge_requests`, {
          query: {
            state: 'all',
            updated_after: cursor.since,
            order_by: 'updated_at',
            sort: 'asc',
            per_page: MAX_MERGE_REQUESTS,
          },
        })
      ).data,
    );
    let since = cursor.since;
    const found: { iid: number; note: z.infer<typeof NoteList>[number] }[] = [];
    for (const mr of updated) {
      since = later(since, mr.updated_at);
      const notes = await client.getPages(
        token,
        `/projects/${project}/merge_requests/${mr.iid}/notes`,
        { order_by: 'created_at', sort: 'asc', per_page: 100 },
        NoteList,
      );
      for (const note of notes) {
        since = later(since, note.updated_at);
        if (note.system === true || Date.parse(note.created_at) < Date.parse(cursor.since)) continue;
        found.push({ iid: mr.iid, note });
      }
    }
    const levels =
      found.length > 0
        ? new Map(
            (await client.getPages(token, `/projects/${project}/members/all`, { per_page: 100 }, MemberList)).map(
              (m) => [m.id, m.access_level],
            ),
          )
        : new Map<number, number>();
    const events: TicketEvent[] = found.map(({ iid, note }) => ({
      deliveryId: `poll-${note.id}`,
      commentId: String(note.id),
      externalId: ctx.externalId,
      path: repoPath,
      ticketRef: formatMergeRequestRef(iid),
      ticketKind: 'pr',
      body: note.body ?? '',
      author: note.author?.username ?? 'ghost',
      ...authorIdField(note.author),
      authorIsDesk: isDeskUser(note.author, deskUserIdOf(ctx)),
      authorTrusted: note.author ? authorTrusted(levels.get(note.author.id)) : false,
      createdAt: note.created_at,
    }));
    return { kind: 'events', events, cursor: { since, etag: null } };
  }

  /** New notes on issues, from their own position. */
  async function pollIssueNotes(
    ctx: ConnectionContext,
    repoPath: string,
    since: string,
  ): Promise<{ since: string; events: TicketEvent[] }> {
    const res = await board.pollEvents(ctx, { boardPath: repoPath, cursor: { since, etag: null } });
    if (res.kind !== 'events') return { since, events: [] };
    return { since: res.cursor.since, events: res.events.map((e) => ({ ...e, ticketKind: 'issue' })) };
  }

  return {
    ...skills,
    commentIdShapes: [
      { kind: 'link', pattern: '#note_(\\d+)' },
      { kind: 'json', field: 'id', whenKey: 'noteable_type' },
    ],
    // From `--help` of the pinned glab (`runner-tools.ts`): `comment` is an alias of `note`; these subcommands of
    // `mr note` and the deprecated resolve flags post no comment.
    commentCommands: ['note', 'comment'].flatMap((verb) => [
      {
        words: ['glab', 'mr', verb],
        notWith: ['-h', '--help', 'delete', 'draft', 'list', 'reopen', 'resolve', 'update', '--resolve', '--unresolve'],
      },
      { words: ['glab', 'issue', verb], notWith: ['-h', '--help'] },
    ]),
    changeRequestCommands: ['create', 'new', 'update'].map((verb) => ({
      words: ['glab', 'mr', verb],
      notWith: ['-h', '--help', '-w', '--web'],
      link: MERGE_REQUEST_LINK,
      ...(verb === 'update'
        ? { ref: `!?\\d+|${MERGE_REQUEST_LINK}` }
        : { creates: true, existing: 'Another open merge request already exists' }),
      otherRepo: ['--repo', '-R'],
    })),
    runnerTools: [glabRunnerTool],

    async listRepos(ctx): Promise<RepoInfo[]> {
      const projects = await client.getPages(
        client.tokenFor(ctx),
        '/projects',
        { membership: true, min_access_level: DEVELOPER_ACCESS_LEVEL, order_by: 'path', sort: 'asc', per_page: 100 },
        ProjectList,
      );
      return projects.map((p) => ({
        repoPath: p.path_with_namespace,
        private: p.visibility !== 'public',
        defaultBranch: p.default_branch ?? 'main',
        updatedAt: p.last_activity_at ?? null,
      }));
    },

    async mintWorkspaceToken(ctx) {
      const token = ctx.credential.token;
      if (!token) throw new PluginError('reauth');
      // A group access token reaches every repo in the group, so it never goes to a run pod.
      const user = await client.currentUser(token);
      if (GROUP_TOKEN_USER.test(user.username)) throw new PluginError('unavailable');
      const expiresAt = ctx.credential.expiresAt ?? new Date(deps.now().getTime() + STORED_TOKEN_TTL_MS).toISOString();
      return { token, expiresAt };
    },

    async podAccess(_ctx, { run, workspaceToken }) {
      return gitlabPodAccess(run, workspaceToken, client.config.baseUrl);
    },

    repoUrl(_ctx, { repoPath }) {
      return checked(repoPath, () => `${client.config.baseUrl}/${repoPath}.git`);
    },

    fileUrlBase(_ctx, { repoPath, ref }) {
      return checked(repoPath, () =>
        ref === ''
          ? null
          : `${client.config.baseUrl}/${repoPath}/-/blob/${ref.split('/').map(encodeURIComponent).join('/')}/`,
      );
    },

    gitCredentialUsername: () => 'oauth2',
    cliTokenEnvName: () => 'GITLAB_TOKEN',
    cliName: () => 'glab',

    checkoutRef({ kind, ref, defaultBranch }) {
      if (kind === 'pr') return `refs/merge-requests/${mergeRequestNumber(ref)}/head`;
      return safeRef(defaultBranch ?? 'main');
    },

    commitIdentity({ login, externalId }) {
      if (!GITLAB_USERNAME.test(login) || !GITLAB_USER_ID.test(externalId)) return null;
      return { name: login, email: `${externalId}-${login}@users.noreply.${host}` };
    },

    async readRepoFile(ctx, t, path) {
      if (path.split('/').some((s) => !REPO_FILE_SEGMENT.test(s) || s === '.' || s === '..')) throw unreadable();
      let data: unknown;
      try {
        data = (
          await client.request(
            client.tokenFor(ctx),
            'GET',
            `/projects/${projectSegment(t.repoPath)}/repository/files/${encodeURIComponent(path)}`,
            { query: { ref: safeRef(t.defaultBranch ?? 'main') } },
          )
        ).data;
      } catch (e) {
        if (e instanceof PluginError && e.code === 'not_found') return null;
        throw e;
      }
      const file = FileResponse.safeParse(data);
      if (!file.success || file.data.encoding !== 'base64') throw unreadable();
      return decodeFile(file.data);
    },

    async changeRequestStates(ctx, { repoPath, refs }) {
      const states: Record<string, PrState> = {};
      // Refs that can never be a merge request are authoritatively absent; they are not sent.
      const unresolved: string[] = [];
      const asked = new Map<number, string[]>();
      for (const ref of refs) {
        const n = parseMergeRequestRef(ref);
        if (n === null) unresolved.push(ref);
        else asked.set(n, [...(asked.get(n) ?? []), ref]);
      }
      for (const [iid, askedRefs] of asked) {
        let state: PrState | undefined;
        try {
          state = stateOf(await getMergeRequest(ctx, repoPath, iid));
        } catch (e) {
          // A merge request that is gone rules on the ask; any other failure leaves it undecided.
          if (!(e instanceof PluginError && e.code === 'not_found')) throw e;
        }
        for (const ref of askedRefs) {
          if (state) states[ref] = state;
          else unresolved.push(ref);
        }
      }
      return { states, unresolved };
    },

    async findChangeRequest(ctx, { repoPath, branch }) {
      // The branch comes from the runner: a name that could be read as an option has no merge request to find.
      if (!isSafeRef(branch)) return null;
      const res = await client.request(
        client.tokenFor(ctx),
        'GET',
        `/projects/${projectSegment(repoPath)}/merge_requests`,
        { query: { source_branch: branch, state: 'opened', per_page: 1 } },
      );
      const mr = client.parse(MergeRequestFound, res.data)[0];
      if (!mr || !isHttps(mr.web_url)) return null;
      return { ref: formatMergeRequestRef(mr.iid), url: mr.web_url };
    },

    async getChangeRequest(ctx, { repoPath, ref }) {
      const iid = mergeRequestNumber(ref);
      const mr = await getMergeRequest(ctx, repoPath, iid);
      const closes = await client.request(
        client.tokenFor(ctx),
        'GET',
        `/projects/${projectSegment(repoPath)}/merge_requests/${iid}/closes_issues`,
      );
      return {
        ref: formatMergeRequestRef(mr.iid),
        kind: 'pr',
        title: mr.title,
        url: mr.web_url,
        labels: mr.labels.map((l) =>
          typeof l === 'string' ? { name: l, color: '' } : { name: l.name, color: (l.color ?? '').replace(/^#/, '') },
        ),
        linkedRefs: client.parse(ClosedIssues, closes.data).map((i) => formatIssueRef(i.iid)),
      };
    },

    async changeRequestSource(ctx, { repoPath, ref }) {
      const iid = mergeRequestNumber(ref);
      const res = await client.request(
        client.tokenFor(ctx),
        'GET',
        `/projects/${projectSegment(repoPath)}/merge_requests/${iid}`,
      );
      const mr = client.parse(MergeRequestSource, res.data);
      return mr.source_project_id === mr.target_project_id ? 'same_repo' : 'fork';
    },

    async ensureChangeRequestLine(ctx, { repoPath, ref, prefix, line, onlyIfMissing }) {
      const iid = mergeRequestNumber(ref);
      const token = client.tokenFor(ctx);
      const path = `/projects/${projectSegment(repoPath)}/merge_requests/${iid}`;
      const res = await client.request(token, 'GET', path);
      const text = client.parse(MergeRequestText, res.data).description ?? '';
      const description = withClosingLine(text, prefix, line, onlyIfMissing);
      if (description !== null) await client.request(token, 'PUT', path, { body: { description } });
    },
    async changeRequestOrigin(ctx, { repoPath, ref }) {
      let res;
      try {
        res = await client.request(
          client.tokenFor(ctx),
          'GET',
          `/projects/${projectSegment(repoPath)}/merge_requests/${mergeRequestNumber(ref)}`,
        );
      } catch (e) {
        if (e instanceof PluginError && e.code === 'not_found') return null;
        throw e;
      }
      const mr = client.parse(MergeRequestOrigin, res.data);
      return {
        url: mr.web_url,
        createdAt: mr.created_at,
        author: mr.author.username,
        authorIsDesk: isDeskUser(mr.author, deskUserIdOf(ctx)),
      };
    },
    changeRequestRefOf({ repoPath, text }) {
      // Project paths are not case sensitive on GitLab.
      const link = `${client.config.baseUrl}/${repoPath}/-/merge_requests/`.toLowerCase();
      const rest = text.toLowerCase().startsWith(link) ? text.slice(link.length) : text;
      const n = parseMergeRequestRef(rest.startsWith('!') ? rest : `!${rest}`);
      return n === null ? null : formatMergeRequestRef(n);
    },

    async commentOnChangeRequest(ctx, { repoPath, ref, text }) {
      const res = await client.request(
        client.tokenFor(ctx),
        'POST',
        `/projects/${projectSegment(repoPath)}/merge_requests/${mergeRequestNumber(ref)}/notes`,
        { body: { body: text } },
      );
      return { commentId: String(client.parse(CreatedNote, res.data).id) };
    },

    async pollChangeRequestEvents(ctx, { repoPath, cursor, issues }) {
      try {
        const merged = await pollNotes(ctx, repoPath, cursor);
        if (!issues || merged.kind !== 'events') return merged;
        // The etag holds the issues' position; one another host left there is no time and is dropped.
        const saved = z.iso.datetime({ offset: true }).safeParse(cursor.etag);
        // With none saved the issues are asked for the first time: `since` is the merge requests' position, which a quiet
        // repository leaves weeks behind, and every old command read from there would start a run. So the first read
        // goes at most the longest poll interval back. Known gap: if it first succeeds more than 30 minutes after the
        // side starts polling, the board moves off the repository, or the upgrade, issue commands older than that
        // window are never read; merge request commands are not affected (ADR-0106).
        const earliest = new Date(deps.now().getTime() - MAX_POLL_INTERVAL_MS).toISOString();
        const from = saved.success ? saved.data : later(earliest, cursor.since);
        const own = await pollIssueNotes(ctx, repoPath, from).catch((e: unknown) => {
          // A refused issue list (a project with issues turned off) is the issues' own result: the merge request
          // events are kept and the issues are asked again from the same position next time.
          if (!(e instanceof PluginError) || (e.upstreamStatus !== 403 && e.upstreamStatus !== 404)) throw e;
          deps.log.warn({ upstreamStatus: e.upstreamStatus }, 'gitlab issues not read');
          return { since: from, events: [] };
        });
        return {
          kind: 'events',
          events: [...merged.events, ...own.events],
          cursor: { since: merged.cursor.since, etag: own.since },
        };
      } catch (e) {
        // A project the credential can no longer see means the access is gone.
        if (e instanceof PluginError && e.code === 'not_found' && e.upstreamStatus === 404) {
          throw new PluginError('reauth', { upstreamStatus: 404 });
        }
        throw e;
      }
    },
  };
}
