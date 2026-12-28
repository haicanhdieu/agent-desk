import {
  PutRunnerNetworkAccessRequest,
  type CreateRunnerRequest,
  type NetworkProfile,
  type RunnerDto,
  type RunnerNetworkAccess,
  type RunnerSize,
} from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { NetworkDraft } from '@/components';
import type { RunnerGeneralDraft } from '@/screens';
import { api } from '../api';
import { fieldErrorsFromProblem, GENERIC_FORM_ERROR } from '../desk/problem';
import { rulesKey } from '../desk/queries';
import { projectsQueries } from '../projects/queries';
import { runnersKey } from './queries';

// Runner writes. The General tab's Save is a sequence of up to three calls, so it is a hook of its own.

/** The messages of a refused runner size, by field. */
export type RunnerErrors = { cpu?: string; memory?: string };

export const RUNNER_ZERO = 'Enter a size above 0';
const RUNNER_OVER_MAXIMUM = "Runner size is larger than this project's maximum";
const RUNNER_FIELD: Record<string, keyof RunnerErrors> = {
  '/runnerSize/cpuMillicores': 'cpu',
  '/runnerSize/memoryMiB': 'memory',
  '/size/cpuMillicores': 'cpu',
  '/size/memoryMiB': 'memory',
};

/** The messages of a refused runner size, by field. The 409's detail is a code; any other detail is the API's own text. */
export function runnerErrorsOf(error: ApiError): RunnerErrors {
  const found: RunnerErrors = {};
  for (const e of error.errors ?? []) {
    const field = RUNNER_FIELD[e.pointer];
    if (field !== undefined) found[field] ??= runnerMessage(e.detail);
  }
  return found;
}

/** The words for one refused runner size detail: the API sends a code for a 409 and its own text for a 400. */
export function runnerMessage(detail: string): string {
  const code = detail.split(':').at(-1) ?? detail;
  return code === 'runner_over_maximum' ? RUNNER_OVER_MAXIMUM : code === 'runner_zero' ? RUNNER_ZERO : detail;
}

/** The runner size to send: the whole size when either number changed, nothing otherwise. */
export function runnerRequest(base: RunnerSize, next: RunnerSize): { runnerSize?: RunnerSize } {
  const same = base.cpuMillicores === next.cpuMillicores && base.memoryMiB === next.memoryMiB;
  return same ? {} : { runnerSize: { cpuMillicores: next.cpuMillicores, memoryMiB: next.memoryMiB } };
}

/** What the reader may write; the API decides, these only skip calls it would refuse. */
export interface RunnerWriteRights {
  /** `setup:update`: name, description, make default. */
  setupUpdate: boolean;
  /** `project:update`: the size. */
  projectUpdate: boolean;
}

export type RunnerField = 'name' | 'description' | 'cpu' | 'memory';

export interface RunnerSaveResult {
  ok: boolean;
  /** The default moved to this runner in this save. */
  defaultChanged: boolean;
  error?: string;
  fieldErrors?: Partial<Record<RunnerField, string>>;
}

/** A runner as the name-taken text needs it. */
export interface NamedRunner {
  id: string;
  name: string;
}

/** "Another runner in this project is called X.", X being the stored name when only the case differs (BR-8). */
export function nameTakenMessage(typed: string, runners: readonly NamedRunner[], exceptId?: string): string {
  const wanted = typed.trim().toLowerCase();
  const hit = runners.find((r) => r.id !== exceptId && r.name.toLowerCase() === wanted);
  return `Another runner in this project is called ${hit?.name ?? typed.trim()}.`;
}

const NAME_POINTERS: Record<string, RunnerField> = { '/name': 'name', '/description': 'description' };

/**
 * Saves the General tab: PATCH the name and description when they changed, PUT the size when it changed and the
 * reader may, then make the runner the default when ticked. It stops at the first failure and undoes nothing: what
 * saved stays saved. The list, the rules and (after make default) the project refresh once, at the end.
 */
