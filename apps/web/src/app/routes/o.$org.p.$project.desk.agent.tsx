import type { ProjectConnectionItemDto, ProjectDto, ProviderDto, WebhookReadyDto } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Navigate, redirect, useBlocker } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { toastFromError } from '@/app/boundaries';
import { useNow } from '@/app/useNow';
import type { DisconnectDialogProps } from '@/components/DisconnectDialog';
import type { SideEditPaneProps } from '@/components/SideEditPane';
import type { SidePickerProps } from '@/components/SidePicker';
import { WebhookConfigDialog } from '@/components/WebhookConfigDialog';
import { useToast } from '@/ds';
import { requireProjectPermission, useAccess, useCan } from '@/features/access/guards';
import { useBoardReads } from '@/features/chrome/useShellData';
import {
  createWebhookFailureOf,
  runsInProgressOf,
  useCreateWebhook,
  useRemoveWebhook,
  useSaveWebhookConfiguration,
} from '@/features/connections/mutations';
import {
  connectionBoardsQuery,
  connectionReposQuery,
  projectConnectionsKey,
  providersQuery,
  useWebhookConfiguration,
} from '@/features/connections/queries';
import { checkNowMessage, failedPollMessage } from '@/features/desk/checkNow';
import { projectPaths, useDeskFrame } from '@/features/desk/frame';
import { capacityOf, limitValuesOf, useLimitsPanes } from '@/features/desk/limits.form';
import {
  forgetProject,
  triggerBodyOf,
  useCheckNow,
  useDeleteProject,
  useSaveProjectSide,
} from '@/features/desk/mutations';
import { projectResourcesQuery } from '@/features/desk/queries';
import {
  boardStatusOf,
  oldWebhookNoteOf,
  pollIntervalLabel,
  sharedNoteOf,
  sideBlockOf,
  sideOf,
  sidePatchOf,
  sideStateOf,
  triggerSaveFailureOf,
  webhookLeftBy,
  webhookNoteOf,
  webhookReadyForPick,
  type BoardFacts,
  type SidePick,
  type TriggerSide,
} from '@/features/projects/map';
import { projectsQueries } from '@/features/projects/queries';
import { pollSeconds } from '@/features/setup/map';
import { repositoryBoardCopy } from '@/mocks/connection';
import { DeskAgent, type DeskAgentTab, type DeskLimitsProps } from '@/screens';
import type { RepositoryBoardProps } from '@/screens/RepositoryBoard';

// The Agents destination is gone: an address without a known tab goes to Connections. `agent` is read only to carry an
// old `?agent=<uuid>` link to `?edit=` and `?agent=new` to `?add=new`; any bad value falls back to none.
// `run` (the run's number) and `from` say which run's "Change time limit" led to Limits.
const AgentSearch = z.object({
  tab: z.enum(['github', 'limits', 'danger']).optional().catch(undefined),
  agent: z
    .union([z.literal('new'), z.uuid()])
    .optional()
    .catch(undefined),
  run: z
    .string()
    .regex(/^[1-9]\d*$/)
    .optional()
    .catch(undefined),
  from: z.enum(['paused', 'timed_out']).optional().catch(undefined),
});

export const Route = createFileRoute('/o/$org/p/$project/desk/agent')({
  staticData: { chrome: { mode: 'standard', scope: 'project', item: 'agent', crumb: 'Agents', fill: true } },
  validateSearch: (search) => AgentSearch.parse(search),
  // Desk config, Limits included, is for roles that hold `agent:read` on this project (owner and admin); the guard runs
  // before any loader. The API stays the authority. An address without a tab is the old Agents address: after the same
  // guard it lands on Connections, whose own guard then decides (BR-18).
  beforeLoad: async ({ context: { queryClient }, params, search }) => {
    await requireProjectPermission(queryClient, params.org, 'agent:read', params.project);
    if (search.tab === undefined) {
      throw redirect({
        to: '/o/$org/p/$project/desk/connections',
        params,
        search: {
          ...(search.agent === 'new' && { add: 'new' }),
          ...(search.agent !== undefined && search.agent !== 'new' && { edit: search.agent }),
        },
        replace: true,
      });
    }
  },
  component: DeskAgentPage,
});

