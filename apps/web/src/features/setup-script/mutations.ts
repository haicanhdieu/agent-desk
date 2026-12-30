import { ApiError } from '@agentdesk/contracts/client';
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  ENV_CAP_DETAIL_PREFIX,
  ENV_SIZE_DETAIL_PREFIX,
  PLUGIN_UNAVAILABLE_PROBLEM_TYPE,
  type CreateSetupTestRequest,
  type EnvKind,
  type GatewaySpec,
  type SecretMode,
} from '@agentdesk/contracts';
import type { EnvSaveError } from '@/components';
import { api } from '../api';
import { fieldErrorsFromProblem, GENERIC_FORM_ERROR } from '../desk/problem';
import { runnerQueries } from '../runners/queries';
import { envKey, setupQueries, versionsKey } from './queries';

// Setup script saves and test workspaces. No optimistic updates: the cache takes what the server answers.

export const STALE_SETUP_SCRIPT = 'Changed since you opened it. Reload to see the new version.';

/** A 409 on a save: the version the draft started from is no longer the current one. */
export const isStaleSetupScript = (e: unknown): boolean =>
  e instanceof ApiError &&
  e.status === 409 &&
  // Starting a test is also refused 409 for a turned off agent plugin, which has its own message.
  e.type !== PLUGIN_UNAVAILABLE_PROBLEM_TYPE &&
  !e.type.endsWith(`:${PLUGIN_UNAVAILABLE_PROBLEM_TYPE}`);

export interface SaveSetupScriptInput {
  body: string;
  note?: string;
  /** The version the draft started from (null when there was none); the server refuses the save when it moved on. */
  baseVersion: number | null;
}

/** What a runner write changes in the runners list (the setup version and last test its rows show). */
const refreshRunners = (qc: QueryClient, org: string, projectId: string, runnerId: string | undefined) =>
  runnerId === undefined
    ? Promise.resolve()
    : qc.invalidateQueries({ queryKey: runnerQueries.list(org, projectId).queryKey });

/**
 * Saves a new version of the runner's script (the project's, the default runner's, without `runnerId`). On success the
 * script is cached, history and the last test (does it still match?) refetch.
 */
export function useSaveSetupScript(org: string, projectId: string, runnerId?: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, note, baseVersion }: SaveSetupScriptInput) => {
      const request = { body, baseVersion, ...(note !== undefined && note !== '' && { note }) };
      return runnerId === undefined
        ? api.setupScript.put({ params: { projectId }, body: request })
        : api.runnerSetupScript.put({ params: { runnerId }, body: request });
    },
    onSuccess: async (saved) => {
      qc.setQueryData(setupQueries.script(org, projectId, runnerId).queryKey, saved);
      await Promise.all([
        qc.invalidateQueries({ queryKey: versionsKey(org, projectId, runnerId) }),
        qc.invalidateQueries({ queryKey: setupQueries.latest(org, projectId, runnerId).queryKey }),
        refreshRunners(qc, org, projectId, runnerId),
      ]);
    },
  });
}

/** Starts a test workspace with the editor's text; the created test is the latest one at once. */
export function useCreateSetupTest(org: string, projectId: string, runnerId?: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateSetupTestRequest) =>
      runnerId === undefined
        ? api.setupTests.create({ params: { projectId }, body })
        : api.runnerSetupTests.create({ params: { runnerId }, body }),
    onSuccess: async (test) => {
      const { queryKey } = setupQueries.latest(org, projectId, runnerId);
      qc.setQueryData(queryKey, test);
      // Each kind's own latest test: the one that was the latest until now may have finished since it was read.
      await Promise.all([
        qc.invalidateQueries({ queryKey, predicate: (q) => q.queryKey.length > queryKey.length }),
        refreshRunners(qc, org, projectId, runnerId),
      ]);
    },
  });
}

/** Ends the test workspace; the latest test refetches (ended). */
export function useEndSetupTest(org: string, projectId: string, runnerId?: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (setupTestId: string) => api.setupTests.end({ params: { setupTestId } }),
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: setupQueries.latest(org, projectId, runnerId).queryKey }),
        refreshRunners(qc, org, projectId, runnerId),
      ]),
  });
}

// Project environment entries. One entry per call, no optimistic update: a
// failed save keeps the typed value, and a secret cannot be shown before the server has it.

const TOO_MANY = 'Too many entries';
const TOO_LARGE = 'Too large';
// The API gives every 409 the title "Conflict"; its two limit conflicts are told apart by the start of their detail
// (project-env.service.ts `checkLimits`). Both texts are fixed by the API, never by a caller.
const TOO_LARGE_DETAIL =
  'Names and values of this project would pass 256 KiB together. Shorten or remove entries to make room.';
const SERVER_ERROR = 500;
const POINTERS = { '/name': 'name', '/value': 'value', '/mode': 'mode' };

/**
 * What a failed write shows: a field error by problem pointer, "gone" for a 404, the cap and size banners
 * for a 409, the problem title and request id for a 5xx, the generic text for anything else. `typedName` composes the
 * "already exists" text of a create (the API's own detail may differ).
 */
