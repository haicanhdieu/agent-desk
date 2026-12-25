import type { CreateRuleRequest, Page, RuleDto, UpdateProjectRequest, UpdateRuleRequest } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { toastFromError } from '@/app/boundaries';
import { useToast } from '@/ds';
import { api } from '../api';
import { projectConnectionsKey } from '../connections/queries';
import { checklistKey } from '../onboarding/checklist';
import { markProjectDeleted, projectsListKey, projectsQueries, unmarkProjectDeleted } from '../projects/queries';
import { runnersKey } from '../runners/queries';
import { runsKey } from '../runs/queries';
import { pollSeconds } from '../setup/map';
import type { PollInterval, TriggerMode } from '@/mocks/types';
import { waitForPoll } from './checkNow';
import { deskQueries, rulesKey, skillsKey } from './queries';

// Skill submit and delete: no optimistic update. A direct commit invalidates the affected desk keys. A
// change request is pending, not merged: the live skill is unchanged, so nothing is refetched or replaced.

export const STALE_SKILL_TOAST = 'Skill changed elsewhere — reload';

/** A 409 on a skill commit: the sha we sent is no longer the skill's current one. */
export const isStaleSkill = (e: unknown): boolean => e instanceof ApiError && e.status === 409;

export interface CommitSkillInput {
  name: string;
  body: string;
  message: string;
  /** The sha the edit started from; the server refuses the commit when the skill moved on since. Omitted for a new skill. */
  sha?: string;
}

export function useCommitSkill(org: string, projectId: string) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ name, body, message, sha }: CommitSkillInput) =>
      api.skills.put({ params: { projectId, name }, body: { body, message, sha } }),
    onSuccess: async (res, { name }) => {
      if (res.kind !== 'commit') return;
      await Promise.all([
        qc.invalidateQueries({ queryKey: skillsKey(org, projectId) }),
        qc.invalidateQueries({ queryKey: deskQueries.skill(org, projectId, name).queryKey }),
      ]);
    },
    onError: async (e, { name }) => {
      if (!isStaleSkill(e)) return;
      toast.show({ tone: 'err', title: STALE_SKILL_TOAST });
      await qc.invalidateQueries({ queryKey: deskQueries.skill(org, projectId, name).queryKey });
    },
  });
}

export function useDeleteSkill(org: string, projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ name, message }: { name: string; message: string }) =>
      api.skills.remove({ params: { projectId, name }, query: { message } }),
    onSuccess: async (res, { name }) => {
      if (res.kind !== 'commit') return;
      // The deleted skill is only marked stale: refetching it now would 404 while the page still shows it.
      await Promise.all([
        qc.invalidateQueries({ queryKey: skillsKey(org, projectId) }),
        qc.invalidateQueries({ queryKey: deskQueries.skill(org, projectId, name).queryKey, refetchType: 'none' }),
      ]);
    },
  });
}

/** Creates the missing symlinks of one agent. The links are checked again when they landed on the target branch. */
export function useCreateSkillLinks(org: string, projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (agentId: string) => api.skills.createLinks({ params: { projectId }, body: { agentId } }),
    onSettled: () => qc.invalidateQueries({ queryKey: deskQueries.skillLinks(org, projectId).queryKey }),
  });
}

// Rules: the enable toggle is optimistic on every cached page of the rules list; create, edit and delete
// invalidate them all.

/** Per-rule toggle bookkeeping: the newest request, how many are in flight, and the last state the server confirmed. */
interface ToggleTrack {
  latest: number;
  pending: number;
  confirmed: boolean;
  /** The request whose answer set `confirmed` (0: the cached state before any toggle); older answers are stale. */
  confirmedBy: number;
}

/**
 * Enable or disable a rule. The rule's row flips at once. Each answer only touches its own rule, and only when it is
 * still the newest request for that rule, or the last one to settle: then the row shows what the server confirmed.
 * So a late failure of rule A never reverts rule B, and a stale answer never overwrites a newer flip of the same
 * rule. `onError` tells the user (an error toast); as a hook option it fires for every failed toggle.
 */
