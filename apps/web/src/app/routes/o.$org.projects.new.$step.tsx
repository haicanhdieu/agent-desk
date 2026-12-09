import {
  AGENT_KIND_CAPABILITIES,
  AGENT_KINDS_COMING_SOON,
  AgentKind,
  type CreateRuleRequest,
  type ProjectDto,
  type RunnerSize,
  WebhookReason,
} from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, notFound, redirect, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useNow } from '@/app/useNow';
import { relativeTime } from '@/features/relativeTime';
import { agentStatusText, type ProviderPickerOption, type RuleDraft } from '@/components';
import { toModelList, type ModelList } from '@/components/ModelPicker';
import { CommandChip } from '@/ds';
import { pollIntervalLabel, refusedReasonOf } from '@/features/projects/map';
import { orgsQuery } from '@/features/auth/session';
import { providersQuery } from '@/features/connections/queries';
import { projectsQueries } from '@/features/projects/queries';
import { DEFAULT_RUNNER, REFRESH_ERROR, runnerMessage } from '@/features/desk/agent.form';
import { requirePermission, useCan } from '@/features/access/guards';
import { projectPaths } from '@/features/desk/frame';
import { deskQueries, projectResourcesQuery } from '@/features/desk/queries';
import { usePromptPreview } from '@/features/desk/promptPreview';
import { setupQueries as scriptQueries } from '@/features/setup-script/queries';
import { useSetupWarning } from '@/features/setup-script/useSetupWarning';
import { WorkspaceStep } from '@/features/setup/WorkspaceStep';
import {
  agentSummary,
  boardConnectionsOf,
  codeConnectionsOf,
  credentialDetail,
  defaultBoardConnectionId,
  lastEvent,
  modeGroupsOf,
  modeProblemOf,
  readySidesOf,
  ruleWhere,
  triggerModesFor,
  triggerProgress,
  webhookStatusOf,
  type ModePick,
} from '@/features/setup/map';
import {
  CredentialRefreshError,
  RuleSaveError,
  stepErrors,
  triggerSettingsOf,
  useSaveAgentStep,
  useSaveRepoStep,
  useSaveRulesStep,
  useSaveSkillsStep,
  type AgentTestFailure,
  type StepErrors,
} from '@/features/setup/mutations';
import { setupQueries } from '@/features/setup/queries';
import { resolveStep } from '@/features/setup/resume';
import { SetupSearch, SetupStepParam, stepIndex } from '@/features/setup/steps';
import { SKILL_TEMPLATES } from '@/features/setup/templates';
import { connectionCopy, DEFAULT_POLL_INTERVAL } from '@/mocks/connection';
import type { AgentKindView } from '@/mocks/types';
import { Setup1, Setup2, Setup3, Setup4, SetupReady, type Setup1Props, type Setup2Draft } from '@/screens';
import type { ModeSide } from '@/screens/Setup1';

// Setup (spec §4.5): one route per step, each saving on Continue. Which step shows comes only from the server's
// `project.setupStep` (via `?project=`): asking for a later step than the project has reached redirects there.

export const Route = createFileRoute('/o/$org/projects/new/$step')({
  staticData: { chrome: { mode: 'wizard', scope: 'org', crumb: 'New project' } },
  validateSearch: (search) => SetupSearch.parse(search),
  beforeLoad: async ({ context: { queryClient }, params, search }) => {
    // Creating a project is org-level `project:create`; refused before the step is read or anything is requested.
    await requirePermission(queryClient, params.org, 'project:create');
    const requested = SetupStepParam.safeParse(params.step);
    if (!requested.success) throw notFound();
    const project = search.project
      ? await queryClient.ensureQueryData(projectsQueries.detail(params.org, search.project))
      : null;
    const step = resolveStep(requested.data, project);
    if (step !== requested.data) {
      throw redirect({
        to: '/o/$org/projects/new/$step',
        params: { org: params.org, step },
        search: project ? { project: project.id } : {},
        replace: true,
      });
    }
    return { step };
  },
  loaderDeps: ({ search }) => ({ project: search.project }),
  loader: async ({ context: { queryClient, step }, params: { org }, deps }) => {
    const projectId = deps.project;
    const ensure = queryClient.ensureQueryData.bind(queryClient);
    if (step === 'repo') {
      const [connections] = await Promise.all([
        ensure(setupQueries.connections(org)),
        ensure(providersQuery(org)),
        ...(projectId ? [ensure(projectsQueries.connection(org, projectId))] : []),
      ]);
      // The lists the pickers open on; a failure shows in the picker, so it does not fail the page.
      if (!projectId) {
        const code = codeConnectionsOf(connections).find((c) => c.health === 'working');
        const board = connections.find((c) => c.id === defaultBoardConnectionId(code?.id ?? '', connections));
        await Promise.all([
          ...(code ? [queryClient.prefetchQuery(setupQueries.repos(org, code.id))] : []),
          ...(board?.health === 'working' ? [queryClient.prefetchQuery(setupQueries.boards(org, board.id))] : []),
        ]);
      }
      return;
    }
    if (!projectId) return;
    await Promise.all([
      ensure(setupQueries.agent(org, projectId)),
      ...(step === 'setup' ? [ensure(scriptQueries.script(org, projectId))] : []),
      ...(step === 'rules' || step === 'ready' ? [ensure(setupQueries.skills(org, projectId))] : []),
      ...(step === 'ready'
        ? [ensure(setupQueries.rules(org, projectId)), ensure(projectsQueries.connection(org, projectId))]
        : []),
    ]);
  },
  component: SetupPage,
});

