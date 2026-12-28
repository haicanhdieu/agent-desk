import {
  RunListFilter,
  type ActivityItem,
  type AgentActivity,
  type ProjectDto,
  type RunActivityEvent,
  type ProjectRunEvent,
  type RunEventDto,
  type RunStatus,
  type RunStatusEvent,
} from '@agentdesk/contracts';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { projectsListKey, projectsQueries } from '@/features/projects/queries';
import { isFinal } from './map';
import { clearPendingAction } from './pending';
import { runStatsKey, runsKey, runsQueries, type RunCore, type RunList } from './queries';

// Applying realtime messages to the Query cache. Both streams patch through `applyRunStatus`, which
// is idempotent: the run stream and the project stream deliver the same status change, and the second one finds the
// cache already patched (so project counts move once).

/** Inserts `e` by `seq`; a `seq` already in the list (a replayed backlog after a reconnect) is ignored. */
export function applyRunEvent(list: RunEventDto[], e: RunEventDto): RunEventDto[] {
  const last = list.at(-1);
  if (last === undefined || last.seq < e.seq) return [...list, e];
  if (list.some((x) => x.seq === e.seq)) return list;
  const at = list.findIndex((x) => x.seq > e.seq);
  return [...list.slice(0, at), e, ...list.slice(at)];
}

/** The highest `seq` in a run's events list (0 for none). */
export const lastSeqOf = (list: RunEventDto[] | undefined): number =>
  (list ?? []).reduce((max, e) => Math.max(max, e.seq), 0);

/** A status change: from the run stream (with exit code and reason) or the project stream (without). */
export type StatusChange = RunStatusEvent | ProjectRunEvent;

/** The run stream's change carries the whole run row's state; the project stream's has only the status. */
const isFullChange = (e: StatusChange): e is RunStatusEvent => 'sessionEndingAt' in e;

const listsKey = (org: string, projectId: string) => [...runsKey(org, projectId), 'list'] as const;

/**
 * The run with the new status. Timestamps the event does not carry are approximated with the client clock (the
 * detail is refetched when the run ends); a pending note ("Cancelling…") rides along.
 */
function patched<T extends RunCore>(run: T, e: StatusChange): T {
  const at = new Date().toISOString();
  const status = e.status;
  return {
    ...run,
    status,
    ...('exitCode' in e && {
      exitCode: e.exitCode,
      failureReason: e.failureReason,
    }),
    startedAt: run.startedAt ?? (status === 'queued' ? null : at),
    // The run stream carries the agent's state; the project stream does not, so those leave it as cached.
    ...('waitingOn' in e && { waitingOn: e.waitingOn, agentNote: e.agentNote }),
    // Likewise the kept session (ADR 0108): set when the run parks, cleared when it resumes.
    ...('pausedAt' in e && { pausedAt: e.pausedAt, sessionExpiresAt: e.sessionExpiresAt }),
    // The project stream carries the note and the one-line activity; the run stream's full change has its own note.
    ...('activityRev' in e && { agentNote: e.agentNote, activity: e.activity }),
    // While the idle timer ends the live session, and why a run parked; the project stream does not carry them.
    ...('sessionEndingAt' in e && {
      sessionEndingAt: e.sessionEndingAt,
      pauseReason: e.pauseReason,
      reopenedAt: e.reopenedAt,
      idleEndsAt: e.idleEndsAt,
      sessionExtensionsLeft: e.sessionExtensionsLeft,
    }),
    idleSince: status === 'idle' || status === 'done' ? (run.idleSince ?? at) : null,
    finishedAt: isFinal(status) ? (run.finishedAt ?? at) : null,
  };
}

const matches = (filter: RunListFilter, status: RunStatus): boolean => {
  switch (filter) {
    case 'needs_you':
      // The same rule as the project's needs-you count (countedIn).
      return status === 'idle' || status === 'paused';
    case 'active':
      return status === 'starting' || status === 'running' || status === 'idle' || status === 'done';
    case 'queued':
      return status === 'queued';
    case 'ended':
      return isFinal(status);
    case 'all':
      return true;
  }
};

type CountKey = keyof ProjectDto['counts'];
const COUNT_KEYS: readonly CountKey[] = ['needsYou', 'running', 'queued'];

/** Whether a run with `status` is in a project count, as the API counts: `running` is every live job, idle included. */
const countedIn = (key: CountKey, status: RunStatus): boolean => {
  switch (key) {
    case 'needsYou':
      // The `needs_you` list: a paused run waits for a person too (it has no pod, so it is not in `running`).
      return status === 'idle' || status === 'paused';
    case 'running':
      return status === 'starting' || status === 'running' || status === 'idle' || status === 'done';
    case 'queued':
      return status === 'queued';
  }
};

