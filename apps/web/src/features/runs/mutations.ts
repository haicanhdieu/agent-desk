import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { projectsListKey, projectsQueries } from '../projects/queries';
import { clearPendingAction, hasPendingAction, RUN_ACTION_NOTE, setPendingAction, type RunAction } from './pending';
import { runStatsKey, runsKey, runsQueries, type RunCore, type RunList } from './queries';

// Cancel and finish: a status note on the run wherever it is cached, from the click until the run is
// final. The final status comes from the run event stream or a refetch; the note survives refetches of the
// still-active run (pending.ts). On error only that run's note is removed and the caller toasts.

export const CANCELLING = RUN_ACTION_NOTE.cancel;
export const FINISHING = RUN_ACTION_NOTE.finish;

export interface RunRef {
  /** The run's id (cancel and finish take it). */
  id: string;
  /** The per-project run number (the cache keys use it). */
  number: number;
}

const withNote = <T extends RunCore>(r: T, statusNote: string | undefined): T => ({ ...r, statusNote });

const listsKey = (org: string, projectId: string) => [...runsKey(org, projectId), 'list'] as const;

/** Sets (or, with `undefined`, removes) the note on one run: its detail and its row in every cached runs list. */
function setRunNote(qc: QueryClient, org: string, projectId: string, number: number, note: string | undefined) {
  qc.setQueryData(runsQueries.detail(org, projectId, number).queryKey, (r) => r && withNote(r, note));
  qc.setQueriesData<RunList>({ queryKey: listsKey(org, projectId) }, (list) =>
    list?.items.some((r) => r.number === number)
      ? { ...list, items: list.items.map((r) => (r.number === number ? withNote(r, note) : r)) }
      : list,
  );
}

function useRunAction(action: RunAction, org: string, projectId: string, onError?: (e: unknown) => void) {
  const qc = useQueryClient();
  const mutation = useMutation({
    mutationFn: (run: RunRef) =>
      action === 'cancel'
        ? api.runs.cancel({ params: { runId: run.id } })
        : api.runs.finish({ params: { runId: run.id } }),
    onMutate: async (run) => {
      // A fetch of this run already under way would land without the note: cancel it (its log too) and the lists.
      await Promise.all([
        qc.cancelQueries({ queryKey: runsQueries.detail(org, projectId, run.number).queryKey }),
        qc.cancelQueries({ queryKey: listsKey(org, projectId) }),
      ]);
      if (hasPendingAction(qc, run.id)) setRunNote(qc, org, projectId, run.number, RUN_ACTION_NOTE[action]);
    },
    onError: (e, run) => {
      clearPendingAction(qc, run.id);
      onError?.(e);
    },
    onSettled: async (_res, _e, run) => {
      // Until the event stream patches the run, refetch it, its log, the lists and the project counts.
      // A run that is still active comes back with the note (the queryFns re-apply it).
      await Promise.all([
        qc.invalidateQueries({ queryKey: runsQueries.detail(org, projectId, run.number).queryKey }),
        qc.invalidateQueries({ queryKey: listsKey(org, projectId) }),
        qc.invalidateQueries({ queryKey: runStatsKey(org, projectId) }),
        qc.invalidateQueries({ queryKey: projectsQueries.detail(org, projectId).queryKey, exact: true }),
        qc.invalidateQueries({ queryKey: projectsListKey(org) }),
      ]);
    },
  });
  /** Starts the action unless a cancel or finish of this run is already pending. */
  return (target: RunRef) => {
    if (hasPendingAction(qc, target.id)) return;
    setPendingAction(qc, target.id, action, () => setRunNote(qc, org, projectId, target.number, undefined));
    mutation.mutate(target);
  };
}

/** Cancel a run: "Cancelling…" until it is final; `onError` (a toast) after the note is removed. */
export const useCancelRun = (org: string, projectId: string, { onError }: { onError?(e: unknown): void } = {}) =>
  useRunAction('cancel', org, projectId, onError);