export function envSaveError(e: unknown, typedName?: string): EnvSaveError {
  if (!(e instanceof ApiError)) return { banner: { title: GENERIC_FORM_ERROR } };
  if (e.status === 404) return { gone: true };
  if (e.status === 409 && e.detail?.startsWith(ENV_CAP_DETAIL_PREFIX) === true) {
    return { banner: { title: TOO_MANY, ...(e.detail !== undefined && { detail: e.detail }) } };
  }
  if (e.status === 409 && e.detail?.startsWith(ENV_SIZE_DETAIL_PREFIX) === true)
    return { banner: { title: TOO_LARGE, detail: TOO_LARGE_DETAIL } };
  if (e.status >= SERVER_ERROR) {
    return { banner: { title: e.title, ...(e.requestId !== undefined && { requestId: e.requestId }) } };
  }
  const { fields } = fieldErrorsFromProblem(e, POINTERS);
  const name =
    e.status === 409 && typedName !== undefined && fields.name !== undefined
      ? `${typedName} already exists. A name can be used once, as a variable or a secret.`
      : fields.name;
  if (name === undefined && fields.value === undefined && fields.mode === undefined)
    return { banner: { title: GENERIC_FORM_ERROR } };
  return {
    field: {
      ...(name !== undefined && { name }),
      ...(fields.value !== undefined && { value: fields.value }),
      ...(fields.mode !== undefined && { mode: fields.mode }),
    },
  };
}

export interface EnvEntryInput {
  name: string;
  value: string;
  /** Secrets only: how runs get it, and the Gateway fields (only for Gateway). */
  mode?: SecretMode;
  gateway?: GatewaySpec;
}

/**
 * Runs one write of the `kind` and answers what to show: null when it saved, else the error. A success invalidates
 * only this kind's lists; a 404 (removed meanwhile) refetches them too. A secret's variables and response are not
 * kept: the mutation drops the response, is collected at once (`gcTime: 0`) and is reset after it settles.
 */
function useEnvWrite<V>(
  org: string,
  projectId: string,
  kind: EnvKind,
  runnerId: string | undefined,
  send: (v: V) => Promise<unknown>,
  nameOf: (v: V) => string | undefined,
) {
  const qc = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (v: V): Promise<void> => {
      await send(v);
    },
    gcTime: 0,
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: envKey(org, projectId, kind, runnerId) }),
        refreshRunners(qc, org, projectId, runnerId),
      ]),
    onError: (e) => {
      if (e instanceof ApiError && e.status === 404)
        void qc.invalidateQueries({ queryKey: envKey(org, projectId, kind, runnerId) });
    },
  });
  const save = async (v: V): Promise<EnvSaveError | null> => {
    try {
      await mutation.mutateAsync(v);
      return null;
    } catch (e) {
      return envSaveError(e, nameOf(v));
    } finally {
      if (kind === 'secret') mutation.reset();
    }
  };
  return { save, pending: mutation.isPending };
}

/** Adds an entry (POST: 409 when the name exists in either kind). */
export function useCreateEnvEntry(org: string, projectId: string, kind: EnvKind, runnerId?: string) {
  return useEnvWrite<EnvEntryInput>(
    org,
    projectId,
    kind,
    runnerId,
    ({ name, value, mode, gateway }) => {
      if (kind === 'plain') {
        const body = { name, value };
        return runnerId === undefined
          ? api.projectEnv.createVar({ params: { projectId }, body })
          : api.runnerEnv.createVar({ params: { runnerId }, body });
      }
      if (mode === undefined) throw new Error('A secret needs a mode.');
      const body = { name, value, mode, ...(gateway !== undefined && { gateway }) };
      return runnerId === undefined
        ? api.projectEnv.createSecret({ params: { projectId }, body })
        : api.runnerEnv.createSecret({ params: { runnerId }, body });
    },
    (v) => v.name,
  );
}

/** Edits or replaces an entry (PUT: 404 when it is gone; never creates). */
export function useUpdateEnvEntry(org: string, projectId: string, kind: EnvKind, runnerId?: string) {
  return useEnvWrite<EnvEntryInput>(
    org,
    projectId,
    kind,
    runnerId,
    ({ name, value, mode, gateway }) => {
      if (kind === 'plain') {
        return runnerId === undefined
          ? api.projectEnv.updateVar({ params: { projectId, name }, body: { value } })
          : api.runnerEnv.updateVar({ params: { runnerId, name }, body: { value } });
      }
      // A secret edit may leave the value empty (not sent) when only a narrowing setting change is saved.
      const body = {
        ...(value !== '' && { value }),
        ...(mode !== undefined && { mode, ...(gateway !== undefined && { gateway }) }),
      };
      return runnerId === undefined
        ? api.projectEnv.updateSecret({ params: { projectId, name }, body })
        : api.runnerEnv.updateSecret({ params: { runnerId, name }, body });
    },
    () => undefined,
  );
}

/** Removes an entry by name (DELETE: 404 when it is gone). */
export function useRemoveEnvEntry(org: string, projectId: string, kind: EnvKind, runnerId?: string) {
  return useEnvWrite<string>(
    org,
    projectId,
    kind,
    runnerId,
    (name) => {
      if (runnerId === undefined) {
        return kind === 'plain'
          ? api.projectEnv.removeVar({ params: { projectId, name } })
          : api.projectEnv.removeSecret({ params: { projectId, name } });
      }
      return kind === 'plain'
        ? api.runnerEnv.removeVar({ params: { runnerId, name } })
        : api.runnerEnv.removeSecret({ params: { runnerId, name } });
    },
    () => undefined,
  );
}