/** The run as cached, from its detail or any runs list row. */
function cachedRun(qc: QueryClient, org: string, projectId: string, e: StatusChange): RunCore | undefined {
  const detail = qc.getQueryData(runsQueries.detail(org, projectId, e.number).queryKey);
  if (detail) return detail;
  for (const [, list] of qc.getQueriesData<RunList>({
    queryKey: listsKey(org, projectId),
  })) {
    const row = list?.items.find((r) => r.id === e.runId);
    if (row) return row;
  }
  return undefined;
}

/** A list key's filter and ticket: ['org', org, 'projects', id, 'runs', 'list', filter, ticket | null, q | null, page, pageSize]. */
function listScope(key: QueryKey): { filter: RunListFilter; ticket: string | undefined } | undefined {
  const filter = RunListFilter.safeParse(key[6]);
  if (!filter.success) return undefined;
  const ticket = key[7];
  return { filter: filter.data, ticket: typeof ticket === 'string' ? ticket : undefined };
}

/**
 * Whether a status change may have added a run to, or removed one from, a list that does not hold it. With the run's
 * previous status known, that is a change of the filter's membership on the run's own ticket. An uncached run's
 * ticket and previous status are unknown: every ticket list its new status fits may hold it.
 */
function mayChangeMembership(
  scope: { filter: RunListFilter; ticket: string | undefined },
  before: RunCore | undefined,
  to: RunStatus,
): boolean {
  if (before === undefined) return matches(scope.filter, to);
  if (scope.ticket !== undefined && scope.ticket !== before.ticket?.ref) return false;
  return matches(scope.filter, to) !== matches(scope.filter, before.status);
}

/**
 * A change out of a final status is stale, except a resume: a succeeded run with a kept session goes back to
 * `queued` (ADR 0108). Its seq is newer than the one that ended it, so the seq check above still drops the lagging
 * copy of the end.
 */
const leavesFinal = (from: RunStatus, to: RunStatus): boolean =>
  isFinal(from) && !isFinal(to) && !(from === 'succeeded' && to === 'queued');

/**
 * Applies a status change to the run's detail and its row in every cached runs list, and moves the project counts.
 * A row that no longer matches its list's filter stays patched and its page is invalidated; so is a page that does
 * not hold the run but whose filter the run joined or left (or may have: an uncached run), as is the project when
 * the run's previous status is unknown.
 * A final status ends a pending cancel or finish (its note goes) after the patch.
 */
/** The key `runsQueries.activity` builds; kept here as a tuple so the live patches land on the fetched query. */
const activityKey = (org: string, runId: string) => ['org', org, 'runs', runId, 'activity'] as const;

/** `items` put into `list` by id: a known id is replaced where it stands, a new one is added at the end. */
function mergeItems(list: ActivityItem[], items: ActivityItem[]): ActivityItem[] {
  const next = [...list];
  for (const item of items) {
    const at = next.findIndex((x) => x.id === item.id);
    if (at === -1) next.push(item);
    else next[at] = item;
  }
  return next;
}

/**
 * Applies a run-stream activity frame to the cached activity, with no refetch. A snapshot replaces it; a patch merges
 * its items by id. A frame older than the cached `rev` (a replay after a reconnect) changes nothing, and a patch at the
 * cached `rev` is already applied, so each item shows once. A patch with nothing cached waits for the snapshot that
 * opens every stream.
 */
export function applyActivityEvent(qc: QueryClient, org: string, runId: string, e: RunActivityEvent): void {
  qc.setQueryData<AgentActivity>(activityKey(org, runId), (cached) => {
    if (e.mode === 'snapshot') {
      return cached !== undefined && e.activity.rev < cached.rev ? cached : e.activity;
    }
    if (cached === undefined || e.rev <= cached.rev) return cached;
    const of = (kind: 'task' | 'subagent' | 'background'): ActivityItem[] =>
      e.items
        .filter((i) => i.kind === kind)
        .map((i) => ({
          id: i.id,
          text: i.text,
          status: i.status,
          source: i.source,
          startedAt: i.startedAt,
          endedAt: i.endedAt,
        }));
    return {
      ...cached,
      tasks: mergeItems(cached.tasks, of('task')),
      subagents: mergeItems(cached.subagents, of('subagent')),
      background: mergeItems(cached.background, of('background')),
      currentTask: e.currentTask,
      capReached: e.capReached,
      capabilities: e.capabilities ?? cached.capabilities,
      rev: e.rev,
    };
  });
}