/** The pane's picks for one side. */
type Editing = SidePick & { side: TriggerSide; intervalSeconds: PollSeconds };
type PollSeconds = ReturnType<typeof pollSeconds>;

const SIDE_TITLE = { code: repositoryBoardCopy.code.title, board: repositoryBoardCopy.board.title } as const;

/** What the project has saved for one side; a side with nothing chosen starts empty in the pane. */
function savedPick(project: ProjectDto, side: TriggerSide): Editing {
  const own = sideOf(project, side);
  return {
    side,
    connectionId: own.chosen ? own.connectionId : null,
    path: own.chosen ? own.path : null,
    mode: own.mode,
    intervalSeconds: own.intervalSeconds,
  };
}

/** Focus back to the block the pane came from: its Edit button, or its Choose button while nothing is chosen. */
function focusBlock(side: TriggerSide): void {
  document.querySelector<HTMLElement>(`section[aria-label="${SIDE_TITLE[side]} settings"] button`)?.focus();
}

/** Today's "Configure webhook" dialog, opened from the Edit pane or a block; what was picked in the pane is kept. */
function WebhookSetup({
  org,
  projectId,
  connectionId,
  provider,
  onClose,
}: {
  org: string;
  projectId: string;
  connectionId: string;
  provider: ProviderDto | undefined;
  onClose(): void;
}) {
  const toast = useToast();
  const now = useNow();
  const qc = useQueryClient();
  const config = useWebhookConfiguration(org, projectId, connectionId);
  const save = useSaveWebhookConfiguration(org, projectId);
  const create = useCreateWebhook(org, projectId);
  const remove = useRemoveWebhook(org, projectId);
  const [alreadyDeleted, setAlreadyDeleted] = useState(false);
  const writing = save.isPending || create.isPending || remove.isPending;
  const managed = provider?.webhookSetup?.managed;
  const name = provider?.displayName ?? '';
  // What the provider reports now decides whether Webhook is ready: the page must not show an older answer.
  const readAt = config.dataUpdatedAt;
  useEffect(() => {
    if (readAt === 0) return;
    void qc.invalidateQueries({ queryKey: projectsQueries.connection(org, projectId).queryKey });
    void qc.invalidateQueries({ queryKey: projectConnectionsKey(org, projectId) });
  }, [readAt, qc, org, projectId]);
  return (
    <WebhookConfigDialog
      open
      provider={name}
      config={config.data}
      loading={config.isPending}
      loadError={config.isError}
      saving={save.isPending}
      saveError={save.isError}
      onSave={(secret) => {
        if (writing) return;
        save.mutate(
          { connectionId, secret },
          {
            onSuccess: () => {
              toast.show({ tone: 'ok', title: `Webhook configured for ${name}.` });
              onClose();
            },
          },
        );
      }}
      onClose={() => {
        if (!writing) onClose();
      }}
      onRetry={() => void config.refetch()}
      now={now}
      // The provider's own data picks the managed flow, never its id.
      {...(managed !== undefined && {
        onCreate: () => {
          if (writing) return;
          remove.reset();
          setAlreadyDeleted(false);
          create.mutate({ connectionId }, { onSuccess: () => toast.show({ tone: 'ok', title: 'Webhook created.' }) });
        },
        onRemove: (webhookId: string) => {
          if (writing) return;
          const current = config.data?.managed?.webhooks.find((w) => w.id === webhookId)?.current === true;
          create.reset();
          setAlreadyDeleted(false);
          remove.mutate(
            { webhookId },
            {
              onSuccess: () =>
                toast.show({
                  tone: 'ok',
                  title: current ? 'Webhook removed. The board is on Polling.' : 'Webhook removed.',
                }),
              // Gone at the provider already: no error and no success toast; the status is read again on settle.
              onError: (e) => setAlreadyDeleted(e instanceof ApiError && e.status === 404),
            },
          );
        },
        creating: create.isPending,
        removing: remove.isPending,
        alreadyDeleted,
        removeError: remove.isError && !alreadyDeleted,
        ...(create.isError && { createError: createWebhookFailureOf(create.error) }),
        boardHref: projectPaths(org, projectId).repositoryAndBoard,
        ...(managed.messages !== undefined && { messages: managed.messages }),
      })}
    />
  );
}

