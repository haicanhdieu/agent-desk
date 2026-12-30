import {
  NetworkProfile,
  PACKAGE_MANAGER_GROUPS,
  RUNNERS_MAX_PER_PROJECT,
  type EnvKind,
  type RunnerDto,
  type SetupScriptDto,
} from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { keepPreviousData, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import {
  PageSearch,
  pageOfSearch,
  pageToSearch,
  useClampToLastPage,
  usePageSize,
  usePaginationProps,
} from '@/app/pagination';
import { useNow } from '@/app/useNow';
import {
  NETWORK_PROFILE_TEXTS,
  NETWORK_PROFILES,
  type DeleteRunnerDialogProps,
  type NetworkDraft,
  type RunnerDialogProps,
  type SecretPolicyState,
} from '@/components';
import { useToast } from '@/ds';
import { requireProjectPermission, useCan } from '@/features/access/guards';
import { fieldErrorsFromProblem } from '@/features/desk/problem';
import { deskQueries, projectResourcesQuery } from '@/features/desk/queries';
import { projectPluginsQuery } from '@/features/projects/plugins';
import { projectPaths, useDeskFrame } from '@/features/desk/frame';
import { toNetworkDraft, toRunnerGeneral, toRunnerListItem } from '@/features/runners/map';
import {
  nameTakenMessage,
  networkRequest,
  useCreateRunner,
  useDeleteRunner,
  useSaveRunnerGeneral,
  useSaveRunnerNetwork,
  type RunnerField,
} from '@/features/runners/mutations';
import { runnerQueries } from '@/features/runners/queries';
import {
  isStaleSetupScript,
  STALE_SETUP_SCRIPT,
  useCreateEnvEntry,
  useCreateSetupTest,
  useEndSetupTest,
  useRemoveEnvEntry,
  useSaveSetupScript,
  useUpdateEnvEntry,
} from '@/features/setup-script/mutations';
import { setupScriptSaveProblem, toEnvRows, toRunnerSetupScriptProps } from '@/features/setup-script/map';
import { projectSecretPolicyQuery, setupQueries } from '@/features/setup-script/queries';
import { useSetupTest } from '@/features/setup-script/useSetupTest';
import {
  DeskRunners,
  type DeskFrameData,
  type DeskRunnersProps,
  type EnvListGroup,
  type RunnerGeneralDraft,
  type RunnerPaneTab,
} from '@/screens';

// `tab` is left out of the URL for General, `runner` for the default runner and `profile` for the first network profile.
// Bad input of any param falls back to its default.
const RunnersSearch = PageSearch.extend({
  runner: z.string().optional().catch(undefined),
  tab: z.enum(['general', 'environment', 'network', 'script']).optional().catch(undefined),
  profile: NetworkProfile.optional().catch(undefined),
  varsPage: PageSearch.shape.page,
  secretsPage: PageSearch.shape.page,
});

export const Route = createFileRoute('/o/$org/p/$project/desk/runners')({
  staticData: { chrome: { mode: 'standard', scope: 'project', item: 'setup', crumb: 'Runners', fill: true } },
  validateSearch: (search) => RunnersSearch.parse(search),
  // Runners are for roles that hold `setup:read` on this project; the guard runs before any loader.
  beforeLoad: ({ context: { queryClient }, params }) =>
    requireProjectPermission(queryClient, params.org, 'setup:read', params.project),
  component: DeskRunnersPage,
});

const LOAD_ENV_ERROR = 'Could not load the environment. Reload to try again.';
const LOAD_RUNNERS_ERROR = 'Could not load the runners.';
const GENERIC = 'Something went wrong. Try again.';
const messageOf = (e: unknown): string => (e instanceof ApiError ? (e.detail ?? e.title) : GENERIC);
const requestIdOf = (e: unknown): string | undefined => (e instanceof ApiError ? e.requestId : undefined);
const packageManagers = PACKAGE_MANAGER_GROUPS.map((g) => ({ name: g.name, sites: [...g.sites] }));

function DeskRunnersPage() {
  const { org, project: projectId } = Route.useParams();
  const now = useNow();
  const frame = useDeskFrame(org, projectId, now);
  const list = useQuery(runnerQueries.list(org, projectId));
  const mayUpdate = useCan(org, 'setup:update', { projectId });
  const maySecrets = useCan(org, 'secret:update', { projectId });
  const permissions = {
    update: mayUpdate,
    duplicate: mayUpdate && maySecrets,
    resize: useCan(org, 'project:update', { projectId }),
  };
  const search = Route.useSearch();
  const tab: RunnerPaneTab = search.tab ?? 'general';

  const runners = list.data?.items ?? [];
  const active = runners.find((r) => r.id === search.runner) ?? runners.find((r) => r.isDefault) ?? runners[0];

  // A failed background refetch keeps the open pane (and its General draft); the error state is for no data at all.
  if (list.data === undefined || active === undefined) {
    return (
      <DeskRunners
        frame={frame}
        loading={list.isPending}
        {...(list.isError && {
          loadError: {
            title: list.error instanceof ApiError ? list.error.title : LOAD_RUNNERS_ERROR,
            ...(list.error instanceof ApiError && list.error.detail !== undefined && { detail: list.error.detail }),
            ...(requestIdOf(list.error) !== undefined && { requestId: requestIdOf(list.error) }),
          },
        })}
        onRetry={() => void list.refetch()}
        runners={[]}
        tab={tab}
        permissions={permissions}
      />
    );
  }
  return (
    <RunnersLoaded
      key={projectId}
      org={org}
      projectId={projectId}
      frame={frame}
      now={now}
      runners={runners}
      active={active}
      tab={tab}
      permissions={permissions}
    />
  );
}

interface LoadedProps {
  org: string;
  projectId: string;
  frame: DeskFrameData;
  now: Date;
  runners: RunnerDto[];
  active: RunnerDto;
  tab: RunnerPaneTab;
  permissions: DeskRunnersProps['permissions'];
}

/** The runner is the one open when the dialog was opened: it stays the subject while the list refetches or the pane moves. */
type Dialog = { kind: 'new' } | { kind: 'duplicate'; runner: RunnerDto } | { kind: 'delete'; runner: RunnerDto };

function RunnersLoaded({ org, projectId, frame, now, runners, active, tab, permissions }: LoadedProps) {
  const navigate = useNavigate({ from: Route.fullPath });
  const toast = useToast();
  const paths = projectPaths(org, projectId);

  // The project maximum: only a reader who may change the size sees it.
  const resources = useQuery({ ...projectResourcesQuery(org, projectId), enabled: permissions.resize });
  const maximum =
    permissions.resize && resources.data
      ? { cpuMillicores: resources.data.cpu.maximum, memoryMiB: resources.data.memory.maximum }
      : null;

  const open = (runnerId: string | undefined, nextTab?: RunnerPaneTab) =>
    navigate({
      search: { ...(runnerId !== undefined && { runner: runnerId }), ...(nextTab && { tab: nextTab }) },
    });

  // General: one save, up to three calls. Its messages belong to the runner they came from.
  const saveGeneral = useSaveRunnerGeneral(
    org,
    projectId,
    active,
    {
      setupUpdate: permissions.update,
      projectUpdate: permissions.resize,
    },
    runners,
  );
  const [generalResult, setGeneralResult] = useState<{
    runnerId: string;
    fieldErrors: Partial<Record<RunnerField, string>>;
    error?: string;
  }>();
  const shown = generalResult?.runnerId === active.id ? generalResult : undefined;
  const onSaveGeneral = async (draft: RunnerGeneralDraft) => {
    const result = await saveGeneral.save(draft);
    if (result.ok) {
      setGeneralResult(undefined);
      toast.show({
        tone: 'ok',
        title: result.defaultChanged ? `${draft.name} is now the default runner` : 'Runner saved',
      });
      return;
    }
    setGeneralResult({
      runnerId: active.id,
      fieldErrors: result.fieldErrors ?? {},
      ...(result.error !== undefined && { error: result.error }),
    });
  };

  // New runner, Duplicate and Delete.
  const [dialog, setDialog] = useState<Dialog>();
  const [dialogError, setDialogError] = useState<{ title: string; requestId?: string }>();
  const [nameError, setNameError] = useState<string>();
  // The create was answered with the cap 409 (another tab filled the project): the dialog shows the limit sentence.
  const [capRefused, setCapRefused] = useState(false);
  const create = useCreateRunner(org, projectId);
  const remove = useDeleteRunner(org, projectId);
  const closeDialog = () => {
    setDialog(undefined);
    setDialogError(undefined);
    setNameError(undefined);
    setCapRefused(false);
    remove.reset();
  };
  /** After the pane moved to another runner, its heading takes focus. */
  const focusPane = () =>
    requestAnimationFrame(() => document.querySelector<HTMLElement>('h2[tabindex="-1"]')?.focus());
  const onCreate = async (name: string) => {
    setDialogError(undefined);
    setNameError(undefined);
    setCapRefused(false);
    try {
      const made = await create.mutateAsync({
        name,
        ...(dialog?.kind === 'duplicate' && { sourceRunnerId: dialog.runner.id }),
      });
      closeDialog();
      await open(made.id);
      focusPane();
    } catch (e) {
      const problem = fieldErrorsFromProblem(e, { '/name': 'name' });
      setNameError(
        problem.fields.name !== undefined && e instanceof ApiError && e.status === 409
          ? nameTakenMessage(name, runners)
          : problem.fields.name,
      );
      if (problem.fields.name === undefined && e instanceof ApiError && e.status === 409) {
        // A 409 with no name field on a create is the cap (a taken name carries the /name pointer).
        setCapRefused(true);
      } else if (problem.fields.name === undefined) {
        setDialogError({
          title: e instanceof ApiError ? e.title : (problem.form ?? GENERIC),
          ...(requestIdOf(e) !== undefined && { requestId: requestIdOf(e) }),
        });
      }
    }
  };

  const deleting = dialog?.kind === 'delete';
  const canReadRules = useCan(org, 'rule:read', { projectId });
  const rules = useQuery({ ...deskQueries.allRules(org, projectId), enabled: deleting && canReadRules });
  const deleteTarget = dialog?.kind === 'delete' ? dialog.runner : undefined;
  // Usage and the default flag are read live; the name and the id stay those of the runner the dialog was opened on.
  const liveTarget = runners.find((r) => r.id === deleteTarget?.id) ?? deleteTarget;
  const spawnerNames = (rules.data?.items ?? []).filter((r) => r.runnerId === deleteTarget?.id).map((r) => r.name);
  const onDelete = async () => {
    if (deleteTarget === undefined) return;
    try {
      await remove.mutateAsync(deleteTarget.id);
      closeDialog();
      await open(undefined);
      focusPane();
    } catch {
      // The dialog shows why from the mutation's error.
    }
  };
  const deleteDialog = ((): DeleteRunnerDialogProps | undefined => {
    if (!deleting || deleteTarget === undefined || liveTarget === undefined) return undefined;
    const base = { name: deleteTarget.name, onKeep: closeDialog, onDelete: () => void onDelete() };
    if (liveTarget.isDefault) return { ...base, state: 'blockedDefault' };
    if (liveTarget.usage.rules > 0) {
      return {
        ...base,
        state: 'blockedSpawners',
        spawners: { count: liveTarget.usage.rules, ...(spawnerNames.length > 0 && { names: spawnerNames }) },
      };
    }
    if (liveTarget.usage.blockingRuns > 0) return { ...base, state: 'blockedRuns' };
    if (remove.isPending) return { ...base, state: 'deleting' };
    if (remove.error instanceof ApiError && remove.error.status === 409) {
      return {
        ...base,
        state: 'blockedServer',
        reason: { title: remove.error.title, detail: remove.error.detail ?? remove.error.title },
      };
    }
    if (remove.isError) {
      return {
        ...base,
        state: 'error',
        error: {
          title: remove.error instanceof ApiError ? remove.error.title : GENERIC,
          ...(requestIdOf(remove.error) !== undefined && { requestId: requestIdOf(remove.error) }),
        },
      };
    }
    return { ...base, state: 'confirm' };
  })();
  const runnerDialog: RunnerDialogProps | undefined =
    dialog?.kind === 'new' || dialog?.kind === 'duplicate'
      ? {
          mode: dialog.kind,
          ...(dialog.kind === 'duplicate' && { sourceName: dialog.runner.name }),
          saving: create.isPending,
          limitReached: capRefused || runners.length >= RUNNERS_MAX_PER_PROJECT,
          ...(nameError !== undefined && { nameError }),
          ...(dialogError !== undefined && { error: dialogError }),
          onCancel: closeDialog,
          onSubmit: (name) => void onCreate(name),
        }
      : undefined;

  const environment = useRunnerEnvironment({
    org,
    projectId,
    runnerId: active.id,
    exposedSecrets: active.exposedSecrets,
    tab,
    now,
  });
  const script = useRunnerScript({ org, projectId, runner: active, tab, now });
  const network = useRunnerNetwork({ org, projectId, runner: active, tab, mayUpdate: permissions.update });

  return (
    <DeskRunners
      frame={frame}
      runners={runners.map((r) => toRunnerListItem(r, paths.runner(r.id)))}
      activeId={active.id}
      onSelect={(id) => void open(id)}
      tab={tab}
      onTabChange={(next) =>
        void navigate({
          search: (prev) => ({ ...prev, tab: next === 'general' ? undefined : next, profile: undefined }),
        })
      }
      permissions={permissions}
      general={{ ...toRunnerGeneral(active), maximum }}
      generalSaving={saveGeneral.saving}
      {...(shown && { generalErrors: shown.fieldErrors })}
      {...(shown?.error !== undefined && { generalError: shown.error })}
      onSaveGeneral={(draft) => void onSaveGeneral(draft)}
      environment={environment}
      {...(script && { script })}
      {...(network && { network })}
      onNew={() => setDialog({ kind: 'new' })}
      onDuplicate={() => setDialog({ kind: 'duplicate', runner: active })}
      onDelete={() => setDialog({ kind: 'delete', runner: active })}
      {...(runnerDialog && { runnerDialog })}
      {...(deleteDialog && { deleteDialog })}
    />
  );
}

/** A save of one network profile of a runner: in flight, or why it was refused. */
interface NetworkSave {
  saving?: boolean;
  ruleError?: string;
  saveError?: { title: string; requestId?: string };
}

/**
 * The Network access tab of the open runner and profile. The form takes the saved values once, so after a save the
 * props are withheld for one render and it mounts again with the stored rules.
 */
function useRunnerNetwork({
  org,
  projectId,
  runner,
  tab,
  mayUpdate,
}: {
  org: string;
  projectId: string;
  runner: RunnerDto;
  tab: RunnerPaneTab;
  mayUpdate: boolean;
}): DeskRunnersProps['network'] {
  const toast = useToast();
  const navigate = useNavigate({ from: Route.fullPath });
  const profile = Route.useSearch().profile ?? NETWORK_PROFILES[0] ?? 'setup';
  const saved = runner.networkProfiles[profile];
  /** What the save states and the remount belong to. */
  const key = `${runner.id}:${profile}`;
  const { mutateAsync } = useSaveRunnerNetwork(org, projectId);
  const [saves, setSaves] = useState<Partial<Record<string, NetworkSave>>>({});
  const set = (of: string, save: NetworkSave | undefined) => setSaves((all) => ({ ...all, [of]: save }));
  /** The saved runner and profile whose form is to mount again. */
  const [reload, setReload] = useState<string>();
  // A timer, so the refetched list has reached this component before the form mounts.
  useEffect(() => {
    if (!reload) return undefined;
    const t = setTimeout(() => setReload(undefined), 0);
    return () => clearTimeout(t);
  }, [reload]);
  // Leaving the tab, the runner or the profile drops a refusal with the edits it was about.
  const open = tab === 'network' ? key : undefined;
  const [lastOpen, setLastOpen] = useState(open);
  if (lastOpen !== open) {
    setLastOpen(open);
    setSaves((all) => Object.fromEntries(Object.entries(all).filter(([id, s]) => id === open || s?.saving)));
  }

  const onSave = async (draft: NetworkDraft) => {
    const request = networkRequest(draft, saved);
    if (!request.ok) {
      set(key, { ruleError: request.ruleError });
      return;
    }
    set(key, { saving: true });
    try {
      await mutateAsync({ runnerId: runner.id, profile, body: request.body });
    } catch (e) {
      const problem = fieldErrorsFromProblem(e, { '/allowedRules': 'rules' });
      set(
        key,
        problem.fields.rules !== undefined
          ? { ruleError: problem.fields.rules }
          : {
              saveError: {
                title: e instanceof ApiError ? e.title : (problem.form ?? GENERIC),
                ...(requestIdOf(e) !== undefined && { requestId: requestIdOf(e) }),
              },
            },
      );
      return;
    }
    set(key, undefined);
    toast.show({ tone: 'ok', title: `${NETWORK_PROFILE_TEXTS[profile].name} network access saved` });
    // A save that sent the saved rules in place of a bad line keeps the typed text.
    if (request.body.allowedRules !== saved.allowedRules) setReload(key);
  };

  if (reload === key) return undefined;
  return {
    profile,
    onProfileChange: (next) =>
      void navigate({ search: (prev) => ({ ...prev, profile: next === NETWORK_PROFILES[0] ? undefined : next }) }),
    value: toNetworkDraft(saved),
    readOnly: !mayUpdate,
    packageManagers,
    ...saves[key],
    onSave: (draft) => void onSave(draft),
  };
}

interface EnvGroupArgs {
  org: string;
  projectId: string;
  runnerId: string;
  kind: EnvKind;
  page: number;
  /** Lists load only while the Environment tab is open. */
  enabled: boolean;
  canWrite: boolean;
  /** Secret lists only: the project secret-policy read, for the mode picker and the Turned off marker. */
  secretPolicy?: SecretPolicyState;
  now: Date;
  goToPage(page: number, replace?: boolean): void;
}

/** One list of the Environment tab: its page query, paging, loading and error state, and its writes. */
function useEnvGroup({
  org,
  projectId,
  runnerId,
  kind,
  page,
  enabled,
  canWrite,
  secretPolicy,
  now,
  goToPage,
}: EnvGroupArgs): EnvListGroup {
  const toast = useToast();
  const [pageSize] = usePageSize();
  const query = useQuery({
    ...setupQueries.env(org, projectId, { kind, page, pageSize }, runnerId),
    placeholderData: keepPreviousData,
    enabled,
  });
  const total = query.data?.total ?? 0;
  useClampToLastPage(page, pageSize, total, (p) => goToPage(p, true));
  const pagination = usePaginationProps({
    page: query.data?.page ?? page,
    pageSize: query.data?.pageSize,
    total,
    busy: query.isPlaceholderData,
    go: goToPage,
  });
  const create = useCreateEnvEntry(org, projectId, kind, runnerId);
  const update = useUpdateEnvEntry(org, projectId, kind, runnerId);
  const remove = useRemoveEnvEntry(org, projectId, kind, runnerId);
  const failed = query.isError && query.data === undefined;
  return {
    entries: toEnvRows(query.data?.items ?? [], now),
    total,
    loading: query.isPending,
    ...(failed && {
      loadError: {
        message: LOAD_ENV_ERROR,
        ...(requestIdOf(query.error) !== undefined && { requestId: requestIdOf(query.error) }),
      },
    }),
    onRetry: () => void query.refetch(),
    canWrite,
    pagination,
    ...(secretPolicy !== undefined && { secretPolicy }),
    onCreate: async (input) => {
      const error = await create.save(input);
      if (error === null) toast.show({ tone: 'ok', title: `Added ${input.name}` });
      return error;
    },
    onUpdate: (name, value, setting) => update.save({ name, value, ...setting }),
    onRemove: (name) => remove.save(name),
  };
}

/** The Environment tab of the open runner: both lists, and whether a setup test of this runner is running. */
function useRunnerEnvironment(args: {
  org: string;
  projectId: string;
  runnerId: string;
  exposedSecrets: number;
  tab: RunnerPaneTab;
  now: Date;
}): NonNullable<DeskRunnersProps['environment']> {
  const { org, projectId, runnerId, exposedSecrets, tab, now } = args;
  const navigate = useNavigate({ from: Route.fullPath });
  const search = Route.useSearch();
  const latest = useQuery({ ...setupQueries.latest(org, projectId, runnerId), enabled: tab === 'environment' });
  const common = { org, projectId, runnerId, now, enabled: tab === 'environment' };
  // The read says whether Exposed may be picked; until it answers, or when it failed, Exposed stays disabled.
  const policyRead = useQuery({ ...projectSecretPolicyQuery(org, projectId), enabled: tab === 'environment' });
  const secretPolicy: SecretPolicyState = policyRead.data ?? (policyRead.isError ? 'error' : 'loading');
  const variables = useEnvGroup({
    ...common,
    kind: 'plain',
    page: pageOfSearch({ page: search.varsPage }),
    canWrite: useCan(org, 'setup:update', { projectId }),
    goToPage: (p, replace = false) =>
      void navigate({ search: (prev) => ({ ...prev, varsPage: pageToSearch(p) }), replace }),
  });
  const secrets = useEnvGroup({
    ...common,
    kind: 'secret',
    secretPolicy,
    page: pageOfSearch({ page: search.secretsPage }),
    canWrite: useCan(org, 'secret:update', { projectId }),
    goToPage: (p, replace = false) =>
      void navigate({ search: (prev) => ({ ...prev, secretsPage: pageToSearch(p) }), replace }),
  });
  const running = latest.data?.endedAt === null && latest.data.status === 'running';
  return { variables, secrets, testRunning: running, exposedSecrets };
}

/**
 * The Setup script tab of the open runner: its reads (only while the tab is open), saves, tests and the version in the
 * editor. The editor takes its text once, so the props are withheld (the editor unmounts) until the script is there, and
 * for one render whenever the runner changes or a version is opened or restored, so it mounts again with the new text.
 */
function useRunnerScript(args: {
  org: string;
  projectId: string;
  runner: RunnerDto;
  tab: RunnerPaneTab;
  now: Date;
}): DeskRunnersProps['script'] {
  const { org, projectId, runner, tab, now } = args;
  const runnerId = runner.id;
  const onTab = tab === 'script';
  const qc = useQueryClient();
  const navigate = useNavigate({ from: Route.fullPath });
  const search = Route.useSearch();
  const currentPage = pageOfSearch(search);
  const [pageSize] = usePageSize();
  const script = useQuery({ ...setupQueries.script(org, projectId, runnerId), enabled: onTab });
  const versions = useQuery({
    ...setupQueries.versions(org, projectId, { page: currentPage, pageSize }, runnerId),
    placeholderData: keepPreviousData,
    enabled: onTab,
  });
  const plugins = useQuery({ ...setupQueries.plugins(org, projectId), enabled: onTab });
  const latest = useQuery({ ...setupQueries.latest(org, projectId, runnerId), enabled: onTab });
  // What a test may run with: without `agent:read` there is no picker and the default agent is tested.
  const mayReadAgents = useCan(org, 'agent:read', { projectId });
  const agents = useQuery({ ...deskQueries.allAgents(org, projectId), enabled: onTab && mayReadAgents });
  const agentPlugins = useQuery({ ...projectPluginsQuery(projectId), enabled: onTab });
  const current = latest.data ?? null;
  const stream = useSetupTest(onTab ? current?.id : undefined);
  const kinds = plugins.data?.agents.map((a) => a.kind) ?? [];
  const byKind = useQueries({
    queries: kinds.map((kind) => ({ ...setupQueries.latestOfKind(org, projectId, kind, runnerId), enabled: onTab })),
  });
  const kindTests = Object.fromEntries(
    kinds.map((kind, i) => {
      const q = byKind[i];
      if (q?.data !== undefined) return [kind, { test: q.data }];
      return [kind, q?.isError ? { failed: true as const } : undefined];
    }),
  );

  const goToPage = (p: number, replace = false) =>
    void navigate({ search: (prev) => ({ ...prev, page: pageToSearch(p) }), replace });
  useClampToLastPage(currentPage, pageSize, versions.data?.total ?? 0, (p) => goToPage(p, true));
  const versionsPagination = usePaginationProps({
    page: versions.data?.page ?? currentPage,
    pageSize: versions.data?.pageSize,
    total: versions.data?.total ?? 0,
    busy: versions.isPlaceholderData,
    go: goToPage,
  });

  // The version the draft started from: the script as first loaded, then each version this page saved. A runner switch
  // starts over (the key below remounts nothing here, so the state is reset by runner).
  const [base, setBase] = useState<{ runnerId: string; version: number | null }>();
  const baseVersion = base?.runnerId === runnerId ? base.version : (script.data?.version ?? null);
  const [actionError, setActionError] = useState<string>();
  const [draftOf, setDraft] = useState<{ runnerId: string; body: string; key: number }>();
  const draft = draftOf?.runnerId === runnerId ? draftOf : undefined;
  const [logOpen, setLogOpen] = useState(false);
  // Kept here, above the editor, which is remounted on a runner switch and on a viewed or restored version.
  const [pickedAgentId, setPickedAgentId] = useState<string>();

  const save = useSaveSetupScript(org, projectId, runnerId);
  const create = useCreateSetupTest(org, projectId, runnerId);
  const end = useEndSetupTest(org, projectId, runnerId);

  // Status frames keep the latest test's cache current (the test panel, then the last-test banner after it ends).
  const streamed = stream.test;
  useEffect(() => {
    if (streamed)
      qc.setQueryData(setupQueries.latest(org, projectId, runnerId).queryKey, (t) =>
        t?.id === streamed.id ? streamed : t,
      );
  }, [qc, org, projectId, runnerId, streamed]);

  const editorKey = `${runnerId}-${draft?.key ?? 0}`;
  const [mountedKey, setMountedKey] = useState('');
  useEffect(() => {
    if (mountedKey === editorKey) return undefined;
    const t = setTimeout(() => setMountedKey(editorKey), 0);
    return () => clearTimeout(t);
  }, [mountedKey, editorKey]);
  if (!onTab) return undefined;
  if (script.isError) {
    return { runnerName: runner.name, loadError: messageOf(script.error), plugins: { plugins: [] }, versions: [] };
  }
  if (!script.isSuccess || mountedKey !== editorKey) return undefined;

  const saved: SetupScriptDto | null = script.data;
  const ended = current !== null && (current.endedAt !== null || current.status === 'ended');
  const view = toRunnerSetupScriptProps(
    {
      runnerName: runner.name,
      runnerSize: runner.size,
      script: saved,
      versions: versions.data?.items ?? [],
      plugins: plugins.data ?? null,
      latest: current,
      events: stream.events,
      agents: agents.data?.items,
      agentPlugins: agentPlugins.data?.agents,
      kindTests,
    },
    now,
    { showEnded: logOpen },
  );
  const fail = (e: unknown) => setActionError(isStaleSetupScript(e) ? STALE_SETUP_SCRIPT : messageOf(e));

  const onSave = (body: string, note: string) => {
    const problem = setupScriptSaveProblem(body, note);
    if (problem !== undefined) {
      setActionError(problem);
      return;
    }
    setActionError(undefined);
    save.mutate(
      { body, note: note.trim(), baseVersion },
      { onSuccess: (done) => setBase({ runnerId, version: done.version }), onError: fail },
    );
  };

  const onTest = (body: string, agentId?: string) => {
    if (create.isPending) return;
    const problem = setupScriptSaveProblem(body, '');
    if (problem !== undefined) {
      setActionError(problem);
      return;
    }
    setActionError(undefined);
    create.mutate(
      { script: body, ...(agentId !== undefined && { agentId }) },
      { onSuccess: () => setLogOpen(false), onError: fail },
    );
  };

  const onEndTest = () => {
    if (current === null) return;
    // An ended test opened as a log has no workspace left: End closes the log.
    if (ended) {
      setLogOpen(false);
      return;
    }
    end.mutate(current.id, { onError: fail });
  };

  /** A saved version's text, for the editor. */
  const loadVersion = (version: number) =>
    qc.fetchQuery(setupQueries.version(org, projectId, version, runnerId)).catch((e: unknown) => {
      fail(e);
      return undefined;
    });

  const onViewVersion = (version: number) => {
    setActionError(undefined);
    void loadVersion(version).then((v) => {
      if (v) setDraft({ runnerId, body: v.body, key: (draftOf?.key ?? 0) + 1 });
    });
  };

  const onRestore = (version: number) => {
    setActionError(undefined);
    void loadVersion(version).then((v) => {
      if (!v) return;
      save.mutate(
        { body: v.body, note: `Restored from version ${version}`, baseVersion },
        {
          onSuccess: (done) => {
            setBase({ runnerId, version: done.version });
            setDraft({ runnerId, body: done.body, key: (draftOf?.key ?? 0) + 1 });
          },
          onError: fail,
        },
      );
    });
  };

  return {
    ...view,
    ...(draft && { draft: draft.body }),
    plugins: plugins.isPending
      ? { plugins: [], loading: true }
      : plugins.isError
        ? { plugins: [], error: 'Could not load the plugins. Reload to try again.' }
        : view.plugins,
    versionsTotal: versions.data?.total ?? 0,
    versionsPagination,
    versionsLoading: versions.isPending,
    versionsError: versions.isError ? 'Could not load the version history. Reload to try again.' : undefined,
    saving: save.isPending,
    saveError: actionError,
    onSave,
    onTest,
    ...(pickedAgentId !== undefined && { pickedAgentId }),
    onPickAgent: setPickedAgentId,
    onEndTest,
    onViewLog: () => setLogOpen(true),
    onViewVersion,
    onRestore,
  };
}
