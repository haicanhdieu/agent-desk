import { ApiError } from '@agentdesk/contracts/client';
import { keepPreviousData, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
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
import { capacityOf, DEFAULT_RUNNER, limitsOf, useSaveLimits } from '@/features/desk/agent.form';
import { useAgentPane, useAgentRowActions, useAgentTester } from '@/features/desk/agent.pane';
import { checkNowMessage, failedPollMessage } from '@/features/desk/checkNow';
import { requireProjectPermission, useCan } from '@/features/access/guards';
import { useDeskFrame } from '@/features/desk/frame';
import { forgetProject, useCheckNow, useDeleteProject, useSaveTrigger } from '@/features/desk/mutations';
import { toAgentRowView } from '@/features/desk/agents.map';
import { deskQueries, projectResourcesQuery } from '@/features/desk/queries';
import { providersQuery } from '@/features/connections/queries';
import {
  connectionPanelOf,
  pollIntervalLabel,
  triggerSaveFailureOf,
  type SideUiState,
  type TriggerSide,
} from '@/features/projects/map';
import { projectsQueries } from '@/features/projects/queries';
import { triggerSideCopy } from '@/mocks/connection';
import type { PollInterval, TriggerMode } from '@/mocks/types';
import { DeskAgent, type DeskAgentTab } from '@/screens';

// `tab` is left out of the URL for Agents. `agent` (the add or edit pane) and `page` belong to Agents only; any bad value
// falls back to its default (spec: tab navigation and URL).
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
  const { data: connection } = useSuspenseQuery({
    ...projectsQueries.connection(org, projectId),
    // Override of the global defaults (frontend.md §3): a Webhook side is registering with its provider (`pending`),
    // so the page asks again every 5 s until no side is pending; otherwise it does not poll.
    refetchInterval: (query) => {
      const d = query.state.data;
      // Only a Webhook side can be registering; a Polling side never waits on its provider.
      const registering =
        (d?.mode === 'webhook' && d.registration.status === 'pending') ||
        (d?.code?.mode === 'webhook' && d.code.registration.status === 'pending');
      return registering ? 5000 : false;
    },
  });
  const mayUpdateAgents = useCan(org, 'agent:update', { projectId });

  // Each tab loads its own data: the agent list only while Agents is open, so one tab failing never blanks the page.
  // `?tab=danger` without `project:delete` shows Agents.
  const tab: DeskAgentTab = search.tab === 'danger' && !mayDelete ? 'agents' : (search.tab ?? 'agents');
  const agents = useAgentsTab({ org, projectId, page: pageOfSearch(search), enabled: tab === 'agents' });

  // The add and edit pane (`?agent=`) and the row actions. The pane belongs to the Agents tab only.
  const mayUpdateSecrets = useCan(org, 'secret:update', { projectId });
  const tester = useAgentTester(org, projectId);
  const closePane = () => void navigate({ search: (prev) => ({ ...prev, agent: undefined }) });
  const rowActions = useAgentRowActions(org, projectId, tester, {
    onRemoved: (id) => {
      if (search.agent === id) closePane();
    },
  });
  const { pane, busy: paneBusy } = useAgentPane({
    org,
    projectId,
    param: tab === 'agents' ? search.agent : undefined,
    mayUpdate: mayUpdateAgents,
    maySecret: mayUpdateSecrets,
    tester,
    onClose: closePane,
    onOpenAgent: (id) => void navigate({ search: (prev) => ({ ...prev, agent: id }), replace: true }),
  });
  // Focus: the pane takes it on open (Add agent puts it on the first provider card itself), Escape closes the pane
  // unless a save runs, and focus goes back to the control that opened it.
  const opener = useRef<HTMLElement | null>(null);
  const remember = () => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  };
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
  const runner = project.runnerSize ?? DEFAULT_RUNNER;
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
  // failure the saved mode shows again with the reason or problem title (spec §6). Every save settles through its own
  // promise; only the latest pick's outcome is shown, so an older save failing late never hides a newer pick.
  const providerList = useQuery(providersQuery(org));
  const saveTrigger = useSaveTrigger(org, projectId);
  // Placeholder until Task 18: a project with no code connection has no shared connection.
  const sameConnection = project.codeConnectionId !== null && project.codeConnectionId === project.boardConnectionId;
  const triggerSeq = useRef<Record<TriggerSide, number>>({ board: 0, code: 0 });
  const [sideUi, setSideUi] = useState<Partial<Record<TriggerSide, SideUiState>>>({});
  const focusSide = useRef<TriggerSide | undefined>(undefined);
  const saveSide = (side: TriggerSide, next: Trigger, focusAfter = false) => {
    const n = ++triggerSeq.current[side];
    // Webhook may need a call to the provider: its pick shows "Setting up the webhook…" until the save answers.
    setSideUi((prev) => ({ ...prev, [side]: { pick: next, ...(next.mode === 'webhook' && { saving: true }) } }));
    const settle = (e?: unknown) => {
      if (n !== triggerSeq.current[side]) return;
      if (e === undefined && focusAfter) focusSide.current = side;
      const failure = e === undefined ? undefined : triggerSaveFailureOf(e, side, project, providerList.data ?? []);
      setSideUi((prev) => ({ ...prev, [side]: failure }));
    };
    void saveTrigger
      .mutateAsync({ side, mode: next.mode, interval: next.interval, sameConnection })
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
  // Placeholder until Task 18: the sections show the project's sides as the project row names them; picking, saving and
  // clearing a side, and registering a hook again, are not wired yet.
  const connectionPanel = {
    ...connectionPanelOf(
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
    ),
    connectionsHref: `/o/${encodeURIComponent(org)}/p/${encodeURIComponent(projectId)}/desk/connections`,
    onSave: () => undefined,
    onClear: () => undefined,
    onRegisterAgain: () => undefined,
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
        onAdd: () => {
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

type AgentsTabList = Pick<AgentListProps, 'rows' | 'state' | 'onRetry' | 'pagination' | 'error'>;

/** The Agents tab's list: one page of agents, its paging, and its loading, empty and error states. */
function useAgentsTab({
  org,
  projectId,
  page,
  enabled,
}: {
  org: string;
  projectId: string;
  page: number;
  enabled: boolean;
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
    rows: (query.data?.items ?? []).map(toAgentRowView),
    state,
    onRetry: () => void query.refetch(),
    pagination,
    ...(failed && query.error instanceof ApiError && query.error.requestId !== undefined
      ? { error: { requestId: query.error.requestId } }
      : {}),
  };
}
