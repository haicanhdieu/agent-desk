import type { AgentPluginDto, CreateRuleRequest, ProjectDto, RunnerSize } from '@agentdesk/contracts';
import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, notFound, redirect, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useNow } from '@/app/useNow';
import { relativeTime } from '@/features/relativeTime';
import { agentStatusText, type ProviderPickerOption, type RuleDraft } from '@/components';
import { toModelList, type ModelList } from '@/components/ModelPicker';
import { CommandChip } from '@/ds';
import { useProjectPlugins } from '@/features/projects/plugins';
import { pollIntervalLabel } from '@/features/projects/map';
import { projectsQueries } from '@/features/projects/queries';
import { REFRESH_ERROR, runnerMessage } from '@/features/desk/agent.form';
import { requirePermission, useCan } from '@/features/access/guards';
import { projectPaths } from '@/features/desk/frame';
import { deskQueries, projectResourcesQuery } from '@/features/desk/queries';
import { usePromptPreview } from '@/features/desk/promptPreview';
import { setupQueries as scriptQueries } from '@/features/setup-script/queries';
import { useSetupWarning } from '@/features/setup-script/useSetupWarning';
import { WorkspaceStep } from '@/features/setup/WorkspaceStep';
import { agentSummary, credentialDetail, lastEvent, readySidesOf, ruleWhere } from '@/features/setup/map';
import {
  CredentialRefreshError,
  RuleSaveError,
  stepErrors,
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
import { agentCapabilitiesOf, agentKindViewsOf } from '@/mocks/agent';
import { connectionCopy } from '@/mocks/connection';
import type { AgentKindView } from '@/mocks/types';
import { Setup1, Setup2, Setup3, Setup4, SetupReady, type Setup2Draft } from '@/screens';

// Setup: one route per step, each saving on Continue. Which step shows comes only from the server's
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
    // The name step reads nothing but the project the URL names, which `beforeLoad` already loaded.
    if (step === 'repo' || !projectId) return;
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

const REPO_POINTERS = { '/name': 'name' } as const;

function RepoStep({ org, projectId }: { org: string; projectId?: string }) {
  const goTo = useGoToStep(org);
  const navigate = useNavigate();
  const { data: project } = useQuery({ ...projectsQueries.detail(org, projectId ?? ''), enabled: !!projectId });
  const save = useSaveRepoStep(org);
  const [errors, setErrors] = useState<StepErrors<'name'>>(noErrors);

  const onCreate = async (d: { name: string }) => {
    setErrors(noErrors);
    const name = d.name.trim();
    if (name === '') {
      setErrors({ fields: { name: 'Enter a project name.' } });
      return;
    }
    try {
      if (project) {
        // Revisited: the name is the only thing this step holds; the project goes on to the next step.
        const saved = await save.mutateAsync({ kind: 'update', project, body: { name } });
        await goTo('agent', saved);
        return;
      }
      // A new project has no repository and no board (BR-22): it opens on Connections, where they are connected.
      const saved = await save.mutateAsync({ kind: 'create', body: { name } });
      await navigate({
        to: '/o/$org/p/$project/desk/connections',
        params: { org, project: saved.id },
      });
    } catch (e) {
      setErrors(stepErrors(e, REPO_POINTERS));
    }
  };

  return (
    <Setup1
      key={project?.id ?? 'new'}
      nameOnly
      exitHref={`/o/${encodeURIComponent(org)}/projects`}
      projectName={project?.name ?? ''}
      errors={errors.fields}
      formError={errors.form}
      onCreate={(d) => void onCreate(d)}
      saving={save.isPending}
    />
  );
}

const NO_PLUGINS: readonly AgentPluginDto[] = [];

const AGENT_POINTERS = {
  '/value': 'credential',
  '/type': 'credential',
  '/model': 'model',
  '/baseUrl': 'baseUrl',
  '/runnerSize/cpuMillicores': 'runnerCpu',
  '/runnerSize/memoryMiB': 'runnerMemory',
} as const;

/**
 * The runnable kinds of the agent plugins that are on (BR-19), plus the saved agent's own kind when its plugin is off, so
 * the picker can still show it.
 */
function kindViewsOf(current: string, plugins: readonly AgentPluginDto[]): AgentKindView[] {
  return agentKindViewsOf(plugins, current);
}

/**
 * The picker's cards: the plugins that are on when the person may change agents, else only the project's own. The own
 * kind stays when its plugin is off only with `keepCurrent`.
 */
function agentProviders(
  current: string,
  anyKind: boolean,
  keepCurrent: boolean,
  plugins: readonly AgentPluginDto[],
): ProviderPickerOption[] {
  const on = new Set(plugins.map((p) => p.id));
  return kindViewsOf(current, plugins)
    .filter((k) => (on.has(k.kind) ? anyKind || k.kind === current : k.kind === current && keepCurrent))
    .map((k) => ({ kind: k.kind, label: k.label, logo: k.logo }));
}

/** The standard names of a kind (BR-19): a kind other than the saved agent's never shows another kind's names. */
function builtinList(kind: string, plugins: readonly AgentPluginDto[]): ModelList {
  return {
    models: agentCapabilitiesOf(kind, plugins)?.builtinModels ?? [],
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
  // The agent plugins that are on for this organization (BR-19); the API stays the authority on the save.
  const listed = useProjectPlugins(projectId).data?.agents;
  const plugins = listed ?? NO_PLUGINS;
  // The web session only shows or hides; the API refuses a person who may not change agents or secrets.
  const mayUpdateAgents = useCan(org, 'agent:update', { projectId });
  const maySetSecrets = useCan(org, 'secret:update', { projectId });
  const mayChangeAgents = mayUpdateAgents && maySetSecrets;
  const [errors, setErrors] = useState<AgentStepErrors>(noErrors);
  const [testFailed, setTestFailed] = useState<AgentTestFailure>();
  // The size one run reserves: prefilled with the default, or what the project has saved when the step is revisited.
  const [runnerSize, setRunnerSize] = useState<RunnerSize>(project.runnerSize ?? project.defaultRunnerSize);
  // Runs at once is measured against the project maximum (the org's, until the project has its own).
  const resources = useQuery(projectResourcesQuery(org, projectId));
  const models = useQuery(deskQueries.agentModels(org, agent.id));
  // BR-65: coming back once setup has moved past this step, the provider is read-only, credential or not. A retry in
  // the same visit keeps the project at `agent` and reuses the created agent.
  const resumed = stepIndex(project.setupStep) > stepIndex('agent');
  const saved = agent.credential.set || resumed;
  // The unsaved placeholder is no choice once the list is in and its plugin is off (BR-20); a person who may not
  // change agents, and a saved agent, still see their own.
  const keepOwnCard = saved || !mayChangeAgents || listed === undefined;

  const onContinue = async (d: Setup2Draft) => {
    const size = d.runnerSize ?? project.defaultRunnerSize;
    const fields: AgentStepErrors['fields'] = {};
    const kind = d.provider;
    // On the saved agent the address changes only together with a token ('' clears it: the kind's default).
    const addressChanged = d.baseUrl !== (agent.baseUrl ?? '');
    if (
      kind === agent.provider &&
      agent.credential.set &&
      d.credential === '' &&
      addressChanged &&
      (agentCapabilitiesOf(kind, plugins)?.baseUrl ?? null) !== null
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
        kind,
        plugins,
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
  const kinds = kindViewsOf(agent.provider, plugins);
  const own: ModelList =
    models.data?.source === 'builtin' ? { ...live, models: builtinList(agent.provider, plugins).models } : live;
  return (
    <Setup2
      exitHref={`/o/${encodeURIComponent(org)}/projects`}
      projectName={project.name}
      repo={project.repoPath ?? ''}
      kinds={kinds}
      providers={agentProviders(agent.provider, mayChangeAgents, keepOwnCard, plugins)}
      savedProvider={saved ? agent.provider : undefined}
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
      modelLists={{
        ...Object.fromEntries(kinds.map((k) => [k.kind, builtinList(k.kind, plugins)])),
        [agent.provider]: own,
      }}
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
  '/trigger/command': 'command',
  '/trigger/labelFilter': 'labels',
  '/trigger/target': 'target',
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
  const promptPreview = usePromptPreview(org, projectId, 'command');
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
        trigger: {
          type: 'command',
          command: d.command.replace(/^\//, ''),
          labelFilter: d.labels,
          target: d.target,
        } as const,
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
      {...(mayReadAgent && { agentSettingsHref: paths.limits })}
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
  const firstCommand = first?.trigger.type === 'command' ? first.trigger : undefined;
  const label = firstCommand?.labelFilter[0];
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
                <CommandChip>/{r.trigger.type === 'command' ? r.trigger.command : r.name}</CommandChip> {ruleWhere(r)}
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
      command={firstCommand ? `/${firstCommand.command}` : undefined}
      summary={summary}
      lastEvent={sides?.lastEvent ?? lastEvent(connection, now)}
      {...(sides && { triggers: sides.triggers })}
      skills={skillList}
      credentialDetail={credentialDetail(agent)}
      runsHref={`/o/${encodeURIComponent(org)}/p/${encodeURIComponent(projectId)}/runs`}
      rulesHref={projectPaths(org, projectId).rules}
      canAddRule={canAddRule}
      {...(warning && { warning })}
    />
  );
}