/**
 * A picker's list from its query: loading until the query answers, an error with the request id, else the items.
 * Revisited (`only` and `fallback`), only the project's own entry is listed; when the provider no longer lists it, the
 * project's own record stands in, so its trigger settings can still be changed.
 */
function pickList<T>(
  q: { isPending: boolean; isError: boolean; error: unknown; data: T[] | undefined },
  only?: (item: T) => boolean,
  fallback?: T,
): PickList<T> {
  if (q.isPending) return { state: 'loading' };
  if (only === undefined || fallback === undefined) {
    if (q.isError)
      return {
        state: 'error',
        ...(q.error instanceof ApiError && q.error.requestId && { requestId: q.error.requestId }),
      };
    return { state: 'ready', items: q.data ?? [] };
  }
  const found = (q.data ?? []).filter(only);
  return { state: 'ready', items: found.length > 0 ? found : [fallback] };
}

type PickList<T> = { state: 'loading' } | { state: 'error'; requestId?: string } | { state: 'ready'; items: T[] };

type ConnectionsProps = Extract<Setup1Props, { codeConnections: unknown }>;
type Setup1ConnectionsDraft = Parameters<NonNullable<ConnectionsProps['onContinue']>>[0];

function SetupPage() {
  const { step } = Route.useRouteContext();
  const { org } = Route.useParams();
  const { project: projectId } = Route.useSearch();
  if (step === 'repo') return <RepoStep org={org} projectId={projectId} />;
  // beforeLoad sends every later step without a project to `repo`.
  if (!projectId) throw notFound();
  switch (step) {
    case 'agent':
      return <AgentStep org={org} projectId={projectId} />;
    case 'setup':
      return <WorkspaceSetupStep org={org} projectId={projectId} />;
    case 'skills':
      return <SkillsStep org={org} projectId={projectId} />;
    case 'rules':
      return <RulesStep org={org} projectId={projectId} />;
    case 'ready':
      return <ReadyStep org={org} projectId={projectId} />;
  }
}

type LaterStep = 'agent' | 'setup' | 'skills' | 'rules' | 'ready';

/** Moves to `step` of the same project. */
function useGoToStep(org: string) {
  const navigate = useNavigate();
  return (step: LaterStep, project: ProjectDto) =>
    navigate({ to: '/o/$org/projects/new/$step', params: { org, step }, search: { project: project.id } });
}

const stepHref = (org: string, step: SetupStepParam, projectId: string) =>
  `/o/${encodeURIComponent(org)}/projects/new/${step}?project=${encodeURIComponent(projectId)}`;

const noErrors = { fields: {} };

const REPO_POINTERS = {
  '/name': 'name',
  '/repoPath': 'repo',
  '/codeConnectionId': 'repo',
  '/boardConnectionId': 'board',
  '/boardPath': 'board',
  '/triggerMode': 'mode',
  '/pollIntervalSeconds': 'mode',
  '/codeTriggerMode': 'codeMode',
  '/codePollIntervalSeconds': 'codeMode',
} as const;