export function useToggleRule(org: string, projectId: string, { onError }: { onError?(e: unknown): void } = {}) {
  const qc = useQueryClient();
  const queryKey = rulesKey(org, projectId);
  const tracks = useRef(new Map<string, ToggleTrack>());
  const seq = useRef(0);
  const setEnabled = (id: string, enabled: boolean) =>
    qc.setQueriesData<Page<RuleDto>>(
      { queryKey },
      (page) => page && { ...page, items: page.items.map((r) => (r.id === id ? { ...r, enabled } : r)) },
    );
  /** Called when a request settles; shows `value` if it is the newest request, else the confirmed state once idle. */
  const settle = (id: string, n: number, value: (t: ToggleTrack) => boolean) => {
    const t = tracks.current.get(id);
    if (!t) return;
    t.pending -= 1;
    if (n === t.latest || t.pending === 0) setEnabled(id, n === t.latest ? value(t) : t.confirmed);
    if (t.pending === 0) tracks.current.delete(id);
  };
  return useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api.rules.update({ params: { ruleId: id }, body: { enabled } }),
    onMutate: async ({ id, enabled }) => {
      const n = ++seq.current;
      const current =
        qc
          .getQueriesData<Page<RuleDto>>({ queryKey })
          .flatMap(([, page]) => page?.items ?? [])
          .find((r) => r.id === id)?.enabled ?? !enabled;
      const t = tracks.current.get(id) ?? { latest: n, pending: 0, confirmed: current, confirmedBy: 0 };
      t.latest = n;
      t.pending += 1;
      tracks.current.set(id, t);
      await qc.cancelQueries({ queryKey });
      setEnabled(id, enabled);
      return { id, n };
    },
    onSuccess: (saved, _vars, { id, n }) => {
      const t = tracks.current.get(id);
      if (t && n > t.confirmedBy) Object.assign(t, { confirmed: saved.enabled, confirmedBy: n });
      settle(id, n, () => saved.enabled);
    },
    onError: (e, _vars, context) => {
      if (context) settle(context.id, context.n, (t) => t.confirmed);
      onError?.(e);
    },
  });
}

export type SaveRuleInput = { id?: undefined; body: CreateRuleRequest } | { id: string; body: UpdateRuleRequest };

/** Creates a rule (no `id`) or updates one; the rules list refetches on success. */
export function useSaveRule(org: string, projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SaveRuleInput): Promise<RuleDto> =>
      input.id === undefined
        ? api.rules.create({ params: { projectId }, body: input.body })
        : api.rules.update({ params: { ruleId: input.id }, body: input.body }),
    onSuccess: async (_saved, input) => {
      // A created rule can complete the checklist's "Add a rule" step; an update keeps the rule.
      await Promise.all([
        qc.invalidateQueries({ queryKey: rulesKey(org, projectId) }),
        // The runners list shows which spawners use each runner (usage), so a saved spawner refreshes it.
        qc.invalidateQueries({ queryKey: runnersKey(org, projectId) }),
        ...(input.id === undefined ? [qc.invalidateQueries({ queryKey: checklistKey(org) })] : []),
      ]);
    },
  });
}

export function useDeleteRule(org: string, projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.rules.remove({ params: { ruleId: id } }),
    onSuccess: () =>
      // The runners list counts each runner's spawners (usage), so a deleted spawner refreshes it too.
      Promise.all([
        qc.invalidateQueries({ queryKey: rulesKey(org, projectId) }),
        qc.invalidateQueries({ queryKey: runnersKey(org, projectId) }),
      ]),
  });
}

/**
 * Run now on a scheduled spawner: the API starts a run at once (409 while one from the spawner is still going, or while
 * it is Paused). No optimistic update; the runs lists refetch on success, and the caller toasts the outcome.
 */
