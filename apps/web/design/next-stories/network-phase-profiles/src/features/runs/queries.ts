import {
  PR_STATES_MAX_REFS,
  type AgentActivity,
  type BlockedSitePage,
  type Page,
  type PageQuery,
  type PrState,
  type PrStatesResponse,
  type RunDto,
  type RunEventDto,
  type RunListFilter,
  type RunListItem,
  type RunStatsDto,
  type RunTranscriptResponse,
} from '@agentdesk/contracts';
import { infiniteQueryOptions, keepPreviousData, queryOptions, useQueries } from '@tanstack/react-query';
import { api } from '@/features/api';
import { withPendingNote } from './pending';

/** The transcript's page size (the route's default). */
export const TRANSCRIPT_PAGE_SIZE = 200;

/**
 * A run as cached: the list item plus `statusNote`, a client-only note while a cancel or finish is pending
 * ("Cancelling…"). Server data never carries it; the queryFns re-apply it to fresh data until the run is final
 * (pending.ts).
 */
export type CachedRun = RunListItem & { statusNote?: string };
/** A run without the list-only `ticketRunCount`: what the list rows and the detail have in common. */
export type RunCore = Omit<RunListItem, 'ticketRunCount' | 'linkedTickets'>;
/** A run as cached by the detail query: the full DTO (with the prompt texts) plus `statusNote`. */
export type CachedRunDetail = RunDto & { statusNote?: string };

/** One page of a runs list, as cached. */
export type RunList = Page<CachedRun>;

/** Which page of a runs list: the filter, the exact ticket ref, the search text `q` (matched by the server) and the page. */
export interface RunListParams {
  filter: RunListFilter;
  ticket?: string;
  q?: string;
  page: number;
  pageSize: number;
}

const projectKey = (org: string, projectId: string) => ['org', org, 'projects', projectId] as const;
export const runsKey = (org: string, projectId: string) => [...projectKey(org, projectId), 'runs'] as const;
/** Prefix of every cached `runs.stats` query (one per `since`). */
export const runStatsKey = (org: string, projectId: string) => [...runsKey(org, projectId), 'stats'] as const;