function RepoStep({ org, projectId }: { org: string; projectId?: string }) {
  const now = useNow();
  const goTo = useGoToStep(org);
  const navigate = useNavigate();
  const { data: project } = useQuery({ ...projectsQueries.detail(org, projectId ?? ''), enabled: !!projectId });
  const { data: progress, refetch: refetchProgress } = useQuery({
    ...projectsQueries.connection(org, projectId ?? ''),
    enabled: !!projectId,
  });
  const { data: connections } = useSuspenseQuery(setupQueries.connections(org));
  const { data: providers } = useSuspenseQuery(providersQuery(org));
  const { data: orgs } = useSuspenseQuery(orgsQuery);
  const canConnect = useCan(org, 'connection:create');
  const save = useSaveRepoStep(org);
  const [errors, setErrors] = useState<StepErrors<'name' | 'repo' | 'board' | 'mode' | 'codeMode'>>(noErrors);
  // What was picked in the lists and the mode groups, and why a Webhook save was refused, per side.
  const [repoPicked, setRepoPicked] = useState('');
  const [boardPicked, setBoardPicked] = useState('');
  const [modePicks, setModePicks] = useState<Partial<Record<ModeSide, ModePick>>>({});
  const [saveReasons, setSaveReasons] = useState<Partial<Record<'code' | 'board', WebhookReason>>>({});
  // What the person picked; until then the first code connection, and the board of the same connection when it has one.
  const [codePick, setCodePick] = useState<string | undefined>();
  const [boardPick, setBoardPick] = useState<string | undefined>();

  // Revisited: the connections, repository and board are fixed once the project exists.
  const codeConnections = project
    ? connections.filter((c) => c.id === (project.codeConnectionId ?? ''))
    : codeConnectionsOf(connections);
  const codeConnectionId = project?.codeConnectionId ?? codePick ?? codeConnections[0]?.id ?? '';
  const boardConnections = project
    ? connections.filter((c) => c.id === (project.boardConnectionId ?? ''))
    : boardConnectionsOf(connections);
  const boardConnectionId =
    project?.boardConnectionId ?? boardPick ?? defaultBoardConnectionId(codeConnectionId, connections);
  const working = (id: string) => connections.find((c) => c.id === id)?.health === 'working';

  // Overrides the global no-refetch-on-focus default: the list is the provider's and changes in another tab. The stale
  // time still applies, and it is only wanted while the list is shown (no project yet).
  const repoQuery = useQuery({
    ...setupQueries.repos(org, codeConnectionId),
    enabled: working(codeConnectionId),
    refetchOnWindowFocus: !project,
  });
  const boardQuery = useQuery({
    ...setupQueries.boards(org, boardConnectionId),
    enabled: working(boardConnectionId),
    refetchOnWindowFocus: !project,
  });
  const repos = pickList(
    repoQuery,
    project && ((r) => r.repoPath === (project.repoPath ?? '')),
    project && {
      repoPath: project.repoPath ?? '',
      private: true,
      defaultBranch: project.defaultBranch ?? 'main',
      triggerModes: ['polling'],
      webhookReason: null,
    },
  );
  const boards = pickList(
    boardQuery,
    project && ((b) => b.path === (project.boardPath ?? '')),
    project && {
      path: project.boardPath ?? '',
      name: project.boardPath ?? '',
      openTickets: null,
      triggerModes: ['polling'],
      webhookReason: null,
    },
  );

  const boardConnection = boardConnections.find((c) => c.id === boardConnectionId);
  const orgName = orgs.find((o) => o.slug === org)?.name ?? org;
  const codeConnection = codeConnections.find((c) => c.id === codeConnectionId) ?? null;
  const heard = progress ? triggerProgress(progress, now) : {};
  const after = projectId && progress ? webhookStatusOf(progress) : null;

  // Once the project exists its saved modes seed the groups; before that every group starts on Polling.
  const interval = progress?.polling ? pollIntervalLabel(progress.polling.intervalSeconds) : DEFAULT_POLL_INTERVAL;
  const codeSide = progress?.code ?? null;
  const saved: Partial<Record<ModeSide, ModePick>> = progress
    ? {
        both: { mode: progress.mode, interval },
        board: { mode: progress.mode, interval },
        ...(codeSide && {
          code: {
            mode: codeSide.mode,
            interval: codeSide.polling ? pollIntervalLabel(codeSide.polling.intervalSeconds) : DEFAULT_POLL_INTERVAL,
          },
        }),
      }
    : {};
  const repoPath = project?.repoPath ?? repoPicked;
  const boardPath = project?.boardPath ?? boardPicked;
  const found = {
    repo: repos.state === 'ready' ? (repos.items.find((r) => r.repoPath === repoPath) ?? null) : null,
    board: boards.state === 'ready' ? (boards.items.find((b) => b.path === boardPath) ?? null) : null,
  };
  // A saved project offers the modes its sides were saved with.
  const repoItem = found.repo && progress ? { ...found.repo, triggerModes: (codeSide ?? progress).modes } : found.repo;
  const boardItem = found.board && progress ? { ...found.board, triggerModes: progress.modes } : found.board;
  const reasons = { ...after?.reasons, ...saveReasons };
  const problem = (side: 'code' | 'board') => {
    const reason = reasons[side];
    const connection = side === 'code' ? codeConnection : (boardConnection ?? null);
    return reason && connection ? modeProblemOf(reason, side, connection, providers) : undefined;
  };
  const sideProblems = { code: problem('code'), board: problem('board') };
  const groups = modeGroupsOf({
    code: codeConnection,
    board: boardConnection ?? null,
    repo: repoItem,
    boardPick: boardItem,
    providers,
    picks: { ...saved, ...modePicks },
    errors: {
      ...(sideProblems.board && { both: sideProblems.board, board: sideProblems.board }),
      ...(sideProblems.code && { code: sideProblems.code }),
    },
  });

  const onContinue = async (d: Setup1ConnectionsDraft) => {
    setErrors(noErrors);
    setSaveReasons({});
    const settings = {
      ...(d.name.trim() !== '' && { name: d.name.trim() }),
      ...triggerSettingsOf(d.modeGroups ?? [{ side: 'both', mode: d.mode, interval: d.interval }]),
    };
    try {
      let saved: ProjectDto;
      if (project) saved = await save.mutateAsync({ kind: 'update', project, body: settings });
      else {
        const missing = {
          ...(d.repoPath === '' && { repo: 'Pick a repository.' }),
          ...(d.boardPath === '' && { board: 'Pick a board.' }),
        };
        if (Object.keys(missing).length > 0) {
          setErrors({ fields: missing });
          return;
        }
        saved = await save.mutateAsync({
          kind: 'create',
          // Placeholder until Task 19: a project is created without sides; the repository step is kept but unused.
          body: settings,
        });
        // The history entry of this step now names the project, so Back from `agent` updates it instead of
        // creating the same repo again (409).
        await navigate({
          to: '/o/$org/projects/new/$step',
          params: { org, step: 'repo' },
          search: { project: saved.id },
          replace: true,
        });
      }
      await goTo('agent', saved);
    } catch (e) {
      const all = stepErrors(e, REPO_POINTERS);
      // A refused Webhook names its reason: it shows under its group, and every pick stays.
      const refused: Partial<Record<'code' | 'board', WebhookReason>> = {};
      const fields = { ...all.fields };
      for (const [key, side, pointer] of [
        ['mode', 'board', '/triggerMode'],
        ['codeMode', 'code', '/codeTriggerMode'],
      ] as const) {
        const reason = WebhookReason.safeParse(e instanceof ApiError ? refusedReasonOf(e, pointer) : fields[key]);
        if (!reason.success) continue;
        refused[side] = reason.data;
        delete fields[key];
      }
      setSaveReasons(refused);
      setErrors({ ...all, fields });
    }
  };

  return (
    <Setup1
      key={project?.id ?? 'new'}
      exitHref={`/o/${encodeURIComponent(org)}/projects`}
      projectName={project?.name ?? ''}
      orgName={orgName}
      providers={providers}
      codeConnections={codeConnections}
      boardConnections={boardConnections}
      codeConnectionId={codeConnectionId}
      boardConnectionId={boardConnectionId}
      repos={repos}
      boards={boards}
      selectedRepo={project?.repoPath ?? undefined}
      selectedBoard={project?.boardPath ?? undefined}
      triggerModes={triggerModesFor(providers, boardConnection)}
      modeGroups={groups}
      webhookStatus={after?.status}
      onGroupModeChange={(side, next) => setModePicks((p) => ({ ...p, [side]: next }))}
      mode={project?.triggerMode}
      pollInterval={project ? pollIntervalLabel(project.pollIntervalSeconds) : undefined}
      polling={heard.polling}
      fieldErrors={errors.fields}
      errors={errors.fields}
      formError={errors.form}
      canConnect={canConnect}
      connectionsHref={`/o/${encodeURIComponent(org)}/settings/connections`}
      onCodeConnectionChange={(id) => {
        setCodePick(id);
        setRepoPicked('');
      }}
      onBoardConnectionChange={(id) => {
        setBoardPick(id);
        setBoardPicked('');
      }}
      onRepoChange={setRepoPicked}
      onBoardChange={setBoardPicked}
      onRetryRepos={() => void repoQuery.refetch()}
      onRetryBoards={() => void boardQuery.refetch()}
      onCheckAgain={projectId ? () => void refetchProgress() : undefined}
      onContinue={(d: Setup1ConnectionsDraft) => void onContinue(d)}
      saving={save.isPending}
    />
  );
}

