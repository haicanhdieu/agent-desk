import { can, type AgentDto, type RuleDto } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { z } from 'zod';
import { toastFromError } from '@/app/boundaries';
import {
  PageSearch,
  loadPage,
  pageOfSearch,
  pageToSearch,
  readPageSize,
  useClampToLastPage,
  usePageSize,
  usePagedQuery,
  usePaginationProps,
} from '@/app/pagination';
import { useNow } from '@/app/useNow';
import { useToast } from '@/ds';
import { requireProjectPermission, useAccess } from '@/features/access/guards';
import { projectPaths, useDeskFrame, useDeskRights } from '@/features/desk/frame';
import { UNAVAILABLE_AGENT, toRule, toRuleAgentOption } from '@/features/desk/map';
import { useDeleteRule, useRunNow, useToggleRule } from '@/features/desk/mutations';
import { deskQueries } from '@/features/desk/queries';
import { skillFoldersOf } from '@/features/desk/skillFolders';
import { usePromptPreview } from '@/features/desk/promptPreview';
import { browserTimeZone, nextRunsOf, supportedTimeZones, useRuleForm } from '@/features/desk/rules.form';
import { toRunnerWhereOptions } from '@/features/runners/map';
import { runnerQueries } from '@/features/runners/queries';
import { useProjectPlugins } from '@/features/projects/plugins';
import { projectsQueries } from '@/features/projects/queries';
import { agentCapabilitiesOf } from '@/mocks/agent';
import { spawnerName, toModelList, type DeleteRuleDialogProps } from '@/components';
import { DeskRules, RulePane, type DeskRulesProps } from '@/screens';

type SpawnerTab = NonNullable<DeskRulesProps['tab']>;

/**
 * `spawner`: `new` opens the create form, a spawner id opens that spawner; anything else opens nothing. `tab`: which
 * kind the list shows; anything but command or schedule is All.
 */
const SpawnersSearch = z.object({
  ...PageSearch.shape,
  spawner: z
    .union([z.literal('new'), z.uuid()])
    .optional()
    .catch(undefined),
  tab: z.enum(['all', 'command', 'schedule']).optional().catch(undefined),
});

/** The list's `triggerType` filter for a tab; All reads every kind. */
const triggerTypeOf = (tab: SpawnerTab) => (tab === 'all' ? {} : { triggerType: tab });

export const Route = createFileRoute('/o/$org/p/$project/desk/spawners')({
  staticData: { chrome: { mode: 'standard', scope: 'project', item: 'rules', crumb: 'Spawners', fill: true } },
  validateSearch: (search) => SpawnersSearch.parse(search),
  loaderDeps: ({ search }) => ({ page: pageOfSearch(search), tab: search.tab ?? 'all' }),
  // Desk config is for roles that hold `rule:read` on this project; the guard runs before any loader.
  beforeLoad: ({ context: { queryClient }, params }) =>
    requireProjectPermission(queryClient, params.org, 'rule:read', params.project),
  loader: async ({ context: { queryClient }, params: { org, project }, deps: { page, tab }, cause }) => {
    await Promise.all([
      loadPage(
        queryClient,
        deskQueries.rules(org, project, { page, pageSize: readPageSize(), ...triggerTypeOf(tab) }),
        cause,
      ),
      queryClient.ensureQueryData(deskQueries.allSkills(org, project)),
    ]);
  },
  component: DeskSpawnersPage,
});

/** The delete the dialog is asking about: the spawner, and the refusal of the last try. */
interface DeleteAsk {
  id: string;
  name: string;
  error?: { title: string; requestId?: string };
}