export function useSaveRunnerGeneral(
  org: string,
  projectId: string,
  runner: RunnerDto,
  rights: RunnerWriteRights,
  siblings: readonly NamedRunner[] = [],
) {
  const qc = useQueryClient();
  const inFlight = useRef(false);
  const [saving, setSaving] = useState(false);

  const save = async (draft: RunnerGeneralDraft): Promise<RunnerSaveResult> => {
    if (inFlight.current) return { ok: false, defaultChanged: false };
    const size = rights.projectUpdate ? runnerRequest(runner.effectiveSize, draft.size).runnerSize : undefined;
    if (rights.projectUpdate && (draft.size.cpuMillicores < 1 || draft.size.memoryMiB < 1)) {
      return {
        ok: false,
        defaultChanged: false,
        fieldErrors: {
          ...(draft.size.cpuMillicores < 1 && { cpu: RUNNER_ZERO }),
          ...(draft.size.memoryMiB < 1 && { memory: RUNNER_ZERO }),
        },
      };
    }
    inFlight.current = true;
    setSaving(true);
    let wrote = false;
    let defaultChanged = false;
    let sizeWritten = false;
    try {
      const description = draft.description.trim() === '' ? null : draft.description;
      const fields = {
        ...(rights.setupUpdate && draft.name !== runner.name && { name: draft.name }),
        ...(rights.setupUpdate && description !== runner.description && { description }),
      };
      if (Object.keys(fields).length > 0) {
        try {
          await api.runners.update({ params: { runnerId: runner.id }, body: fields });
          wrote = true;
        } catch (e) {
          const problem = fieldErrorsFromProblem(e, NAME_POINTERS);
          if (e instanceof ApiError && e.status === 409 && problem.fields.name !== undefined) {
            problem.fields.name = nameTakenMessage(draft.name, siblings, runner.id);
          }
          return failure(problem.fields, problem.form);
        }
      }
      if (size !== undefined) {
        try {
          await api.runners.size({ params: { runnerId: runner.id }, body: { size } });
          wrote = true;
          sizeWritten = true;
        } catch (e) {
          const sizeErrors = e instanceof ApiError ? runnerErrorsOf(e) : {};
          if (Object.keys(sizeErrors).length > 0) return failure(sizeErrors);
          const problem = fieldErrorsFromProblem(e, {});
          return failure({}, problem.form);
        }
      }
      if (rights.setupUpdate && draft.makeDefault && !runner.isDefault) {
        try {
          await api.runners.setDefault({ params: { runnerId: runner.id } });
          wrote = true;
          defaultChanged = true;
        } catch (e) {
          return failure({}, e instanceof ApiError ? e.title : GENERIC_FORM_ERROR);
        }
      }
      return { ok: true, defaultChanged };
    } finally {
      inFlight.current = false;
      setSaving(false);
      if (wrote) {
        const refresh = [
          qc.invalidateQueries({ queryKey: runnersKey(org, projectId) }),
          qc.invalidateQueries({ queryKey: ['org', org, 'runners', runner.id] }),
          qc.invalidateQueries({ queryKey: rulesKey(org, projectId) }),
          // The project's size and slot count mirror the default runner, so a size write there refreshes it too.
          ...(defaultChanged || (sizeWritten && runner.isDefault)
            ? [qc.invalidateQueries({ queryKey: projectsQueries.detail(org, projectId).queryKey })]
            : []),
        ];
        await Promise.all(refresh);
      }
    }
  };
  return { save, saving };
}

function failure(fields: Partial<Record<RunnerField, string>>, form?: string): RunnerSaveResult {
  return {
    ok: false,
    defaultChanged: false,
    ...(Object.keys(fields).length > 0 && { fieldErrors: fields }),
    ...(form !== undefined && { error: form }),
  };
}

/**
 * What Save on the Network access tab sends. A bad line is named at Limited. At None and Full, where the rules box is
 * hidden, the last saved rules go instead.
 */
export function networkRequest(
  draft: NetworkDraft,
  saved: RunnerNetworkAccess,
): { ok: true; body: RunnerNetworkAccess } | { ok: false; ruleError: string } {
  const request = { level: draft.level, allowPackageManagers: draft.packageManagers };
  // Split before the schema, so its line numbers are the ones the person sees.
  const parsed = PutRunnerNetworkAccessRequest.safeParse({ ...request, allowedRules: draft.rules.split('\n') });
  if (parsed.success) return { ok: true, body: parsed.data };
  if (draft.level !== 'limited') return { ok: true, body: { ...request, allowedRules: saved.allowedRules } };
  return { ok: false, ruleError: parsed.error.issues[0]?.message ?? GENERIC_FORM_ERROR };
}

/** Puts one profile of a runner's network access. No optimistic update: the list and the runner are read again. */
export function useSaveRunnerNetwork(org: string, projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      runnerId,
      profile,
      body,
    }: {
      runnerId: string;
      profile: NetworkProfile;
      body: RunnerNetworkAccess;
    }) => api.runners.networkProfile({ params: { runnerId, profile }, body }),
    onSuccess: (_, { runnerId }) =>
      Promise.all([
        qc.invalidateQueries({ queryKey: runnersKey(org, projectId) }),
        qc.invalidateQueries({ queryKey: ['org', org, 'runners', runnerId] }),
      ]),
  });
}

/** Creates a runner: blank, or a copy of `sourceRunnerId` with its environment and setup script. Rejects with the ApiError. */
export function useCreateRunner(org: string, projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateRunnerRequest) => api.runners.create({ params: { projectId }, body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: runnersKey(org, projectId) }),
  });
}

/** Deletes a runner. A 409 (a spawner names it, a run is going) rejects with the ApiError: the dialog shows why. */
export function useDeleteRunner(org: string, projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (runnerId: string) => api.runners.remove({ params: { runnerId } }),
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: runnersKey(org, projectId) }),
        qc.invalidateQueries({ queryKey: rulesKey(org, projectId) }),
      ]),
  });
}