// Runs queries refetch on window focus (as do the connection queries and, for its counts,
// `projectsQueries.detail`).
export const runsQueries = {
  /**
   * One page of the runs matching `filter` (and `ticket`, and `q`), newest first, with the total the server counted. The page
   * is the last part of the key, so every page of every list is covered by the `...'list'` prefix.
   */
  list: (org: string, projectId: string, p: RunListParams) =>
    queryOptions({
      queryKey: [
        ...runsKey(org, projectId),
        'list',
        p.filter,
        p.ticket ?? null,
        p.q ?? null,
        p.page,
        p.pageSize,
      ] as const,
      queryFn: async ({ client }): Promise<RunList> => {
        const res = await api.runs.list({
          params: { projectId },
          query: {
            filter: p.filter,
            page: p.page,
            pageSize: p.pageSize,
            ...(p.ticket !== undefined && { ticket: p.ticket }),
            ...(p.q !== undefined && { q: p.q }),
          },
        });
        return { ...res, items: res.items.map((r) => withPendingNote(client, r)) };
      },
      refetchOnWindowFocus: true,
    }),
  /**
   * The Run list's numbers: chip counts, today's runs since `since` (the start of the local day), the newest idle run
   * and the oldest queued run's number. Applying a status change invalidates it (applyEvents).
   */
  stats: (org: string, projectId: string, since: string) =>
    queryOptions({
      queryKey: [...runStatsKey(org, projectId), since] as const,
      queryFn: async ({ client }): Promise<RunStatsDto> => {
        const stats = await api.runs.stats({ params: { projectId }, query: { since } });
        return { ...stats, idleRun: stats.idleRun && withPendingNote(client, stats.idleRun) };
      },
      refetchOnWindowFocus: true,
    }),
  detail: (org: string, projectId: string, number: number) =>
    queryOptions({
      queryKey: [...runsKey(org, projectId), number] as const,
      queryFn: async ({ client }): Promise<CachedRunDetail> =>
        withPendingNote(client, await api.runs.byNumber({ params: { projectId, number } })),
      refetchOnWindowFocus: true,
    }),
  /**
   * The stored event log; `runs.log` takes the run id, so this goes through the (cached) detail first. A final run's
   * log no longer changes, so with `final` it loads once: never stale, no refetch on focus. Events the run stream
   * added after the fetched ones (higher seq) are kept, so a refetch while streaming never drops them.
   */
  events: (org: string, projectId: string, number: number, final = false) =>
    queryOptions({
      queryKey: [...runsKey(org, projectId), number, 'events'] as const,
      queryFn: async ({ client, queryKey }): Promise<RunEventDto[]> => {
        const run = await client.ensureQueryData(runsQueries.detail(org, projectId, number));
        const log = await api.runs.log({ params: { runId: run.id } });
        const fetchedTo = log.items.reduce((max, e) => Math.max(max, e.seq), 0);
        const live = (client.getQueryData<RunEventDto[]>(queryKey) ?? []).filter((e) => e.seq > fetchedTo);
        return [...log.items, ...live];
      },
      ...(final ? { staleTime: Infinity, refetchOnWindowFocus: false } : { refetchOnWindowFocus: true }),
    }),
  /**
   * The saved transcript, newest page first (pages[0]); each page's `nextBefore` leads to the older one. It goes
   * through the (cached) detail for the run id. Saved text does not change while the run has no pod, so it is never
   * stale and not refetched on focus; useTranscriptReload refetches it when the pod goes away. With `parent`, the
   * thread of the subagent that call started, under the same key so the reload covers it too.
   */
  transcript: (org: string, projectId: string, number: number, parent?: string) =>
    infiniteQueryOptions({
      queryKey: [
        ...runsKey(org, projectId),
        number,
        'transcript',
        ...(parent === undefined ? [] : ['subagent', parent]),
      ] as const,
      queryFn: async ({ client, pageParam }): Promise<RunTranscriptResponse> => {
        const run = await client.ensureQueryData(runsQueries.detail(org, projectId, number));
        return api.runs.transcript({
          params: { runId: run.id },
          query: {
            limit: TRANSCRIPT_PAGE_SIZE,
            ...(pageParam !== undefined && { before: pageParam }),
            ...(parent !== undefined && { parent }),
          },
        });
      },
      initialPageParam: undefined as number | undefined,
      getNextPageParam: (p) => p.nextBefore ?? undefined,
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      // The run may have been resumed and stopped again while this screen was away; useTranscriptReload only sees the
      // area turn while mounted, so a remount refetches instead of showing the cached pages. It runs only while
      // enabled (no pod), so it never fetches for a live run.
      refetchOnMount: 'always',
      // Agent call: no automatic retry. A failed load shows "Couldn't load the transcript" with a Retry button at once,
      // instead of a skeleton for the retry delays; the person's Retry is the retry.
      retry: false,
    }),
  /**
   * The run's activity (current task, tasks, subagents, background jobs) as the API sends it. The key is the one the live
   * patches write to (applyEvents): `['org', orgSlug, 'runs', runId, 'activity']`. A final run's activity does not change,
   * and a live one arrives by stream, so a focus refetch is the only one.
   */
  activity: (org: string, runId: string) => {
    const queryKey = ['org', org, 'runs', runId, 'activity'] as const;
    return queryOptions({
      queryKey,
      // A live snapshot may land while this GET is in flight: a cached activity with a higher rev is newer than the
      // response, so it stays (the stream's own frames apply the same rule).
      queryFn: async ({ client }): Promise<AgentActivity> => {
        const fetched = await api.runs.activity({ params: { runId } });
        const cached = client.getQueryData<AgentActivity>(queryKey);
        return cached !== undefined && cached.rev > fetched.rev ? cached : fetched;
      },
      refetchOnWindowFocus: true,
    });
  },

  /**
   * One page of the sites the run was blocked from, first blocked first. While another page of the same run loads, the
   * last one stays. The route reloads it when the run's count grows.
   */
  blockedSites: (org: string, runId: string, q: PageQuery) =>
    queryOptions({
      queryKey: ['org', org, 'runs', runId, 'blockedSites', q.page, q.pageSize] as const,
      queryFn: (): Promise<BlockedSitePage> => api.runs.blockedSites({ params: { runId }, query: q }),
      placeholderData: (last: BlockedSitePage | undefined, lastQuery) =>
        lastQuery?.queryKey[3] === runId ? last : undefined,
      refetchOnWindowFocus: true,
    }),

  ignored: (org: string, projectId: string, q: PageQuery) =>
    queryOptions({
      queryKey: [...projectKey(org, projectId), 'ignored', q.page, q.pageSize] as const,
      queryFn: () => api.projects.ignored({ params: { projectId }, query: q }),
    }),
};

/** Distinct refs, sorted by number, in groups of at most PR_STATES_MAX_REFS. */
export function prStateChunks(refs: readonly string[]): string[][] {
  const sorted = [...new Set(refs)].sort((a, b) => Number(a) - Number(b));
  const chunks: string[][] = [];
  for (let i = 0; i < sorted.length; i += PR_STATES_MAX_REFS) chunks.push(sorted.slice(i, i + PR_STATES_MAX_REFS));
  return chunks;
}

export const ticketsQueries = {
  /**
   * The live states of PR `refs` (a sorted group, see prStateChunks). Global query defaults apply; the previous group
   * stays on screen while a changed one loads, so an icon does not flash neutral.
   */
  prStates: (org: string, projectId: string, refs: string[]) =>
    queryOptions({
      queryKey: [...projectKey(org, projectId), 'tickets', 'pr-states', refs] as const,
      queryFn: async (): Promise<PrStatesResponse['items']> =>
        (await api.tickets.prStates({ params: { projectId }, query: { ref: refs } })).items,
      placeholderData: keepPreviousData,
    }),
};

/**
 * The states of the refs on screen, merged across groups. A group that is loading or failed adds nothing (the icon
 * stays neutral): it never suspends or throws. No refs send no request.
 */
export function usePrStates(org: string, projectId: string, refs: readonly string[]): ReadonlyMap<string, PrState> {
  return useQueries({
    queries: prStateChunks(refs).map((chunk) => ticketsQueries.prStates(org, projectId, chunk)),
    combine: (results) => {
      const states = new Map<string, PrState>();
      for (const r of results) for (const item of r.data ?? []) states.set(item.ref, item.prState);
      return states;
    },
  });
}
