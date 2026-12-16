import { ApiError } from '@agentdesk/contracts/client';
import type { AgentPluginDto, SideTarget } from '@agentdesk/contracts';
import { keepPreviousData, useQueries, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { toastFromError } from '@/app/boundaries';
import {
  PageSearch,
  pageOfSearch,
  pageToSearch,
  useClampToLastPage,
  usePageSize,
  usePaginationProps,
} from '@/app/pagination';
import { useNow } from '@/app/useNow';
import { useToast } from '@/ds';
import type { AgentListProps } from '@/components';
import { capacityOf, limitsOf, useSaveLimits } from '@/features/desk/agent.form';
import { useAgentPane, useAgentRowActions, useAgentTester } from '@/features/desk/agent.pane';
import { checkNowMessage, failedPollMessage } from '@/features/desk/checkNow';
import { requireProjectPermission, useCan } from '@/features/access/guards';
import { projectPaths, useDeskFrame } from '@/features/desk/frame';
import { forgetProject, useCheckNow, useDeleteProject, useSaveSide, useSaveTrigger } from '@/features/desk/mutations';
import { toAgentRowView } from '@/features/desk/agents.map';
import { deskQueries, projectResourcesQuery } from '@/features/desk/queries';
import { runsInProgressOf } from '@/features/connections/mutations';
import {
  connectionBoardsQuery,
  connectionReposQuery,
  projectConnectionsQuery,
  providersQuery,
} from '@/features/connections/queries';
import { userMappingsQuery } from '@/features/connections/userMappings.queries';
import {
  connectionPanelOf,
  pollIntervalLabel,
  sectionViewOf,
  triggerSaveFailureOf,
  type SideUiState,
  type TriggerSide,
} from '@/features/projects/map';
import { useProjectPlugins } from '@/features/projects/plugins';
import { projectsQueries } from '@/features/projects/queries';
import { triggerSideCopy } from '@/mocks/connection';
import type { PollInterval, TriggerMode } from '@/mocks/types';
import type { SidePickerProps } from '@/components/SidePicker';
import { DeskAgent, type DeskAgentTab } from '@/screens';
import type { SectionView } from '@/screens/DeskAgentPanels';

/** A section's picker choice: the connection and the repository or board path, each null until picked. */
type SideChoice = { connectionId: string | null; path: string | null };

// `tab` is left out of the URL for Agents. `agent` (the add or edit pane) and `page` belong to Agents only; any bad value
// falls back to its default (tab navigation and URL).
const AgentSearch = PageSearch.extend({
  tab: z.enum(['github', 'limits', 'danger']).optional().catch(undefined),
  agent: z
    .union([z.literal('new'), z.uuid()])
    .optional()
    .catch(undefined),
});

export const Route = createFileRoute('/o/$org/p/$project/desk/agent')({
  staticData: { chrome: { mode: 'standard', scope: 'project', item: 'agent', crumb: 'Agents', fill: true } },
  validateSearch: (search) => AgentSearch.parse(search),
  // Desk config, Limits included, is for roles that hold `agent:read` on this project (owner and admin); the guard runs
  // before any loader. The API stays the authority.
  beforeLoad: ({ context: { queryClient }, params }) =>
    requireProjectPermission(queryClient, params.org, 'agent:read', params.project),
  component: DeskAgentPage,
});

type Trigger = { mode: TriggerMode; interval: PollInterval };

function DeskAgentPage() {
  const { org, project: projectId } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const now = useNow();
  const frame = useDeskFrame(org, projectId, now);
  // Delete project is an org-level permission: a project admin never sees it (the API refuses it anyway).
  const mayDelete = useCan(org, 'project:delete');
  const { data: project } = useSuspenseQuery(projectsQueries.detail(org, projectId));
  // Agent Desk registers nothing at the provider, so no side waits on one: the page never asks again on a timer.
  const { data: connection } = useSuspenseQuery(projectsQueries.connection(org, projectId));
  const mayUpdateAgents = useCan(org, 'agent:update', { projectId });

  // Each tab loads its own data: the agent list only while Agents is open, so one tab failing never blanks the page.
  // `?tab=danger` without `project:delete` shows Agents.
  // `?tab=github` without `connection:read` shows Agents too: the section reads the project's connections.
  const mayReadConnections = useCan(org, 'connection:read', { projectId });
  const tab: DeskAgentTab =
    (search.tab === 'danger' && !mayDelete) || (search.tab === 'github' && !mayReadConnections)
      ? 'agents'
      : (search.tab ?? 'agents');
  // The agent plugins the project can pick from (on at the platform and in the organization, BR-19). Agents saved on
  // another plugin stay readable and read Unavailable (BR-18). The API stays the authority on every write.
  const plugins = useProjectPlugins(projectId);
  const enabledAgents = plugins.data?.agents;
  const pluginsFailed = plugins.data === undefined && plugins.isError;
  const enabledIds = enabledAgents && new Set(enabledAgents.map((p) => p.id));
  const agents = useAgentsTab({
    org,
    projectId,
    page: pageOfSearch(search),
    enabled: tab === 'agents',
    enabledIds,
    plugins: enabledAgents,
  });

  // The add and edit pane (`?agent=`) and the row actions. The pane belongs to the Agents tab only.
  const mayUpdateSecrets = useCan(org, 'secret:update', { projectId });
  const tester = useAgentTester(org, projectId);
  const closePane = () => void navigate({ search: (prev) => ({ ...prev, agent: undefined }) });
  const rowActions = useAgentRowActions(org, projectId, tester, {
    onRemoved: (id) => {
      if (search.agent === id) closePane();
    },
  });
  // An agent whose plugin is off opens read-only: it cannot be edited into a choice that is turned off.
  const editedId = tab === 'agents' && search.agent !== 'new' ? search.agent : undefined;
  const savedAgents = useQuery({ ...deskQueries.allAgents(org, projectId), enabled: editedId !== undefined });
  const editedProvider = savedAgents.data?.items.find((a) => a.id === editedId)?.provider;
  const editedIsOff = enabledIds !== undefined && editedProvider !== undefined && !enabledIds.has(editedProvider);
  const { pane, busy: paneBusy } = useAgentPane({
    org,
    projectId,
    param: tab === 'agents' ? search.agent : undefined,
    mayUpdate: mayUpdateAgents && !editedIsOff,
    maySecret: mayUpdateSecrets,
    tester,
    plugins: enabledAgents,
    onClose: closePane,
    onOpenAgent: (id) => void navigate({ search: (prev) => ({ ...prev, agent: id }), replace: true }),
  });
  // Focus: the pane takes it on open (Add agent puts it on the first provider card itself), Escape closes the pane
  // unless a save runs, and focus goes back to the control that opened it.
  const opener = useRef<HTMLElement | null>(null);
  const remember = () => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  };
  // A reload or link on ?agent=new after a failed read has no pane to show, so say why once.
  const newPaneBlocked = tab === 'agents' && search.agent === 'new' && pluginsFailed;
  const toldBlocked = useRef(false);
  useEffect(() => {
    if (!newPaneBlocked) {
      toldBlocked.current = false;
      return;
    }
    if (toldBlocked.current) return;
    toldBlocked.current = true;
    toast.show({ tone: 'err', title: 'Could not read the available agents. Try again.' });
  }, [newPaneBlocked, toast]);
  const paneOpen = pane !== undefined;
  const wasOpen = useRef(false);
  useEffect(() => {
    if (paneOpen && !wasOpen.current && pane.mode !== 'add') {
      document.querySelector<HTMLElement>('aside[aria-labelledby] input:not([disabled])')?.focus();
    }
    if (!paneOpen && wasOpen.current && opener.current?.isConnected) opener.current.focus();
    wasOpen.current = paneOpen;
  }, [paneOpen, pane?.mode]);
  useEffect(() => {
    if (!paneOpen || paneBusy || rowActions.deleteDialog) return;
    const onKey = (e: KeyboardEvent) => {
      // A modal on top (the menu drawer below 1024px) takes the key: Escape closes it and the pane keeps what was typed.
      if (e.key === 'Escape' && !document.querySelector('[role="dialog"][aria-modal="true"]')) closePane();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  // The runner size is saved with the project-level update permission; everyone who reads the project sees the usage.
  const mayUpdateProject = useCan(org, 'project:update', { projectId });
  const runner = project.runnerSize ?? project.defaultRunnerSize;
  const limits = useSaveLimits(org, projectId, limitsOf(project), {
    onSaved: () => toast.show({ tone: 'ok', title: 'Limits saved' }),
    runner,
  });
  const resources = useQuery(projectResourcesQuery(org, projectId));
  const capacity = capacityOf({
    runner,
    resources: { status: resources.status, data: resources.data },
    runnerErrors: limits.runnerErrors,
    onRetry: () => void resources.refetch(),
  });

  // Trigger mode per side: the pick shows at once and is saved; while saves are in flight the latest pick shows, after a
  // failure the saved mode shows again with the problem title, or what to do when Webhook is not configured (BR-12). Every save settles through its own
  // promise; only the latest pick's outcome is shown, so an older save failing late never hides a newer pick.
  const providerList = useQuery(providersQuery(org));
  const saveTrigger = useSaveTrigger(org, projectId);
  // Repository and board share one connection only when both sides are set on it.
  const sameConnection = project.codeConnectionId !== null && project.codeConnectionId === project.boardConnectionId;
  const triggerSeq = useRef<Record<TriggerSide, number>>({ board: 0, code: 0 });
  const [sideUi, setSideUi] = useState<Partial<Record<TriggerSide, SideUiState>>>({});
  const focusSide = useRef<TriggerSide | undefined>(undefined);
  const saveSide = (side: TriggerSide, next: Trigger, focusAfter = false) => {
    // A shared setting is tracked and saved as the board's, whichever switch was used, so both switches follow it.
    const target: TriggerSide = sameConnection ? 'board' : side;
    const n = ++triggerSeq.current[target];
    // Webhook is checked against the connection on the server: its pick shows "Setting up the webhook…" until the save answers.
    setSideUi((prev) => ({ ...prev, [target]: { pick: next, ...(next.mode === 'webhook' && { saving: true }) } }));
    const settle = (e?: unknown) => {
      if (n !== triggerSeq.current[target]) return;
      if (e === undefined && focusAfter) focusSide.current = side;
      const failure = e === undefined ? undefined : triggerSaveFailureOf(e, target);
      setSideUi((prev) => ({ ...prev, [target]: failure }));
    };
    void saveTrigger
      .mutateAsync({ side: target, mode: next.mode, interval: next.interval, sameConnection })
      .then(() => settle(), settle);
  };
  // "Switch to polling" saves Polling at once; its button is gone after the save, so focus moves to the side's mode control.
  const onSwitchToPolling = (side: TriggerSide) =>
    saveSide(side, { mode: 'polling', interval: pollIntervalLabel(600) }, true);
  useEffect(() => {
    const side = focusSide.current;
    if (side === undefined) return;
    // The side's own mode control, by its accessible name ("Board trigger mode"), never by its place on the page.
    const name = side === 'code' ? triggerSideCopy.repositoryLabel : triggerSideCopy.boardLabel;
    const group = Array.from(document.querySelectorAll<HTMLElement>('[role="radiogroup"]')).find(
      (g) => g.getAttribute('aria-label') === name,
    );
    const radio =
      group?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ??
      group?.querySelector<HTMLElement>('[role="radio"]');
    radio?.focus();
    focusSide.current = undefined;
  });

  // Check now: one check at a time (the ref covers a second click before the pending state renders).
  const check = useCheckNow(org, projectId);
  const checking = useRef(false);
  const [checkNowError, setCheckNowError] = useState<string>();
  const onCheckNow = () => {
    if (checking.current) return;
    checking.current = true;
    setCheckNowError(undefined);
    check.mutate(undefined, {
      onSuccess: (after) => setCheckNowError(failedPollMessage(after)),
      onError: (e) => setCheckNowError(checkNowMessage(e)),
      onSettled: () => {
        checking.current = false;
      },
    });
  };

  const remove = useDeleteProject(org);
  const deleting = useRef(false);
  const onDeleteProject = () => {
    if (deleting.current) return;
    deleting.current = true;
    remove.mutate(projectId, {
      onSuccess: async () => {
        await navigate({ to: '/o/$org/projects', params: { org } });
        forgetProject(qc, org, projectId);
      },
      onError: (e) => toast.show(toastFromError(e)),
      onSettled: () => {
        deleting.current = false;
      },
    });
  };

  // The Repository and board panel names each side's provider from the catalog; its own state is the catalog's.
  const providers = providerList;
  const paths = projectPaths(org, projectId);
  const mayMapUsers = useCan(org, 'connection-user-mapping:read', { projectId });
  const onPanel = tab === 'github';
  const connections = useQuery({ ...projectConnectionsQuery(org, projectId), enabled: onPanel });
  const connectionList = connections.data ?? [];

  // Each section's choice: until a person picks, it is what the project saved. Picking a plugin empties the path.
  const saveSideTarget = useSaveSide(org, projectId);
  const [picks, setPicks] = useState<Partial<Record<TriggerSide, SideChoice>>>({});
  const [changing, setChanging] = useState<readonly TriggerSide[]>([]);
  const savedChoice = (side: TriggerSide): SideChoice =>
    side === 'code'
      ? { connectionId: project.codeConnectionId, path: project.repoPath }
      : { connectionId: project.boardConnectionId, path: project.boardPath };
  const choiceOf = (side: TriggerSide): SideChoice => picks[side] ?? savedChoice(side);
  const forgetPick = (side: TriggerSide) =>
    setPicks((prev) => {
      const next = { ...prev };
      delete next[side];
      return next;
    });

  // How many people each set side's connection maps: one small read each, only for a viewer who may open the mappings.
  const setConnectionIds = [project.codeConnectionId, project.boardConnectionId].filter(
    (id, i, all): id is string => id !== null && all.indexOf(id) === i,
  );
  const countable =
    onPanel && mayMapUsers
      ? setConnectionIds.filter((id) => connectionList.some((c) => c.id === id && c.health === 'working'))
      : [];
  const mappingReads = useQueries({
    queries: countable.map((id) => ({
      ...userMappingsQuery(org, projectId, id, { page: 1, pageSize: 1 }),
      retry: false,
    })),
  });
  const mappingCounts: Record<string, number> = {};
  countable.forEach((id, i) => {
    const total = mappingReads[i]?.data?.total;
    if (total !== undefined) mappingCounts[id] = total;
  });
  const baseSectionOf = (side: TriggerSide) =>
    sectionViewOf(project, connectionList, side, providers.data ?? [], mappingCounts, connection);

  // The picker lists the chosen connection's repositories or boards, once it is open and the connection works.
  const listable = (side: TriggerSide) => {
    const connectionId = choiceOf(side).connectionId;
    const offered = connectionList.find((c) => c.id === connectionId && c.capabilities[side]);
    const open = baseSectionOf(side).state === 'not_set' || changing.includes(side);
    return onPanel && open && offered?.health === 'working';
  };
  // A set board's summary names the board: its path is an id for some providers (Trello), so read the list for the name.
  const savedBoardConnection = project.boardConnectionId ?? '';
  const boardSaved = savedBoardConnection !== '' && baseSectionOf('board').state === 'set';
  const boardSavedWorks = connectionList.some(
    (c) => c.id === savedBoardConnection && c.capabilities.board && c.health === 'working',
  );
  const pickerBoardConnection = choiceOf('board').connectionId ?? '';
  const readsPicker = listable('board');
  const repos = useQuery(connectionReposQuery(org, projectId, choiceOf('code').connectionId ?? '', listable('code')));
  // The saved connection's list names the summary even while the picker reads another connection (same key: one request).
  const savedBoards = useQuery(
    connectionBoardsQuery(org, projectId, savedBoardConnection, onPanel && boardSaved && boardSavedWorks),
  );
  const boards = useQuery(connectionBoardsQuery(org, projectId, pickerBoardConnection, readsPicker));
  const savedBoardName = savedBoards.data?.find((b) => b.path === project.boardPath)?.name;
  const sectionOf = (side: TriggerSide) => {
    const view = baseSectionOf(side);
    if (side !== 'board' || view.summary === undefined || !savedBoardName) return view;
    return { ...view, summary: { ...view.summary, name: savedBoardName } };
  };
  const itemsOf = (
    side: TriggerSide,
    query: { isPending: boolean; isError: boolean },
    list: { path: string; label: string }[],
  ): SidePickerProps['items'] => {
    if (!listable(side)) return { state: 'idle', list: [] };
    if (query.isPending) return { state: 'loading', list: [] };
    return query.isError ? { state: 'error', list: [] } : { state: 'ready', list };
  };
  const itemsOfSide = {
    code: itemsOf(
      'code',
      repos,
      (repos.data ?? []).map((r) => ({ path: r.repoPath, label: r.repoPath })),
    ),
    board: itemsOf(
      'board',
      boards,
      (boards.data ?? []).map((b) => ({ path: b.path, label: b.name || b.path })),
    ),
  };
  const pickerOf = (side: TriggerSide): SidePickerProps => ({
    side,
    connections: connectionList,
    providers: providers.data ?? [],
    value: choiceOf(side),
    items: itemsOfSide[side],
    onConnectionChange: (id) =>
      setPicks((prev) => ({ ...prev, [side]: { connectionId: id === '' ? null : id, path: null } })),
    onPathChange: (path) =>
      setPicks((prev) => ({
        ...prev,
        [side]: { connectionId: (prev[side] ?? savedChoice(side)).connectionId, path: path === '' ? null : path },
      })),
  });

  // Save and Clear: no optimistic update. A 409 for runs in progress shows in the section; any other failure is a Toast.
  // After a save that worked, focus goes to the section heading.
  const focusSection = useRef<TriggerSide | undefined>(undefined);
  const saveSideOf = (side: TriggerSide, target: SideTarget | null) =>
    saveSideTarget.mutation.mutate(
      { side, target },
      {
        onSuccess: () => {
          forgetPick(side);
          setChanging((prev) => prev.filter((s) => s !== side));
          focusSection.current = side;
        },
        onError: (e) => {
          if (runsInProgressOf(e) === undefined) toast.show(toastFromError(e));
        },
      },
    );
  useEffect(() => {
    const side = focusSection.current;
    if (side === undefined) return;
    const title = side === 'code' ? 'Repository' : 'Board';
    const heading = Array.from(document.querySelectorAll<HTMLElement>('h2, h3, h4')).find(
      (h) => h.textContent === title,
    );
    if (heading === undefined) return;
    heading.tabIndex = -1;
    heading.focus();
    focusSection.current = undefined;
  });
  const inFlight = saveSideTarget.mutation.isPending ? saveSideTarget.mutation.variables : undefined;
  const forgetChange = (side: TriggerSide) => {
    forgetPick(side);
    saveSideTarget.forgetRefusal(side);
  };

  // A refusal (403) or another project's address (404) is the route's no-access or not-found page, not a state here.
  if (connections.error instanceof ApiError && (connections.error.status === 403 || connections.error.status === 404)) {
    throw connections.error;
  }

  const sectionPanel = (side: TriggerSide, base: SectionView): SectionView => {
    const refused = saveSideTarget.refusals[side];
    const mine = inFlight?.side === side ? inFlight : undefined;
    return {
      ...base,
      ...sectionOf(side),
      picker: pickerOf(side),
      saving: mine !== undefined && mine.target !== null,
      ...(mine?.target === null && { clearing: true }),
      ...(refused !== undefined && { refusal: { runsInProgress: refused, runsHref: paths.runs } }),
    };
  };
  const panelBase = connectionPanelOf(
    project,
    providers.data ?? [],
    undefined,
    {
      project,
      connection,
      canEdit: mayUpdateProject,
      now,
      sides: sideUi,
    },
    project,
  );
  const connectionsFailed = connections.isError;
  const connectionPanel = {
    ...panelBase,
    repository: sectionPanel('code', panelBase.repository),
    board: sectionPanel('board', panelBase.board),
    state: connectionsFailed
      ? ('error' as const)
      : connections.isPending && onPanel
        ? ('loading' as const)
        : ('ready' as const),
    ...(connections.error instanceof ApiError &&
      connections.error.requestId !== undefined && { error: { requestId: connections.error.requestId } }),
    onRetry: () => void connections.refetch(),
    connectionsHref: paths.connections,
    onSave: saveSideOf,
    onClear: (side: TriggerSide) => saveSideOf(side, null),
    onChangeStart: (side: TriggerSide) => {
      forgetChange(side);
      setChanging((prev) => (prev.includes(side) ? prev : [...prev, side]));
    },
    onChangeCancel: (side: TriggerSide) => {
      forgetChange(side);
      setChanging((prev) => prev.filter((s) => s !== side));
    },
    onTriggerSave: (side: TriggerSide, next: Trigger) => saveSide(side, next),
    onSwitchToPolling,
  };
  const githubState = providers.isPending ? 'loading' : providers.isError ? 'error' : 'ready';

  return (
    <DeskAgent
      frame={frame}
      tab={tab}
      pane={pane}
      deleteDialog={rowActions.deleteDialog}
      agents={{
        ...agents,
        ...rowActions.actions,
        // Add waits for the effective plugin list: off while it loads; after a failed read it says so and retries.
        addDisabled: plugins.isPending,
        onAdd: () => {
          // A failed background refetch keeps the list it had: Add still opens then.
          if (pluginsFailed) {
            toast.show({ tone: 'err', title: 'Could not read the available agents. Try again.' });
            void plugins.refetch();
            return;
          }
          remember();
          void navigate({ search: (prev) => ({ ...prev, agent: 'new' }) });
        },
        onEdit: (row) => {
          remember();
          void navigate({ search: (prev) => ({ ...prev, agent: row.id }) });
        },
        readOnly: !mayUpdateAgents,
      }}
      limits={limitsOf(project)}
      capacity={capacity}
      limitsReadOnly={!mayUpdateProject}
      connectionPanel={connectionPanel}
      githubState={githubState}
      githubError={
        providers.error instanceof ApiError && providers.error.requestId !== undefined
          ? { requestId: providers.error.requestId }
          : undefined
      }
      onRetryGithub={() => void providers.refetch()}
      onCheckNow={onCheckNow}
      checkingNow={check.isPending}
      checkNowError={checkNowError}
      onSaveLimits={(next, size) => void limits.save(next, size)}
      limitsErrors={limits.errors}
      limitsError={limits.formError}
      savingLimits={limits.saving}
      onDeleteProject={mayDelete ? onDeleteProject : undefined}
    />
  );
}

type AgentsTabList = Pick<AgentListProps, 'rows' | 'state' | 'onRetry' | 'pagination' | 'error' | 'unavailableIds'>;

/** The Agents tab's list: one page of agents, its paging, and its loading, empty and error states. */
function useAgentsTab({
  org,
  projectId,
  page,
  enabled,
  enabledIds,
  plugins,
}: {
  org: string;
  projectId: string;
  page: number;
  enabled: boolean;
  /** The ids of the agent plugins that are on; undefined until they are read. */
  enabledIds: ReadonlySet<string> | undefined;
  /** The effective agent plugins, for each row's label and logo; undefined until they are read. */
  plugins: readonly AgentPluginDto[] | undefined;
}): AgentsTabList {
  const navigate = Route.useNavigate();
  const [pageSize] = usePageSize();
  const query = useQuery({
    ...deskQueries.agents(org, projectId, { page, pageSize }),
    placeholderData: keepPreviousData,
    enabled,
  });
  const go = (p: number, replace = false) =>
    void navigate({ search: (prev) => ({ ...prev, page: pageToSearch(p) }), replace });
  const total = query.data?.total ?? 0;
  useClampToLastPage(page, pageSize, total, (p) => go(p, true));
  const pagination = usePaginationProps({
    page: query.data?.page ?? page,
    pageSize: query.data?.pageSize,
    total,
    busy: query.isPlaceholderData,
    go,
  });
  const failed = query.isError && query.data === undefined;
  const state: AgentListProps['state'] = failed
    ? 'error'
    : query.data === undefined
      ? 'loading'
      : total === 0
        ? 'empty'
        : 'ready';
  return {
    rows: (query.data?.items ?? []).map((a) => toAgentRowView(a, plugins)),
    unavailableIds: new Set(
      enabledIds === undefined
        ? []
        : (query.data?.items ?? []).filter((a) => !enabledIds.has(a.provider)).map((a) => a.id),
    ),
    state,
    onRetry: () => void query.refetch(),
    pagination,
    ...(failed && query.error instanceof ApiError && query.error.requestId !== undefined
      ? { error: { requestId: query.error.requestId } }
      : {}),
  };
}