function DeskSpawnersPage() {
  const { org, project: projectId } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const toast = useToast();
  const now = useNow();
  const frame = useDeskFrame(org, projectId, now);
  const { data: project } = useSuspenseQuery(projectsQueries.detail(org, projectId));
  const current = pageOfSearch(search);
  const tab: SpawnerTab = search.tab ?? 'all';
  const [pageSize] = usePageSize();
  const { data: rulesPage, busy } = usePagedQuery({ page: current, pageSize, ...triggerTypeOf(tab) }, (q) =>
    deskQueries.rules(org, projectId, q),
  );
  const ruleDtos = rulesPage.items;
  const { data: skillsPage } = useSuspenseQuery(deskQueries.allSkills(org, projectId));
  // The agent list needs `agent:read`; without it the rows show no agent name and the form keeps each rule's agent.
  const rights = useDeskRights(org, projectId);
  const access = useAccess(org);
  const canRunNow = access !== undefined && can(access, 'rule:update', { projectId });
  const agentList = useQuery({ ...deskQueries.allAgents(org, projectId), enabled: rights.agent });
  const agents = agentList.data?.items ?? [];
  const plugins = useProjectPlugins(projectId).data?.agents;
  const agentsState = !rights.agent || agentList.isError ? 'locked' : agentList.data ? 'ready' : 'loading';
  const toggle = useToggleRule(org, projectId, {
    onError: (e) => toast.show(toastFromError(e)),
  });
  const remove = useDeleteRule(org, projectId);
  const runNow = useRunNow(org, projectId);
  const [asked, setAsked] = useState<DeleteAsk>();

  const skillNames = skillsPage.items.map((s) => s.name);
  const folders = agentsState === 'ready' ? skillFoldersOf(agents, plugins) : undefined;
  const rules = ruleDtos.map((r) =>
    toRule(r, agentsState === 'loading' ? undefined : agents, now, skillNames, folders),
  );
  const onPage = search.spawner === undefined ? undefined : ruleDtos.find((r) => r.id === search.spawner);
  // A spawner linked from another page opens from the whole-set read (read only when the link needs it).
  const { data: wholeSet } = useQuery({
    ...deskQueries.allRules(org, projectId),
    enabled: search.spawner !== undefined && search.spawner !== 'new' && onPage === undefined,
  });
  const editing =
    onPage ?? (search.spawner === undefined ? undefined : wholeSet?.items.find((r) => r.id === search.spawner));
  const creating = search.spawner === 'new';
  const paths = projectPaths(org, projectId);

  const go = (p: number, replace = false) =>
    void navigate({ search: (prev) => ({ ...prev, page: pageToSearch(p) }), replace });
  useClampToLastPage(current, rulesPage.pageSize, rulesPage.total, (p) => go(p, true));
  const pagination = usePaginationProps({
    page: rulesPage.page,
    pageSize: rulesPage.pageSize,
    total: rulesPage.total,
    busy,
    go,
  });
  const open = (spawner: string) => void navigate({ search: (prev) => ({ ...prev, spawner }) });
  const close = () => void navigate({ search: (prev) => ({ ...prev, spawner: undefined }) });
  const onTab = (next: SpawnerTab) =>
    void navigate({ search: (prev) => ({ ...prev, tab: next === 'all' ? undefined : next, page: undefined }) });

  /** Opens the confirm for a spawner; the delete itself runs from the dialog. */
  const ask = (id: string) => {
    const dto = ruleDtos.find((r) => r.id === id) ?? (editing?.id === id ? editing : undefined);
    if (dto) setAsked({ id, name: spawnerName(toRule(dto, undefined, now)) });
  };
  const confirmDelete = (target: DeleteAsk) =>
    remove.mutate(target.id, {
      // Only the deleted spawner's own pane closes; another open spawner or the new form stays.
      onSuccess: () => {
        setAsked(undefined);
        if (search.spawner === target.id) close();
      },
      onError: (e) => {
        const title = e instanceof ApiError ? e.title : 'Something went wrong';
        setAsked({
          ...target,
          error: { title, ...(e instanceof ApiError && e.requestId !== undefined && { requestId: e.requestId }) },
        });
      },
    });
  const deleteDialog: DeleteRuleDialogProps | undefined = asked && {
    name: asked.name,
    onKeep: () => setAsked(undefined),
    onDelete: () => confirmDelete(asked),
    ...(asked.error
      ? { state: 'error' as const, error: asked.error }
      : { state: remove.isPending ? ('deleting' as const) : ('confirm' as const) }),
  };

  return (
    <DeskRules
      frame={frame}
      rules={rules}
      tab={tab}
      onTab={onTab}
      pagination={pagination}
      skills={skillNames}
      editingId={editing?.id}
      maxRunsPerTicket={project.maxRunsPerTicket}
      guardLinks={{ change: `${paths.agent}?tab=limits`, ignored: `${paths.runs}?filter=ignored` }}
      confirmDelete={deleteDialog}
      {...(canRunNow && { onRunNow: (id: string) => runNow.mutate(id) })}
      {...(runNow.isPending && { runNowPendingId: runNow.variables })}
      onToggle={(id, enabled) => toggle.mutate({ id, enabled })}
      onCreate={() => open('new')}
      onEdit={open}
      onDelete={ask}
      form={
        creating || editing ? (
          <RuleEditor
            // A fresh form per spawner: switching spawners starts from that spawner's saved values.
            key={editing?.id ?? 'new'}
            org={org}
            projectId={projectId}
            rule={editing}
            repository={project.repoPath ?? 'the repository'}
            agents={agents}
            agentsState={agentsState}
            canReadRunners={rights.setup}
            skills={skillNames}
            skillFolders={folders}
            now={now}
            onClose={close}
            onDelete={editing && (() => ask(editing.id))}
          />
        ) : undefined
      }
    />
  );
}