const AGENT_POINTERS = {
  '/value': 'credential',
  '/type': 'credential',
  '/model': 'model',
  '/baseUrl': 'baseUrl',
  '/runnerSize/cpuMillicores': 'runnerCpu',
  '/runnerSize/memoryMiB': 'runnerMemory',
} as const;

const AGENT_KIND_VIEWS: AgentKindView[] = AgentKind.options.map((kind) => ({
  kind,
  ...AGENT_KIND_CAPABILITIES[kind],
}));

/** The picker's cards: every runnable kind when the person may change agents, else only the project's own. */
function agentProviders(current: string, anyKind: boolean): ProviderPickerOption[] {
  return [
    ...AGENT_KIND_VIEWS.map((k) => ({
      kind: k.kind,
      label: k.label,
      logo: k.logo,
      available: anyKind || k.kind === current,
    })),
    ...AGENT_KINDS_COMING_SOON.map((c) => ({ kind: c.id, label: c.label, logo: c.logo, available: false })),
  ];
}

/** The standard names of each kind (BR-19): a kind other than the saved agent's never shows another kind's names. */
const BUILTIN_MODEL_LISTS: Record<AgentKind, ModelList> = {
  claude: builtinList('claude'),
  codex: builtinList('codex'),
  opencode: builtinList('opencode'),
};
function builtinList(kind: AgentKind): ModelList {
  return {
    models: AGENT_KIND_CAPABILITIES[kind].builtinModels,
    state: { kind: 'fallback', reason: 'no_credential', host: null },
  };
}