/**
 * "Check now" of one side: one check of that side at a time (the ref covers a second click before the pending state
 * renders). Each side has its own, so a check of one never holds back the other.
 */
function useSideCheck(org: string, projectId: string, side: TriggerSide) {
  const check = useCheckNow(org, projectId);
  const running = useRef(false);
  const [error, setError] = useState<string>();
  const run = () => {
    if (running.current) return;
    running.current = true;
    setError(undefined);
    check.mutate(side, {
      onSuccess: (after) => setError(failedPollMessage(after)),
      onError: (e) => setError(checkNowMessage(e)),
      onSettled: () => {
        running.current = false;
      },
    });
  };
  return { run, error, checking: check.isPending };
}

/**
 * "Repository and board": the two blocks, the Edit pane of one side with its one Save, the remove confirm and the
 * webhook setup. `active` is false on the other destinations, which send none of these reads.
 */
function useRepositoryBoard(org: string, projectId: string, active: boolean) {
  const toast = useToast();
  const now = useNow();
  const paths = projectPaths(org, projectId);
  const access = useAccess(org);
  const mayUpdateProject = useCan(org, 'project:update', { projectId });
  const mayConnect = useCan(org, 'connection:create', { projectId });
  const mayCheck = useCan(org, 'run:create', { projectId });
  const { data: project } = useSuspenseQuery(projectsQueries.detail(org, projectId));
  // Agent Desk registers nothing at the provider, so no side waits on one: the page never asks again on a timer.
  const { data: connection } = useSuspenseQuery(projectsQueries.connection(org, projectId));
  const providers = useQuery(providersQuery(org));
  const reads = useBoardReads(org, projectId, {
    project: active ? project : undefined,
    access,
    listAlways: true,
  });
  const { connections } = reads;
  const connectionList = connections.data ?? [];
  const providerList = providers.data ?? [];

  const [editing, setEditing] = useState<Editing>();
  // What to do if the person agrees to drop the pane's unsaved picks.
  const [discarding, setDiscarding] = useState<{ go(): void }>();
  const [removing, setRemoving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [refused, setRefused] = useState<number>();
  const [webhookFor, setWebhookFor] = useState<string>();
  // The block whose Edit button takes focus, once its pane or its "Use Polling" button is gone. A new object asks again.
  const [focusRequest, setFocusRequest] = useState<{ side: TriggerSide }>();
  useEffect(() => {
    if (focusRequest) focusBlock(focusRequest.side);
  }, [focusRequest]);

  // A set board's block names the board: its path is an id for some providers, so read the list for the name.
  const boardOwn = sideOf(project, 'board');
  const savedBoardWorks = connectionList.some(
    (c) => c.id === boardOwn.connectionId && c.capabilities.board && c.health === 'working',
  );
  const savedBoards = useQuery(
    connectionBoardsQuery(org, projectId, boardOwn.connectionId ?? '', active && boardOwn.chosen && savedBoardWorks),
  );
  const boardName = savedBoards.data?.find((b) => b.path === project.boardPath)?.name || project.boardName;
  const facts: BoardFacts = {
    project: { ...project, boardName },
    connection,
    providers: providerList,
    connections: connections.data,
    mappingCounts: reads.mappingCounts,
  };

  // The pane lists the picked connection's repositories or boards, once it works.
  const picked = connectionList.find((c) => c.id === editing?.connectionId);
  const listable = active && editing !== undefined && picked?.capabilities[editing.side] === true;
  const works = listable && picked?.health === 'working';
  const repos = useQuery(connectionReposQuery(org, projectId, picked?.id ?? '', works && editing?.side === 'code'));
  const boards = useQuery(connectionBoardsQuery(org, projectId, picked?.id ?? '', works && editing?.side === 'board'));

  const save = useSaveProjectSide(org, projectId);

  const forgetOutcome = () => {
    setSaveError(undefined);
    setRefused(undefined);
  };
  const change = (next: Partial<Editing>) => {
    forgetOutcome();
    setEditing((prev) => prev && { ...prev, ...next });
  };
  const close = () => {
    if (editing) setFocusRequest({ side: editing.side });
    setEditing(undefined);
    setRemoving(false);
    forgetOutcome();
  };
  const open = (side: TriggerSide) => {
    setEditing(savedPick(project, side));
    setRemoving(false);
    forgetOutcome();
  };
  const saved = editing && savedPick(project, editing.side);
  const moved = editing !== undefined && (editing.connectionId !== saved?.connectionId || editing.path !== saved.path);
  const patch = editing && saved ? sidePatchOf(editing.side, saved, editing) : {};
  const dirty = moved || Object.keys(patch).length > 0;
  /** Runs `go` now, or after the person agrees to drop unsaved picks. */
  const unlessDirty = (go: () => void) => (dirty ? setDiscarding({ go }) : go());

  const failed = (e: unknown, side: TriggerSide) => {
    const runs = runsInProgressOf(e);
    if (runs !== undefined) setRefused(runs);
    else setSaveError(triggerSaveFailureOf(e, side).error);
  };
  const submit = () => {
    if (!editing || save.isPending) return;
    forgetOutcome();
    save.mutate(patch, { onSuccess: close, onError: (e) => failed(e, editing.side) });
  };
  const remove = () => {
    if (!editing || save.isPending) return;
    forgetOutcome();
    save.mutate(editing.side === 'code' ? { repository: null } : { board: null }, {
      onSuccess: close,
      onError: (e) => {
        const runs = runsInProgressOf(e);
        if (runs !== undefined) setRefused(runs);
        else toast.show(toastFromError(e));
      },
    });
  };
  const switchToPolling = (side: TriggerSide) => {
    if (save.isPending) return;
    save.mutate(triggerBodyOf({ side, mode: 'polling', interval: pollIntervalLabel(600) }), {
      onSuccess: () => {
        // An open pane of this side follows, or Cancel would ask about a mode nobody picked.
        setEditing((prev) => (prev?.side === side ? { ...prev, mode: 'polling', intervalSeconds: 600 } : prev));
        // The button is gone after the save: focus moves to the block's Edit button.
        setFocusRequest({ side });
      },
      onError: (e) => toast.show(toastFromError(e)),
    });
  };

  const checks = {
    code: useSideCheck(org, projectId, 'code'),
    board: useSideCheck(org, projectId, 'board'),
  };

  const blockOf = (side: TriggerSide) =>
    sideBlockOf(facts, side, {
      now,
      canEdit: mayUpdateProject,
      canConnect: mayConnect,
      canCheck: mayCheck,
      connectionsHref: paths.connections,
      onEdit: () => unlessDirty(() => open(side)),
      onSetUpWebhook: setWebhookFor,
      onUsePolling: () => switchToPolling(side),
      onCheckNow: checks[side].run,
      checking: checks[side].checking,
      checkError: checks[side].error,
    });

  const paneOf = (edit: Editing): SideEditPaneProps => {
    const { side } = edit;
    const provider = providerList.find((p) => p.id === picked?.provider);
    const state = sideStateOf(connection, side);
    const same = edit.connectionId === saved?.connectionId;
    const takesWebhook = provider ? provider.intake.includes('webhook') : state.modes.includes('webhook');
    const readyFor = (c: ProjectConnectionItemDto | undefined, isSaved: boolean): WebhookReadyDto =>
      isSaved && sideOf(project, side).chosen
        ? state.webhookReady
        : c
          ? webhookReadyForPick(c)
          : { ready: true, reason: null };
    const list =
      side === 'code'
        ? (repos.data ?? []).map((r) => ({ path: r.repoPath, label: r.repoPath }))
        : (boards.data ?? []).map((b) => ({ path: b.path, label: b.name || b.path }));
    const query = side === 'code' ? repos : boards;
    const items: SidePickerProps['items'] = !works
      ? { state: 'idle', list: [] }
      : query.isPending
        ? { state: 'loading', list: [] }
        : query.isError
          ? { state: 'error', list: [] }
          : { state: 'ready', list };
    const canSave = dirty && edit.connectionId !== null && edit.path !== null;
    const notes = [sharedNoteOf(facts, side, edit), canSave ? oldWebhookNoteOf(facts, side, edit) : undefined].filter(
      (note): note is string => note !== undefined,
    );
    const webhookNote = webhookNoteOf(project, providerList, side, edit);
    return {
      side,
      connectionsHref: paths.connections,
      picker: {
        side,
        connectionLabel: repositoryBoardCopy.pane.connection,
        connections: connectionList,
        providers: providerList,
        value: { connectionId: edit.connectionId, path: edit.path },
        items,
        // A board the list no longer has is still named, not shown as its id (#495).
        ...(side === 'board' &&
          saved?.path &&
          project.boardName && { savedPick: { path: saved.path, label: project.boardName } }),
        onConnectionChange: (id) => {
          const next = connectionList.find((c) => c.id === id);
          const nextProvider = providerList.find((p) => p.id === next?.provider);
          const back = id === saved?.connectionId;
          const webhook = nextProvider?.intake.includes('webhook') === true && readyFor(next, back).ready;
          change({
            connectionId: id === '' ? null : id,
            path: null,
            // A connection that cannot take Webhook picks Polling; the reason shows next to Webhook (BR-16). Going
            // back to the saved connection brings its saved mode back, so Save moves nothing that was not picked.
            ...(back && saved && { mode: saved.mode, intervalSeconds: saved.intervalSeconds }),
            ...(!back && !webhook && { mode: 'polling' }),
          });
        },
        onPathChange: (path) => change({ path: path === '' ? null : path }),
      },
      trigger: {
        mode: edit.mode,
        interval: pollIntervalLabel(edit.intervalSeconds),
        provider: provider?.displayName ?? '',
        modes: takesWebhook ? ['webhook', 'polling'] : ['polling'],
        webhookReady: takesWebhook ? readyFor(picked, same) : { ready: true, reason: null },
        ...(!takesWebhook && provider && { unavailable: { reason: `${provider.displayName} does not send webhooks` } }),
        ...(provider && {
          guide: {
            ...(provider.webhookTip && { tip: provider.webhookTip }),
            ...(provider.docsUrl && { href: provider.docsUrl }),
          },
        }),
        ...(webhookNote !== undefined && { webhookNote }),
        ...(mayConnect && picked && { onSetUpWebhook: () => setWebhookFor(picked.id) }),
        onChange: (next) => change({ mode: next.mode, intervalSeconds: pollSeconds(next.interval) }),
      },
      notes,
      ...(saveError !== undefined && { error: saveError }),
      ...(refused !== undefined && { refusal: { runsInProgress: refused, runsHref: paths.runs } }),
      saving: save.isPending,
      canSave,
      onSave: submit,
      onClose: () => unlessDirty(close),
      ...(sideOf(project, side).chosen && {
        onRemove: () => {
          forgetOutcome();
          setRemoving(true);
        },
      }),
    };
  };

  const removeOf = (side: TriggerSide): DisconnectDialogProps => {
    const own = sideOf(project, side);
    const provider = providerList.find((p) => p.id === own.provider);
    // Never advise deleting a webhook the other side still uses.
    const left = webhookLeftBy(facts, side);
    return {
      open: true,
      mode: 'remove',
      variant: 'clear',
      side,
      provider: provider?.displayName ?? own.provider ?? '',
      serves: { code: side === 'code', board: side === 'board' },
      webhookNote: left === 'manual',
      ...(left === 'managed' && { managedWebhook: true }),
      busy: save.isPending,
      ...(refused !== undefined && { refusal: { runsInProgress: refused, runsHref: paths.runs } }),
      onConfirm: remove,
      onCancel: () => {
        setRemoving(false);
        setRefused(undefined);
      },
    };
  };

  // Leaving this page (not switching between its destinations, which keeps the picks) asks the same question.
  const leaving = useBlocker({
    shouldBlockFn: ({ current, next }) => current.pathname !== next.pathname,
    disabled: !dirty,
    withResolver: true,
  });
  const discard: RepositoryBoardProps['discard'] =
    leaving.status === 'blocked'
      ? {
          onKeep: leaving.reset,
          onDiscard: () => {
            leaving.proceed();
            close();
          },
        }
      : discarding && {
          onKeep: () => setDiscarding(undefined),
          onDiscard: () => {
            setDiscarding(undefined);
            discarding.go();
          },
        };

  // A refusal (403) or another project's address (404) is the route's no-access or not-found page, not a state here.
  const error = connections.error ?? providers.error;
  if (error instanceof ApiError && (error.status === 403 || error.status === 404)) throw error;

  const status = boardStatusOf(facts);
  const board: RepositoryBoardProps = {
    state:
      connections.isError || providers.isError
        ? 'error'
        : connections.isPending || providers.isPending
          ? 'loading'
          : 'ready',
    ...(error instanceof ApiError && error.requestId !== undefined && { error: { requestId: error.requestId } }),
    onRetry: () => {
      if (connections.isError) void connections.refetch();
      if (providers.isError) void providers.refetch();
    },
    status: { tone: status.tone, text: status.text, ignoredHref: `${paths.runs}?filter=ignored` },
    repository: blockOf('code'),
    board: blockOf('board'),
    ...(editing && { pane: paneOf(editing) }),
    ...(editing && removing && { remove: removeOf(editing.side) }),
    ...(discard && { discard }),
  };
  const webhookProvider = providerList.find((p) => p.id === connectionList.find((c) => c.id === webhookFor)?.provider);
  const dialog = webhookFor !== undefined && (
    <WebhookSetup
      org={org}
      projectId={projectId}
      connectionId={webhookFor}
      provider={webhookProvider}
      onClose={() => setWebhookFor(undefined)}
    />
  );
  return { board, dialog };
}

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

  // `?tab=danger` without `project:delete` and `?tab=github` without `connection:read` (the section reads the project's
  // connections) have no panel to show: they go to Connections like the old Agents address.
  const mayReadConnections = useCan(org, 'connection:read', { projectId });
  const tab: DeskAgentTab | undefined =
    (search.tab === 'danger' && !mayDelete) || (search.tab === 'github' && !mayReadConnections)
      ? undefined
      : search.tab;

  // Limits are saved with the project-level update permission; everyone who reads the project sees the usage.
  const mayUpdateProject = useCan(org, 'project:update', { projectId });
  const limitsPanes = useLimitsPanes(org, project, {
    active: tab === 'limits',
    mayEdit: mayUpdateProject,
    onSaved: () => toast.show({ tone: 'ok', title: 'Limits saved' }),
  });
  // The capacity is the organization's to change: only who may do that there gets the link.
  const mayAllocate = useCan(org, 'resource-allocation:update');
  const resources = useQuery(projectResourcesQuery(org, projectId));
  const capacity = capacityOf({
    resources: { status: resources.status, data: resources.data },
    onRetry: () => void resources.refetch(),
  });
  const limitsPage: DeskLimitsProps = {
    limits: limitValuesOf(project),
    capacity: { ...capacity, ...(mayAllocate && { resourcesHref: `/o/${org}/settings/resources` }) },
    ...limitsPanes,
    ...(search.from !== undefined &&
      search.run !== undefined && {
        arrival: { from: search.from, runHref: `${projectPaths(org, projectId).runs}/${search.run}` },
      }),
  };

  const repositoryBoard = useRepositoryBoard(org, projectId, tab === 'github');

  const remove = useDeleteProject(org);
  const deleting = useRef(false);
  const onDeleteProject = () => {
    if (deleting.current) return;
    deleting.current = true;
    remove.mutate(projectId, {
      onSuccess: async () => {
        // The project is gone: nothing left in the pane is worth asking about.
        await navigate({ to: '/o/$org/projects', params: { org }, ignoreBlocker: true });
        forgetProject(qc, org, projectId);
      },
      onError: (e) => toast.show(toastFromError(e)),
      onSettled: () => {
        deleting.current = false;
      },
    });
  };

  if (tab === undefined) {
    return <Navigate to="/o/$org/p/$project/desk/connections" params={{ org, project: projectId }} replace />;
  }

  return (
    <>
      <DeskAgent
        frame={frame}
        tab={tab}
        limitsPage={limitsPage}
        repositoryBoard={repositoryBoard.board}
        onDeleteProject={mayDelete ? onDeleteProject : undefined}
      />
      {tab === 'github' && repositoryBoard.dialog}
    </>
  );
}