export function applyRunStatus(qc: QueryClient, org: string, projectId: string, e: StatusChange): void {
  const before = cachedRun(qc, org, projectId, e);
  // The two streams deliver the same changes at different times: a change at or before one already applied (a
  // lagging project stream), or one that would take a final run back to an active status, is stale. The exception is
  // the run stream's full change of a seq already applied: the project stream's change of that seq carries no kept
  // session, pause reason or ending time, and the run stream also reports those changes of the run row that add no
  // event (the session starts ending), so it still applies. Patching twice is harmless; the counts move once below.
  const applied = appliedSeqsOf(qc);
  const last = applied.get(e.runId);
  const stale = last !== undefined && (e.seq < last || (e.seq === last && !isFullChange(e)));
  if (stale || (before !== undefined && leavesFinal(before.status, e.status))) {
    return;
  }
  applied.set(e.runId, e.seq);
  // The other stream may have applied this change already: patching again is harmless, moving counts is not.
  const changed = before?.status !== e.status;
  // A pod starts or stops only when the status enters or leaves an active one (the statuses a pod is up in): running
  // to idle on each turn moves no pod time.
  const podTimeMoves =
    changed && (before === undefined || matches('active', before.status) !== matches('active', e.status));

  const detailKey = runsQueries.detail(org, projectId, e.number).queryKey;
  // The blocked sites count is on the detail only, never on a list row.
  qc.setQueryData(
    detailKey,
    (r) => r && { ...patched(r, e), ...('blockedSiteCount' in e && { blockedSiteCount: e.blockedSiteCount }) },
  );
  // The pod times (podStartedAt, podSeconds, lastPodSeconds) are the server's and no event carries them: a status
  // change starts or stops a pod, so the run is read again (the patch above shows the status meanwhile).
  if (podTimeMoves) void qc.invalidateQueries({ queryKey: detailKey, exact: true });
  for (const [key, list] of qc.getQueriesData<RunList>({
    queryKey: listsKey(org, projectId),
  })) {
    if (!list) continue;
    const scope = listScope(key);
    // Pages are offset windows: a run that enters or leaves a filter shifts every later row and changes the total, so
    // only the server can say what a page now holds. A page the change cannot touch is left alone.
    const refetch = () => void qc.invalidateQueries({ queryKey: key, exact: true });
    if (list.items.some((r) => r.id === e.runId)) {
      // The row is patched in place (it may leave its filter: it stays until the refetch refills the page).
      qc.setQueryData<RunList>(key, {
        ...list,
        items: list.items.map((r) => (r.id === e.runId ? patched(r, e) : r)),
      });
      // A status change that starts or stops a pod moves the pod times (no event carries them); one that moves the
      // row in or out of this filter shifts the page.
      if (podTimeMoves || (changed && (scope === undefined || mayChangeMembership(scope, before, e.status)))) refetch();
    } else if (!changed) {
      continue;
    } else if (scope === undefined || mayChangeMembership(scope, before, e.status)) {
      refetch();
    }
  }

  // The Run list's numbers (chips, Today, banner) are the server's: a change of status moves them.
  if (changed) void qc.invalidateQueries({ queryKey: runStatsKey(org, projectId) });

  const project = projectsQueries.detail(org, projectId).queryKey;
  // The list rows carry the same counts (the project switcher's "needs you" pill, the Projects page).
  const staleList = () => void qc.invalidateQueries({ queryKey: projectsListKey(org) });
  if (before === undefined) {
    void qc.invalidateQueries({ queryKey: project, exact: true });
    staleList();
  } else if (changed) {
    const moves = COUNT_KEYS.map(
      (k) => [k, Number(countedIn(k, e.status)) - Number(countedIn(k, before.status))] as const,
    );
    if (moves.some(([, d]) => d !== 0)) {
      qc.setQueryData(project, (p) => {
        if (!p) return p;
        const counts = { ...p.counts };
        for (const [k, d] of moves) counts[k] = Math.max(0, counts[k] + d);
        return { ...p, counts };
      });
      staleList();
    }
  }

  if (isFinal(e.status)) clearPendingAction(qc, e.runId);
}

// The seq of the last status change applied per run, per QueryClient (see applyRunStatus).
const appliedSeqs = new WeakMap<QueryClient, Map<string, number>>();
const appliedSeqsOf = (qc: QueryClient) => {
  const map = appliedSeqs.get(qc) ?? new Map<string, number>();
  appliedSeqs.set(qc, map);
  return map;
};

// Runs whose event stream is open (useRunEvents), per QueryClient: the project stream leaves their detail to it.
const streaming = new WeakMap<QueryClient, Map<string, number>>();
const streamsOf = (qc: QueryClient) => {
  const map = streaming.get(qc) ?? new Map<string, number>();
  streaming.set(qc, map);
  return map;
};

/** Marks the run as streamed until the returned function is called. */
export function markStreaming(qc: QueryClient, runId: string): () => void {
  const map = streamsOf(qc);
  map.set(runId, (map.get(runId) ?? 0) + 1);
  return () => {
    const n = (map.get(runId) ?? 1) - 1;
    if (n <= 0) map.delete(runId);
    else map.set(runId, n);
  };
}

export const isStreaming = (qc: QueryClient, runId: string): boolean => streamsOf(qc).has(runId);