interface RuleEditorProps {
  org: string;
  projectId: string;
  /** The spawner to edit; none creates one. */
  rule?: RuleDto;
  /** `owner/name`, for the scheduled prompt's repository line. */
  repository: string;
  agents: AgentDto[];
  /** `locked`: the reader cannot see the agent list (or it failed): each rule keeps its agent. */
  agentsState: 'ready' | 'loading' | 'locked';
  /** The reader holds `setup:read`: Where lists the runners; without it Where is locked on the spawner's own runner. */
  canReadRunners: boolean;
  skills: string[];
  skillFolders: string[] | undefined;
  /** The clock Next runs counts from. */
  now: Date;
  onClose(): void;
  onDelete?(): void;
}

function RuleEditor({
  org,
  projectId,
  rule,
  repository,
  agents,
  agentsState,
  canReadRunners,
  skills,
  skillFolders,
  now,
  onClose,
  onDelete,
}: RuleEditorProps) {
  const form = useRuleForm(org, projectId, {
    initial: rule,
    defaultSkill: skills[0],
    whereLocked: !canReadRunners,
    onSaved: onClose,
  });
  const { values } = form;
  const promptPreview = usePromptPreview(org, projectId, true, values.trigger === 'schedule' ? repository : undefined);
  // A rule with no agent follows the default one, so its model list and default model are that agent's.
  const defaultAgent = agents.find((a) => a.isDefault);
  const chosen = values.agentId === null ? defaultAgent : agents.find((a) => a.id === values.agentId);
  const models = useQuery({ ...deskQueries.agentModels(org, chosen?.id ?? ''), enabled: chosen !== undefined });
  // Effort levels come from the agent plugins that are on; an agent whose plugin is off keeps the known kind's levels.
  const pluginAgents = useProjectPlugins(projectId).data?.agents;
  const runners = useQuery({ ...runnerQueries.list(org, projectId), enabled: canReadRunners });
  const whereState = !canReadRunners ? 'ready' : runners.isError ? 'error' : runners.data ? 'ready' : 'loading';
  const [timeZones] = useState(supportedTimeZones);
  const [defaultTimeZone] = useState(browserTimeZone);
  return (
    <RulePane
      title={rule ? 'Edit spawner' : 'New spawner'}
      value={{
        name: values.name,
        trigger: values.trigger,
        schedule: values.schedule,
        command: values.command,
        target: values.target,
        labels: values.labelFilter,
        skill: values.skillName,
        agentId: values.agentId,
        agentLabel: chosen?.name ?? (values.agentId === null ? undefined : UNAVAILABLE_AGENT),
        enabled: values.enabled,
        kind: values.kind,
        prompt: values.prompt,
        model: values.model,
        effort: values.effort,
        runnerId: values.runnerId,
        ...(values.runnerName != null && { runnerLabel: values.runnerName }),
      }}
      where={{
        runners: toRunnerWhereOptions(runners.data?.items ?? []).map((r) => ({
          ...r,
          href: projectPaths(org, projectId).runner(r.id),
        })),
        state: whereState,
        locked: !canReadRunners,
      }}
      modelField={
        chosen && {
          list: toModelList(models, chosen.baseUrl),
          defaultModel: chosen.model,
          settingsHref: projectPaths(org, projectId).connections,
        }
      }
      defaultEffortLevels={defaultAgent && agentCapabilitiesOf(defaultAgent.provider, pluginAgents)?.effortLevels}
      agents={agentsState === 'locked' ? undefined : agents.map((a) => toRuleAgentOption(a, pluginAgents))}
      defaultAgentName={defaultAgent?.name}
      agentsState={agentsState === 'loading' ? 'loading' : 'ready'}
      skills={skills}
      skillFolders={skillFolders}
      promptPreview={promptPreview}
      timeZones={timeZones}
      defaultTimeZone={defaultTimeZone}
      nextRuns={values.trigger === 'schedule' ? nextRunsOf(values.schedule, now) : undefined}
      onChange={(d) =>
        form.change({
          name: d.name ?? '',
          trigger: d.trigger ?? 'command',
          schedule: d.schedule ?? values.schedule,
          kind: d.kind ?? 'skill',
          prompt: d.prompt ?? '',
          command: d.command,
          labelFilter: d.labels,
          target: d.target,
          skillName: d.skill,
          enabled: d.enabled,
          agentId: d.agentId,
          model: d.model ?? null,
          effort: d.effort ?? null,
          runnerId: d.runnerId ?? null,
          runnerName: d.runnerLabel ?? null,
        })
      }
      onClose={onClose}
      onSave={form.submit}
      onDelete={onDelete}
      errors={form.errors}
      formError={form.formError}
      saving={form.submitting}
    />
  );
}