type AgentStepErrors = StepErrors<'credential' | 'model' | 'baseUrl' | 'runnerCpu' | 'runnerMemory'>;

/** A refused save's field messages: the runner size ones arrive as API codes and are put into words. */
function withRunnerWords(errors: AgentStepErrors): AgentStepErrors {
  const { runnerCpu, runnerMemory } = errors.fields;
  return {
    ...errors,
    fields: {
      ...errors.fields,
      ...(runnerCpu !== undefined && { runnerCpu: runnerMessage(runnerCpu) }),
      ...(runnerMemory !== undefined && { runnerMemory: runnerMessage(runnerMemory) }),
    },
  };
}

function AgentStep({ org, projectId }: { org: string; projectId: string }) {
  const now = useNow();
  const goTo = useGoToStep(org);
  const { data: project } = useSuspenseQuery(projectsQueries.detail(org, projectId));
  const { data: agent } = useSuspenseQuery(setupQueries.agent(org, projectId));
  const { save, continueAnyway, pending, progress } = useSaveAgentStep(org);
  // The web session only shows or hides; the API refuses a person who may not change agents or secrets.
  const mayUpdateAgents = useCan(org, 'agent:update', { projectId });
  const maySetSecrets = useCan(org, 'secret:update', { projectId });
  const mayChangeAgents = mayUpdateAgents && maySetSecrets;
  const [errors, setErrors] = useState<AgentStepErrors>(noErrors);
  const [testFailed, setTestFailed] = useState<AgentTestFailure>();
  // The size one run reserves: prefilled with the default, or what the project has saved when the step is revisited.
  const [runnerSize, setRunnerSize] = useState<RunnerSize>(project.runnerSize ?? DEFAULT_RUNNER);
  // Runs at once is measured against the project maximum (the org's, until the project has its own).
  const resources = useQuery(projectResourcesQuery(org, projectId));
  const models = useQuery(deskQueries.agentModels(org, agent.id));
  // BR-65: coming back once setup has moved past this step, the provider is read-only, credential or not. A retry in
  // the same visit keeps the project at `agent` and reuses the created agent.
  const resumed = stepIndex(project.setupStep) > stepIndex('agent');

  const onContinue = async (d: Setup2Draft) => {
    const size = d.runnerSize ?? DEFAULT_RUNNER;
    const fields: AgentStepErrors['fields'] = {};
    const kind = AgentKind.safeParse(d.provider);
    if (!kind.success) return;
    // On the saved agent the address changes only together with a token ('' clears it: the kind's default).
    const addressChanged = d.baseUrl !== (agent.baseUrl ?? '');
    if (
      kind.data === agent.provider &&
      agent.credential.set &&
      d.credential === '' &&
      addressChanged &&
      AGENT_KIND_CAPABILITIES[kind.data].baseUrl !== null
    ) {
      fields.baseUrl = 'Paste the token again to change the API address.';
    }
    if (size.cpuMillicores < 1) fields.runnerCpu = runnerMessage('runner_zero');
    if (size.memoryMiB < 1) fields.runnerMemory = runnerMessage('runner_zero');
    setErrors({ fields });
    setTestFailed(undefined);
    if (Object.keys(fields).length > 0) return;
    try {
      const done = await save(project, {
        kind: kind.data,
        model: d.model,
        runnerSize: size,
        credentialType: d.credentialType,
        credential: d.credential,
        baseUrl: d.baseUrl,
      });
      if (!done) return;
      if ('testFailed' in done) {
        setRunnerSize(size);
        setTestFailed(done.testFailed);
        return;
      }
      await goTo('setup', done.project);
    } catch (e) {
      if (e instanceof CredentialRefreshError) {
        const written = e.writeError === undefined ? { fields: {} } : stepErrors(e.writeError, AGENT_POINTERS);
        setErrors({ fields: written.fields, form: [written.form, REFRESH_ERROR].filter(Boolean).join(' ') });
      } else setErrors(withRunnerWords(stepErrors(e, AGENT_POINTERS)));
    }
  };

  const onContinueAnyway = async () => {
    try {
      await goTo('setup', await continueAnyway(project, runnerSize));
    } catch (e) {
      setErrors(withRunnerWords(stepErrors(e, AGENT_POINTERS)));
    }
  };

  // The saved agent's kind shows the provider's live list; while that list is only the standard names, and for every
  // other kind, the names come from the capability table (BR-19), never from the placeholder agent.
  const live = toModelList(models, agent.baseUrl);
  const own: ModelList =
    models.data?.source === 'builtin' ? { ...live, models: BUILTIN_MODEL_LISTS[agent.provider].models } : live;
  return (
    <Setup2
      exitHref={`/o/${encodeURIComponent(org)}/projects`}
      projectName={project.name}
      repo={project.repoPath ?? ''}
      kinds={AGENT_KIND_VIEWS}
      providers={agentProviders(agent.provider, mayChangeAgents)}
      savedProvider={agent.credential.set || resumed ? agent.provider : undefined}
      credentialType={agent.credential.type ?? undefined}
      credentialSaved={agent.credential.set}
      credentialInfo={
        agent.credential.set && resumed
          ? {
              setAt: agent.credential.updatedAt ? relativeTime(agent.credential.updatedAt, now) : '',
              setBy: agent.credential.setBy ?? '',
            }
          : undefined
      }
      savedName={resumed ? agent.name : undefined}
      secretState="entering"
      modelList={live}
      modelLists={{ ...BUILTIN_MODEL_LISTS, [agent.provider]: own }}
      baseUrl={agent.baseUrl ?? ''}
      model={agent.model}
      maxConcurrent={project.maxConcurrentRuns ?? 0}
      runner={{
        value: runnerSize,
        maximum: {
          cpuMillicores: resources.data?.cpu.maximum ?? 0,
          memoryMiB: resources.data?.memory.maximum ?? 0,
        },
        errors: { cpu: errors.fields.runnerCpu, memory: errors.fields.runnerMemory },
      }}
      backHref={stepHref(org, 'repo', projectId)}
      onContinue={(d) => void onContinue(d)}
      saving={pending}
      progress={progress}
      errors={errors.fields}
      formError={errors.form}
      testFailed={testFailed && { ...testFailed, status: agentStatusText(testFailed.status) }}
      onContinueAnyway={() => void onContinueAnyway()}
    />
  );
}

