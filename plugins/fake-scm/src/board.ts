import {
  PluginError,
  type BoardPart,
  type ConnectionContext,
  type Ticket,
  type TicketEvent,
} from '@agentdesk/plugin-sdk';
import { DEFAULT_FAKE_HOSTS_PORT, fakeBoardPodAccess } from './pod-access';
import { FAKE_REPOS, formatTicketRef, parseTicketNumber, type FakeStore, type StoredComment } from './store';

const MAX_LINKED_REFS = 10;

/** Ticket numbers as `#N`, deduplicated, ascending, at most MAX_LINKED_REFS. */
function linkedRefs(numbers: readonly number[]): string[] {
  return [...new Set(numbers)]
    .filter((n) => Number.isSafeInteger(n) && n >= 1)
    .sort((a, b) => a - b)
    .slice(0, MAX_LINKED_REFS)
    .map((n) => `#${n}`);
}

/** A PR's linked issues as refs: its own `linked` plus the issues whose `linked` lists it; [] for an issue. */
export async function linkedRefsOf(
  store: FakeStore,
  t: { kind: string; repoPath: string; number: number; linked?: readonly number[] | undefined },
): Promise<string[]> {
  if (t.kind !== 'pr') return [];
  return linkedRefs([
    ...(t.linked ?? []),
    ...(await store.listTickets())
      .filter((o) => o.kind === 'issue' && o.repoPath === t.repoPath && o.linked?.includes(t.number))
      .map((o) => o.number),
  ]);
}

/** The event of one stored comment; `ticketKind` is set when the ticket is known. */
export async function toEvents(
  store: FakeStore,
  ctx: ConnectionContext,
  comments: StoredComment[],
): Promise<TicketEvent[]> {
  const tickets = await store.listTickets();
  return comments.map((c) => {
    const n = parseTicketNumber(c.ticketRef);
    const t = n === null ? undefined : tickets.find((x) => x.repoPath === c.repoPath && x.number === n);
    return {
      deliveryId: `poll-${c.id}`,
      commentId: c.id,
      externalId: ctx.externalId,
      path: c.repoPath,
      ticketRef: t ? formatTicketRef(t) : c.ticketRef,
      ...(t ? { ticketKind: t.kind } : {}),
      body: c.body,
      author: c.author,
      ...(c.authorId && c.authorKind === 'user' ? { authorId: c.authorId } : {}),
      authorTrusted: c.trusted,
      createdAt: c.createdAt,
    };
  });
}

/**
 * Comments in a repo newer than `since`, split by whether their ticket is a PR (the code side polls those);
 * `'any'` returns both.
 */
export async function newComments(
  store: FakeStore,
  repoPath: string,
  since: string,
  pr: boolean | 'any',
): Promise<StoredComment[]> {
  const tickets = await store.listTickets();
  return (await store.listComments()).filter((c) => {
    if (c.repoPath !== repoPath || !(Date.parse(c.createdAt) > Date.parse(since))) return false;
    const n = parseTicketNumber(c.ticketRef);
    const t = n === null ? undefined : tickets.find((x) => x.repoPath === c.repoPath && x.number === n);
    return pr === 'any' || (t?.kind === 'pr') === pr;
  });
}

/**
 * `includeChangeRequests`: the board polls the PR comments too, like a GitHub connection whose one poll covers issues
 * and pull requests. A project on one connection polls only its board side, so without it no PR comment is read.
 */
export function createBoardPart(
  store: FakeStore,
  opts: { includeChangeRequests?: boolean; hostsPort?: number } = {},
): BoardPart {
  return {
    async listBoards(ctx) {
      await store.assertActive(ctx.externalId);
      const tickets = await store.listTickets();
      return FAKE_REPOS.map((path) => ({
        path,
        name: path,
        openTickets: tickets.filter((t) => t.repoPath === path && t.kind === 'issue').length,
      }));
    },

    async pollEvents(ctx, { boardPath, cursor }) {
      await store.assertActive(ctx.externalId);
      const all = await newComments(store, boardPath, cursor.since, opts.includeChangeRequests ? 'any' : false);
      const since = all.reduce((m, c) => (c.createdAt > m ? c.createdAt : m), cursor.since);
      return { kind: 'events', events: await toEvents(store, ctx, all), cursor: { since, etag: null } };
    },

    async getTicket(ctx, { boardPath, ref }): Promise<Ticket> {
      await store.assertActive(ctx.externalId);
      const n = parseTicketNumber(ref);
      const t = n === null ? undefined : await store.getTicket(boardPath, n);
      if (!t) throw new PluginError('not_found');
      const linked = await linkedRefsOf(store, t);
      return {
        ref: formatTicketRef(t),
        kind: t.kind,
        title: t.title,
        url:
          t.kind === 'pr'
            ? `https://localhost:${opts.hostsPort ?? DEFAULT_FAKE_HOSTS_PORT}/fake/${t.repoPath}/pulls/${t.number}`
            : `http://fake.invalid/${t.repoPath}/issues/${t.number}`,
        labels: t.labels,
        linkedRefs: linked,
      };
    },

    /** The pod reads the fake board with the connection's key (or pasted token), as a Trello pod does (ADR 0107). */
    podEnv(ctx): Record<string, string> {
      const secret = ctx.credential.apiKey ?? ctx.credential.token;
      return secret ? { FAKE_BOARD_TOKEN: secret } : {};
    },

    async podAccess(ctx, { run }) {
      return fakeBoardPodAccess({ ctx, run, hostsPort: opts.hostsPort ?? DEFAULT_FAKE_HOSTS_PORT });
    },

    async comment(ctx, { boardPath, ref, text }) {
      await store.assertActive(ctx.externalId);
      return { commentId: await store.postBotComment(boardPath, await store.canonicalRef(boardPath, ref), text) };
    },
  };
}