/** Finish an idle (or running) run as succeeded: "Finishing…" until it is final; `onError` after the note is removed. */
export const useFinishRun = (org: string, projectId: string, { onError }: { onError?(e: unknown): void } = {}) =>
  useRunAction('finish', org, projectId, onError);

/**
 * Resume a paused run, or re-open a succeeded run whose session is kept (ADR 0108). The API answers 204 once the
 * resume is accepted; the run is then queued again (the event stream or the refetch below shows it). `isPending`
 * holds until the run and the lists are refetched, so the buttons stay disabled until the page shows the new status.
 * A 409 (not resumable, already being resumed, no credential) goes to `onError` with the server's message.
 */
export function useResumeRun(org: string, projectId: string, { onError }: { onError?(e: unknown): void } = {}) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (run: RunRef) => api.runs.resume({ params: { runId: run.id } }),
    onError: (e) => onError?.(e),
    onSettled: async (_res, _e, run) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: runsQueries.detail(org, projectId, run.number).queryKey }),
        qc.invalidateQueries({ queryKey: listsKey(org, projectId) }),
        qc.invalidateQueries({ queryKey: runStatsKey(org, projectId) }),
        qc.invalidateQueries({ queryKey: projectsQueries.detail(org, projectId).queryKey, exact: true }),
        qc.invalidateQueries({ queryKey: projectsListKey(org) }),
      ]);
    },
  });
}

/**
 * Close a reopened session: the run returns to succeeded with its disk kept for a fresh keep time (ADR 0108). The API
 * answers once the close is accepted; the run then shows "Session ending…" and the park arrives on the run stream.
 * `isPending` holds until the run, the lists and the project counts are refetched. A 409 goes to `onError`.
 */
export function useCloseSession(org: string, projectId: string, { onError }: { onError?(e: unknown): void } = {}) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (run: RunRef) => api.runs.closeSession({ params: { runId: run.id } }),
    onError: (e) => onError?.(e),
    onSettled: async (_res, _e, run) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: runsQueries.detail(org, projectId, run.number).queryKey }),
        qc.invalidateQueries({ queryKey: listsKey(org, projectId) }),
        qc.invalidateQueries({ queryKey: runStatsKey(org, projectId) }),
        qc.invalidateQueries({ queryKey: projectsQueries.detail(org, projectId).queryKey, exact: true }),
        qc.invalidateQueries({ queryKey: projectsListKey(org) }),
      ]);
    },
  });
}

/**
 * "Keep session": moves the idle deadline one idle time from now. No optimistic update: the deadline is the server's, so
 * the run is read again (the run stream also carries it). A 409 or 403 goes to `onError` and the run is refetched too.
 */
export function useExtendSession(org: string, projectId: string, { onError }: { onError?(e: unknown): void } = {}) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (run: RunRef) => api.runs.extendSession({ params: { runId: run.id } }),
    onError: (e) => onError?.(e),
    onSettled: (_res, _e, run) =>
      qc.invalidateQueries({ queryKey: runsQueries.detail(org, projectId, run.number).queryKey }),
  });
}

/**
 * Stop a live session: it parks as paused (stopped), resumable for the paused keep time. The API answers once the
 * stop is accepted; the run then shows "Session ending…" and the park arrives on the run stream. Like a resume there
 * is no pending note (a note lasts until the run is final, and a stopped run never is): `isPending` holds until the
 * run, the lists and the project counts are refetched. A 409 (not started, already ending, not live) goes to
 * `onError` with the server's message.
 */
export function useStopRun(org: string, projectId: string, { onError }: { onError?(e: unknown): void } = {}) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (run: RunRef) => api.runs.stop({ params: { runId: run.id } }),
    onError: (e) => onError?.(e),
    onSettled: async (_res, _e, run) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: runsQueries.detail(org, projectId, run.number).queryKey }),
        qc.invalidateQueries({ queryKey: listsKey(org, projectId) }),
        qc.invalidateQueries({ queryKey: projectsQueries.detail(org, projectId).queryKey, exact: true }),
        qc.invalidateQueries({ queryKey: projectsListKey(org) }),
      ]);
    },
  });
}