function WorkspaceSetupStep({ org, projectId }: { org: string; projectId: string }) {
  const goTo = useGoToStep(org);
  const { data: project } = useSuspenseQuery(projectsQueries.detail(org, projectId));
  const { data: agent } = useSuspenseQuery(setupQueries.agent(org, projectId));
  return (
    <WorkspaceStep
      org={org}
      project={project}
      credentialDetail={credentialDetail(agent)}
      backHref={stepHref(org, 'agent', projectId)}
      onDone={(saved) => void goTo('skills', saved)}
    />
  );
}

const SKILLS_POINTERS = { '/message': 'message' } as const;

function SkillsStep({ org, projectId }: { org: string; projectId: string }) {
  const goTo = useGoToStep(org);
  const { data: project } = useSuspenseQuery(projectsQueries.detail(org, projectId));
  const { data: agent } = useSuspenseQuery(setupQueries.agent(org, projectId));
  const save = useSaveSkillsStep(org);
  const [errors, setErrors] = useState<StepErrors<'message'>>(noErrors);
  const templates = SKILL_TEMPLATES;
  const names = templates.map((t) => t.name);

  const run = async (picked: string[], message: string) => {
    setErrors(noErrors);
    try {
      await goTo('rules', await save.mutateAsync({ project, names: picked, message }));
    } catch (e) {
      setErrors(stepErrors(e, SKILLS_POINTERS));
    }
  };

  return (
    <Setup3
      exitHref={`/o/${encodeURIComponent(org)}/projects`}
      projectName={project.name}
      repo={project.repoPath ?? ''}
      branch="main"
      templates={templates}
      selected={names}
      commitMessage={`Add Agent Desk skills: ${names.join(', ')}`}
      credentialDetail={credentialDetail(agent)}
      backHref={stepHref(org, 'setup', projectId)}
      onContinue={(d) => void run(d.names, d.message)}
      onSkip={() => void run([], '')}
      saving={save.isPending}
      errors={errors.fields}
      formError={errors.form}
    />
  );
}