export function useRunNow(org: string, projectId: string) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (id: string) => api.rules.runNow({ params: { ruleId: id } }),
    onSuccess: async () => {
      toast.show({ tone: 'ok', title: 'Run started' });
      await qc.invalidateQueries({ queryKey: runsKey(org, projectId) });
    },
    onError: (e) => toast.show(toastFromError(e)),
  });
}

// Project settings on the Agent & settings page.

export interface SaveTriggerInput {
  side: 'board' | 'code';
  mode: TriggerMode;
  interval: PollInterval;
}

/** The PATCH body for one side: its own fields only, so the other side keeps its mode. */
export function triggerBodyOf(
  input: SaveTriggerInput,
): Pick<UpdateProjectRequest, 'triggerMode' | 'pollIntervalSeconds' | 'codeTriggerMode' | 'codePollIntervalSeconds'> {
  const seconds = input.mode === 'polling' ? pollSeconds(input.interval) : undefined;
  if (input.side === 'code') {
    return { codeTriggerMode: input.mode, ...(seconds !== undefined && { codePollIntervalSeconds: seconds }) };
  }
  return { triggerMode: input.mode, ...(seconds !== undefined && { pollIntervalSeconds: seconds }) };
}

/**
 * Saves one side of "Repository and board" with one PATCH: the choice and the trigger mode together, or the removal. No
 * optimistic update: the page keeps the saved values until the server answers. Saves run one after another.
 */
export function useSaveProjectSide(org: string, projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    scope: { id: `project-side:${projectId}` },
    mutationFn: (body: UpdateProjectRequest) => api.projects.update({ params: { projectId }, body }),
    onSuccess: async (saved) => {
      qc.setQueryData(projectsQueries.detail(org, projectId).queryKey, saved);
      await Promise.all([
        qc.invalidateQueries({ queryKey: projectsQueries.connection(org, projectId).queryKey }),
        qc.invalidateQueries({ queryKey: projectsListKey(org) }),
        qc.invalidateQueries({ queryKey: projectConnectionsKey(org, projectId) }),
      ]);
    },
  });
}

/**
 * Check now: asks the API for a poll of one side, then waits for its result to show in the connection status. Resolves
 * with that side's state after the poll (as the connection's own `polling`); rejects with the API's refusal (paused,
 * backing off) or a `CheckNowTimeout`.
 */
export function useCheckNow(org: string, projectId: string) {
  const qc = useQueryClient();
  const connection = projectsQueries.connection(org, projectId);
  return useMutation({
    mutationFn: async (side: 'code' | 'board') => {
      const read = async () => {
        const now = await qc.fetchQuery({ ...connection, staleTime: 0 });
        const state = side === 'code' && now.code ? now.code : now;
        return { ...now, mode: state.mode, polling: state.polling };
      };
      // The baseline is the server's current value, not the cache's: a scheduled poll may have run since the page loaded.
      const before = (await read()).polling?.lastCheckedAt ?? null;
      await api.projects.pollNow({ params: { projectId }, query: { side } });
      return waitForPoll(read, before);
    },
    // A refusal usually means the status changed under the page: show the current one.
    onError: () => qc.invalidateQueries({ queryKey: connection.queryKey }),
  });
}

/**
 * Deletes the project. On success the projects list is refetched (also while no page shows it), so the list the
 * caller navigates to no longer has the project; the caller drops the project's own queries after leaving.
 */
export function useDeleteProject(org: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (projectId: string) => api.projects.remove({ params: { projectId } }),
    onSuccess: async (_, projectId) => {
      // From here its detail read answering 404 is the delete itself, not a page that lost access.
      markProjectDeleted(projectId);
      await qc.cancelQueries({ queryKey: projectsQueries.detail(org, projectId).queryKey });
      await qc.invalidateQueries({ queryKey: projectsListKey(org), refetchType: 'all' });
    },
  });
}

/** Drops every cached query of a deleted project (detail, connection, desk). */
export function forgetProject(qc: QueryClient, org: string, projectId: string): void {
  qc.removeQueries({ queryKey: projectsQueries.detail(org, projectId).queryKey });
  unmarkProjectDeleted(projectId);
}