const RULE_POINTERS = {
  '/command': 'command',
  '/labelFilter': 'labels',
  '/target': 'target',
  '/skillName': 'skill',
  '/prompt': 'prompt',
  '/model': 'model',
} as const;

const FOLLOW_UP = { command: 'code-review', target: 'pr', skill: 'code-review', enabled: true } as const;
const MODEL_REQUIRED = 'Enter a model name.';

function RulesStep({ org, projectId }: { org: string; projectId: string }) {
  const goTo = useGoToStep(org);
  const { data: project } = useSuspenseQuery(projectsQueries.detail(org, projectId));
  const { data: agent } = useSuspenseQuery(setupQueries.agent(org, projectId));
  const { data: skills } = useSuspenseQuery(setupQueries.skills(org, projectId));
  const save = useSaveRulesStep(org);
  const paths = projectPaths(org, projectId);
  const mayReadAgent = useCan(org, 'agent:read', { projectId });
  const [errors, setErrors] =
    useState<StepErrors<'command' | 'labels' | 'target' | 'skill' | 'prompt' | 'model'>>(noErrors);
  const models = useQuery(deskQueries.agentModels(org, agent.id));
  const promptPreview = usePromptPreview(org, projectId, true);
  const skillNames = skills.items.map((s) => s.name);
  const rule: RuleDraft = {
    command: 'code-build',
    target: 'issue',
    labels: ['user-story'],
    skill: skillNames.includes('code-build') ? 'code-build' : (skillNames[0] ?? 'code-build'),
    agentId: agent.id,
    agentLabel: agent.name,
    model: null,
    enabled: true,
  };

  const onContinue = async ({ rule: r, followUp }: { rule: RuleDraft; followUp: boolean }) => {
    setErrors(noErrors);
    // An Other model… with nothing typed is not saveable.
    if (r.model?.trim() === '') {
      setErrors({ fields: { model: MODEL_REQUIRED } });
      return;
    }
    const toRequest = (d: {
      command: string;
      target: RuleDraft['target'];
      labels: string[];
      skill: string;
      enabled: boolean;
      model?: string | null;
      kind?: RuleDraft['kind'];
      prompt?: string;
    }): CreateRuleRequest => {
      const common = {
        command: d.command.replace(/^\//, ''),
        labelFilter: d.labels,
        target: d.target,
        enabled: d.enabled,
        model: d.model == null ? null : d.model.trim(),
      };
      return d.kind === 'prompt'
        ? { ...common, kind: 'prompt', prompt: d.prompt ?? '' }
        : { ...common, kind: 'skill', skillName: d.skill };
    };
    const rules = [toRequest(r), ...(followUp ? [toRequest({ ...FOLLOW_UP, labels: [], model: null })] : [])];
    try {
      await goTo('ready', await save.mutateAsync({ project, rules }));
    } catch (e) {
      if (e instanceof RuleSaveError && e.index === 0) setErrors(stepErrors(e.cause, RULE_POINTERS));
      else if (e instanceof RuleSaveError) {
        const { form, fields } = stepErrors(e.cause, {});
        setErrors({
          fields: {},
          form: `The /${FOLLOW_UP.command} rule was not saved: ${form ?? Object.values(fields).join(' ')}`,
        });
      } else setErrors(stepErrors(e, {}));
    }
  };

  // Skipping creates no rule; it only marks setup ready.
  const onSkip = async () => {
    setErrors(noErrors);
    try {
      await goTo('ready', await save.mutateAsync({ project, rules: [] }));
    } catch (e) {
      setErrors(stepErrors(e, {}));
    }
  };

  return (
    <Setup4
      exitHref={`/o/${encodeURIComponent(org)}/projects`}
      projectName={project.name}
      repo={project.repoPath ?? ''}
      rule={rule}
      defaultAgentName={agent.name}
      skills={skillNames}
      modelList={toModelList(models, agent.baseUrl)}
      promptPreview={promptPreview}
      followUp={FOLLOW_UP}
      maxRunsPerTicket={project.maxRunsPerTicket}
      credentialDetail={credentialDetail(agent)}
      backHref={stepHref(org, 'skills', projectId)}
      {...(mayReadAgent && { agentSettingsHref: `${paths.agent}?tab=limits` })}
      ignoredHref={`${paths.runs}?filter=ignored`}
      onContinue={(d) => void onContinue(d)}
      onSkip={() => void onSkip()}
      saving={save.isPending}
      errors={errors.fields}
      formError={errors.form}
    />
  );
}

function ReadyStep({ org, projectId }: { org: string; projectId: string }) {
  const now = useNow();
  const { data: project } = useSuspenseQuery(projectsQueries.detail(org, projectId));
  const { data: agent } = useSuspenseQuery(setupQueries.agent(org, projectId));
  const { data: skills } = useSuspenseQuery(setupQueries.skills(org, projectId));
  const { data: rulesPage } = useSuspenseQuery(setupQueries.rules(org, projectId));
  const rules = rulesPage.items;
  const { data: connection } = useSuspenseQuery(projectsQueries.connection(org, projectId));
  const warning = useSetupWarning(org, projectId, useCan(org, 'setup:read', { projectId }));
  const canAddRule = useCan(org, 'rule:create', { projectId });
  const first = rules[0];
  const label = first?.labelFilter[0];
  const skillList = skills.items.map((s) => s.name).join(', ');
  const sides = readySidesOf(project, connection, now);
  const summary = [
    { term: 'Repository', value: <span className="mono">{project.repoPath}</span> },
    {
      term: connectionCopy.triggerTerm,
      value: connectionCopy.triggerSummary(project.triggerMode, pollIntervalLabel(project.pollIntervalSeconds)),
    },
    { term: 'Agent', value: agentSummary(agent, project.maxConcurrentRuns) },
    { term: 'Skills', value: skillList ? <span className="mono">{skillList}</span> : 'None' },
    {
      term: 'Rules',
      value:
        rules.length === 0
          ? 'None'
          : rules.map((r, i) => (
              <span key={r.id}>
                {i > 0 && '; '}
                <CommandChip>/{r.command}</CommandChip> {ruleWhere(r)}
              </span>
            )),
    },
  ];
  return (
    <SetupReady
      exitHref={`/o/${encodeURIComponent(org)}/projects`}
      projectName={project.name}
      repo={project.repoPath ?? ''}
      label={label ? { name: label } : undefined}
      command={first ? `/${first.command}` : undefined}
      summary={summary}
      lastEvent={sides?.lastEvent ?? lastEvent(connection, now)}
      {...(sides && { triggers: sides.triggers })}
      skills={skillList}
      credentialDetail={credentialDetail(agent)}
      runsHref={`/o/${encodeURIComponent(org)}/p/${encodeURIComponent(projectId)}/runs`}
      rulesHref={projectPaths(org, projectId).rules}
      canAddRule={canAddRule}
      {...(warning && {
        warning: { title: warning.title, detail: warning.detail, href: projectPaths(org, projectId).setup },
      })}
    />
  );
}
