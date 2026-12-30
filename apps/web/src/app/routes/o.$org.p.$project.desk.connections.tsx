import type { ProjectConnectionItemDto, ProviderDto } from '@agentdesk/contracts';
import { ProviderId } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Outlet, useChildMatches, useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { toastFromError } from '@/app/boundaries';
import { useNow } from '@/app/useNow';
import { type ConnectPaneProps, type ConnectStart } from '@/components/ConnectPane';
import { AgentPane, DeleteAgentDialog } from '@/components';
import { DisconnectDialog } from '@/components/DisconnectDialog';
import { WebhookConfigDialog } from '@/components/WebhookConfigDialog';
import { Banner, Button, Icon, useToast } from '@/ds';
import { requireProjectPermission, useCan } from '@/features/access/guards';
import { connectFailureOf, connectFieldErrors, fieldErrorsFromProblem } from '@/features/connections/connect.form';
import {
  createWebhookFailureOf,
  runsInProgressOf,
  useConnectForm,
  useCreateWebhook,
  useDisconnect,
  useRemoveWebhook,
  useSaveWebhookConfiguration,
  useStartConnect,
  useUpdateCredential,
} from '@/features/connections/mutations';
import { projectConnectionsQuery, providersQuery, useWebhookConfiguration } from '@/features/connections/queries';
import {
  kindSearchSchema,
  readableKinds,
  resolveKinds,
  toggleKind,
  type ProjectPluginKind,
} from '@/features/connections/pluginRows';
import { useWaitingConnect } from '@/features/connections/waitingConnect';
import { userMappingsQuery } from '@/features/connections/userMappings.queries';
import { useAgentPane, useAgentRowActions, useAgentTester } from '@/features/desk/agent.pane';
import { toAgentRowView } from '@/features/desk/agents.map';
import { projectPaths, useDeskWarning } from '@/features/desk/frame';
import { SetupWarningBanner } from '@/screens/DeskFrame';
import { deskQueries } from '@/features/desk/queries';
import { useProjectPlugins } from '@/features/projects/plugins';
import { projectsQueries } from '@/features/projects/queries';
import type { AgentRowView } from '@/mocks/types';
import { ProjectConnections, type ConnectorsPane, type ProjectConnectionsProps } from '@/screens/ProjectConnections';

/**
 * What the provider's redirect leaves in the address: `connected`, `connectPending` (somebody has to approve it at the
 * provider first) or `connectError`, each a provider id, and the support reference of a refused one. The filter and the open pane live here too, so a reload or a shared address
 * shows the same page: `kind` is the kinds shown, `add` is `new` (the plugin choices) or a plugin's id, `edit` is an
 * agent's id, `reconnect` is a connection's id.
 */
const ConnectionsSearch = z.object({
  connected: ProviderId.optional().catch(undefined),
  connectPending: ProviderId.optional().catch(undefined),
  connectError: ProviderId.optional().catch(undefined),
  requestId: z.string().max(200).optional().catch(undefined),
  // The kinds shown (`agent`, `repo`, `board`, comma-separated); missing or invalid means every kind the viewer may read.
  kind: z.string().max(100).optional().catch(undefined),
  add: z.string().max(200).optional().catch(undefined),
  // An agent's id; anything else is no pane.
  edit: z.uuid().optional().catch(undefined),
  reconnect: z.string().max(200).optional().catch(undefined),
});

export const Route = createFileRoute('/o/$org/p/$project/desk/connections')({
  staticData: { chrome: { mode: 'standard', scope: 'project', item: 'connections', crumb: 'Connections', fill: true } },
  // Read rights are checked on this project before the page loads; a refusal from the API is the second line.
  beforeLoad: ({ context: { queryClient }, params }) =>
    requireProjectPermission(queryClient, params.org, 'connection:read', params.project),
  validateSearch: ConnectionsSearch,
  component: ConnectionsLayout,
});

const requestIdOf = (e: unknown) => (e instanceof ApiError ? (e.requestId ?? null) : null);

interface PaneTarget {
  mode: 'add' | 'reconnect';
  /** The chosen plugin; null is the plugin choices (Add only). */
  provider: ProviderDto | null;
  /** Set when the pane reconnects this connection instead of making a new one. */
  connection?: ProjectConnectionItemDto;
}

function ConnectionsLayout() {
  const nested = useChildMatches({ select: (matches) => matches.length > 0 });
  return nested ? <Outlet /> : <ConnectionsRoute />;
}

function ConnectionsRoute() {
  const { org, project: projectId } = Route.useParams();
  const search = Route.useSearch();
  const toast = useToast();
  const now = useNow();
  // Not `useDeskFrame`: its connection read suspends, and one failing read must not blank this page.
  const warning = useDeskWarning(org, projectId);
  const router = useRouter();
  const target = { projectId };
  const canManage = useCan(org, 'connection:create', target);
  const canMapUsers = useCan(org, 'connection-user-mapping:read', target);
  // Agents are read with `agent:read` only: a viewer without it has no agent rows, no Agent chip and no agent request.
  const canReadAgents = useCan(org, 'agent:read', target);
  const mayUpdateAgents = useCan(org, 'agent:update', target);
  const mayUpdateSecrets = useCan(org, 'secret:update', target);
  const canReadConnections = useCan(org, 'connection:read', target);
  const readable = readableKinds({ agentRead: canReadAgents, connectionRead: canReadConnections });
  // The address holds plain text (see `searchParams.ts`): `?kind=repo,board`. `parseSearch` joins a repeated `kind`
  // into one list, so `?kind=repo&kind=board` reads as `repo,board`; invalid values are dropped.
  const on = resolveKinds(kindSearchSchema.parse((search.kind ?? '').split(',')), readable);
  // A hidden kind's read is off: agents only while Agent is on, connections only while Repository or Board is.
  const wantAgents = on.includes('agent');
  const wantConnections = on.includes('repo') || on.includes('board') || search.reconnect !== undefined;
  const providers = useQuery(providersQuery(org));
  const connections = useQuery({ ...projectConnectionsQuery(org, projectId), enabled: wantConnections });
  const agents = useQuery({ ...deskQueries.allAgents(org, projectId), enabled: wantAgents });
  // The plugins that are on (BR-19): Add offers them only. A connection or agent on another plugin stays listed and
  // reads Unavailable (BR-18). The API stays the authority on every write.
  const plugins = useProjectPlugins(projectId);
  const enabledConnectors = plugins.data && new Set(plugins.data.connectors.map((p) => p.id));
  const agentPlugins = plugins.data?.agents;
  const enabledAgentIds = agentPlugins && new Set(agentPlugins.map((p) => p.id));
  const canAddAgent = canReadAgents && mayUpdateAgents;
  const canAdd = canAddAgent || canManage;
  // The rows of the agent source; none without `agent:read` (the list then has no Agent chip either).
  const agentRows: AgentRowView[] | undefined = canReadAgents
    ? (agents.data?.items ?? []).map((a) => toAgentRowView(a, agentPlugins))
    : undefined;
  const unavailableAgentIds =
    enabledAgentIds === undefined
      ? undefined
      : new Set((agents.data?.items ?? []).filter((a) => !enabledAgentIds.has(a.provider)).map((a) => a.id));
  const connectForm = useConnectForm(org, projectId);
  const startConnect = useStartConnect(org, projectId);
  const updateCredential = useUpdateCredential(org, projectId);
  const disconnect = useDisconnect(org, projectId);
  const navigate = Route.useNavigate();
  // Where focus goes back to when the pane closes: the Add button or the row's Reconnect button.
  const opener = useRef<HTMLElement | null>(null);
  const [leaving, setLeaving] = useState<ProjectConnectionItemDto | null>(null);
  // Configure webhook: the connection whose dialog is open. Its values are read only while it is.
  const [configuring, setConfiguring] = useState<ProjectConnectionItemDto | null>(null);
  const webhookConfig = useWebhookConfiguration(org, projectId, configuring?.id ?? null);
  const queryClient = useQueryClient();
  // What the provider reports now decides whether Webhook is ready: Sources must not show an older answer.
  const readAt = webhookConfig.dataUpdatedAt;
  useEffect(() => {
    if (readAt > 0)
      void queryClient.invalidateQueries({ queryKey: projectsQueries.connection(org, projectId).queryKey });
  }, [readAt, queryClient, org, projectId]);
  const saveWebhook = useSaveWebhookConfiguration(org, projectId);
  const createWebhook = useCreateWebhook(org, projectId);
  const removeWebhook = useRemoveWebhook(org, projectId);
  // The webhook was already gone at the provider when it was removed: a notice, not an error.
  const [alreadyDeleted, setAlreadyDeleted] = useState(false);
  const [refusal, setRefusal] = useState<{ runsInProgress: number } | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<{
    requestId: string | null;
    kind: 'refused' | 'unavailable' | 'other';
  } | null>(null);

  // Two sources of rows. One failing keeps the other's rows and shows Retry in the list; both failing is the page error.
  const agentsFailed = wantAgents && agents.isError && agents.data === undefined;
  const connectionsFailed = wantConnections && (connections.isError || providers.isError);
  const agentsPending = wantAgents && agents.data === undefined && !agentsFailed;
  const connectionsPending =
    wantConnections && (connections.data === undefined || providers.data === undefined) && !connectionsFailed;
  const sourcesOn = Number(wantAgents) + Number(wantConnections);
  const sourcesFailed = Number(agentsFailed) + Number(connectionsFailed);
  const failed = [agents, providers, connections].find((q) => q.isError);
  const ready = !agentsPending && !connectionsPending;

  // Back from the provider: the heading takes focus once the page is there, and the banner says what happened.
  const returned = search.connected ?? search.connectPending ?? search.connectError;
  const focused = useRef(false);
  useEffect(() => {
    if (returned === undefined || !ready || focused.current) return;
    focused.current = true;
    document.querySelector<HTMLElement>('main h1')?.focus();
  }, [returned, ready]);
  const returnedName = providers.data?.find((p) => p.id === returned)?.displayName ?? returned;

  // How many people each working connection maps: one small read each, only for a viewer who may open the mappings.
  const working = (connections.data ?? []).filter((c) => c.health === 'working');
  const counts = useQueries({
    queries: canMapUsers
      ? working.map((c) => ({
          ...userMappingsQuery(org, projectId, c.id, { page: 1, pageSize: 1 }),
          retry: false,
        }))
      : [],
  });
  const mappingCounts: Record<string, number> = {};
  working.forEach((c, i) => {
    const total = counts[i]?.data?.total;
    if (total !== undefined) mappingCounts[c.id] = total;
  });

  // Only a Webhook side leaves a hook at the provider that Disconnect cannot remove.
  // The read starts with the page, so the Disconnect dialog finds it settled; the dialog waits for it otherwise.
  const health = useQuery({ ...projectsQueries.connection(org, projectId), enabled: canManage });
  const webhookCheck: 'checking' | 'failed' | undefined =
    health.data !== undefined ? undefined : health.isError ? 'failed' : 'checking';

  // A refusal (403) or another project's address (404) is the route's no-access or not-found page, not a state of this one.
  if (failed?.error instanceof ApiError && (failed.error.status === 403 || failed.error.status === 404)) {
    throw failed.error;
  }

  let state: ProjectConnectionsProps['state'];
  if (sourcesFailed > 0 && sourcesFailed === sourcesOn) state = 'error';
  else state = ready ? 'ready' : 'loading';
  const listFailed: ProjectConnectionsProps['failed'] = !ready
    ? undefined
    : agentsFailed
      ? 'agents'
      : connectionsFailed
        ? 'connections'
        : undefined;

  // Which pane the address asks for. Only a viewer who may connect gets one, and only for a plugin or connection that
  // exists here (a reconnect needs its plugin installed); anything else shows the plain list.
  let paneTarget: PaneTarget | null = null;
  const addable = enabledConnectors && providers.data?.filter((p) => enabledConnectors.has(p.id));
  if (canManage && providers.data !== undefined) {
    if (search.add !== undefined && search.add !== 'new') {
      const provider = (addable ?? providers.data).find((p) => p.id === search.add);
      if (provider) paneTarget = { mode: 'add', provider };
    } else if (search.add === undefined && search.reconnect !== undefined && connections.data !== undefined) {
      const connection = connections.data.find((c) => c.id === search.reconnect);
      const provider = providers.data.find((p) => p.id === connection?.provider);
      if (connection && provider) paneTarget = { mode: 'reconnect', provider, connection };
    }
  }
  // The plugin choices (Add connector, first step).
  const choicesOpen = search.add === 'new' && canAdd;
  // An agent plugin chosen in the choices, or an agent's own form: the same pane position, one at a time.
  const agentAdd =
    canAddAgent && search.add !== undefined && agentPlugins?.some((p) => p.id === search.add) ? search.add : undefined;

  // Another step is another form: what the last one failed with does not carry over.
  const paneKey =
    paneTarget && `${paneTarget.mode}-${paneTarget.provider?.id ?? 'choices'}-${paneTarget.connection?.id ?? ''}`;
  const [seenPane, setSeenPane] = useState(paneKey);
  if (paneKey !== seenPane) {
    setSeenPane(paneKey);
    setFieldErrors({});
    setFormError(null);
  }

  const remember = () => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  };
  // Opening pushes history (the browser Back closes the pane); moving between steps replaces it.
  // One pane at a time: the address names one of add, edit and reconnect, and the last opened wins.
  const goTo = (to: { add?: string; edit?: string; reconnect?: string }, replace: boolean) =>
    void navigate({
      search: (prev) => ({ ...prev, add: to.add, edit: to.edit, reconnect: to.reconnect }),
      replace,
    });
  const toggle = (kind: ProjectPluginKind) => {
    const next = toggleKind(on, kind, readable);

    if (next.length === on.length && next.every((k) => on.includes(k))) return;
    // Every kind on is the plain address; the filter is pushed so that Back returns to the earlier one.
    void navigate({
      search: (prev) => ({ ...prev, kind: next.length === readable.length ? undefined : next.join(',') }),
    });
  };
  const close = () => {
    setFieldErrors({});
    setFormError(null);
    goTo({}, true);
    opener.current?.focus();
  };
  const failure = (e: unknown) => {
    const fields = fieldErrorsFromProblem(e);
    setFieldErrors(fields);
    setFormError(Object.keys(fields).length > 0 ? null : { requestId: requestIdOf(e), kind: connectFailureOf(e) });
  };
  const connected = (provider: ProviderDto) => {
    close();
    toast.show({ tone: 'ok', title: `Connected ${provider.displayName}.` });
  };

  // Agents: the form (`?add=<agent plugin>` or `?edit=<agent id>`) and the row menu. A viewer without `agent:read` opens
  // no form from the address, so no agent data is read for them.
  const tester = useAgentTester(org, projectId);
  const closeAgentPane = () => goTo({}, true);
  const rowActions = useAgentRowActions(org, projectId, tester, {
    onRemoved: (id) => {
      if (search.edit === id) closeAgentPane();
    },
  });
  const editId = canReadAgents ? search.edit : undefined;
  const editRead = useQuery({ ...deskQueries.allAgents(org, projectId), enabled: editId !== undefined });
  const editedAgent = editRead.data?.items.find((a) => a.id === editId);
  // An id that is not in the list (never was) opens nothing; one that was and is gone (another admin deleted it) says so.
  const [seenEdit, setSeenEdit] = useState<string>();
  if (editedAgent !== undefined && seenEdit !== editId) setSeenEdit(editId);
  const editOpen =
    editId !== undefined && (editRead.data === undefined || editedAgent !== undefined || seenEdit === editId);
  // An agent whose plugin is off opens read-only: it cannot be edited into a choice that is turned off.
  const editedIsOff =
    enabledAgentIds !== undefined && editedAgent !== undefined && !enabledAgentIds.has(editedAgent.provider);
  const { pane: agentPane, busy: agentBusy } = useAgentPane({
    org,
    projectId,
    add: agentAdd,
    edit: editOpen ? editId : undefined,
    mayUpdate: mayUpdateAgents && !editedIsOff,
    maySecret: mayUpdateSecrets,
    tester,
    plugins: agentPlugins,
    onClose: closeAgentPane,
    onBack: () => goTo({ add: 'new' }, true),
    onOpenAgent: (id) => goTo({ edit: id }, true),
  });
  // Focus: an edit form takes it on open, and it goes back to the control that opened the pane. Escape closes the pane
  // unless a save runs or a dialog is on top.
  const agentOpen = agentPane !== undefined;
  const agentMode = agentPane?.mode;
  const wasAgentOpen = useRef(false);
  useEffect(() => {
    if (agentOpen && !wasAgentOpen.current && agentMode !== 'add') {
      document.querySelector<HTMLElement>('aside[aria-labelledby] input:not([disabled])')?.focus();
    }
    if (!agentOpen && wasAgentOpen.current && opener.current?.isConnected) opener.current.focus();
    wasAgentOpen.current = agentOpen;
  }, [agentOpen, agentMode]);
  const onPaneKey = useRef<(e: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    onPaneKey.current = (e) => {
      if (!(agentOpen || choicesOpen) || agentBusy || rowActions.deleteDialog) return;
      // A modal on top (a guide, the menu drawer below 1024px) takes the key: Escape closes it and the pane keeps what
      // was typed.
      if (e.key !== 'Escape' || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      closeAgentPane();
      if (!agentOpen) opener.current?.focus();
    };
  });
  // Added once: added again on a later render it would run after an open dialog's own listener, and React commits that
  // dialog's close between the two, so this one would no longer see it and would close the pane as well.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => onPaneKey.current(e);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const waitingFor = useRef<ProviderDto | null>(null);
  const waitingConnect = useWaitingConnect({
    org,
    projectId,
    onConnected: () => {
      startConnect.reset();
      if (waitingFor.current) connected(waitingFor.current);
    },
    onFailed: (e) => {
      startConnect.reset();
      failure(e);
    },
  });
  const stopWaiting = () => {
    waitingConnect.stop();
    startConnect.reset();
  };
  // Leaving the pane (Back in the browser, another plugin) ends the wait, so nothing connects behind the person's back.
  const leavePane = useRef(stopWaiting);
  useEffect(() => {
    leavePane.current = stopWaiting;
  });
  useEffect(() => () => leavePane.current(), [paneKey]);
  const saving =
    connectForm.isPending ||
    updateCredential.isPending ||
    startConnect.isPending ||
    // Without a request the browser is leaving for the provider.
    (startConnect.isSuccess && startConnect.data.requestId === undefined) ||
    waitingConnect.busy;

  const submit = (method: string, fields: Record<string, string>) => {
    if (paneTarget === null || paneTarget.provider === null || saving) return;
    const { provider, connection } = paneTarget;
    const body = { method, fields };
    const errors = connectFieldErrors(provider, body);
    setFormError(null);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;
    if (connection) {
      updateCredential.mutate(
        { connectionId: connection.id, body },
        { onSuccess: () => connected(provider), onError: failure },
      );
    } else {
      connectForm.mutate({ provider: provider.id, body }, { onSuccess: () => connected(provider), onError: failure });
    }
  };

  const redirect = ({ method, setup }: ConnectStart) => {
    if (paneTarget === null || paneTarget.provider === null || saving) return;
    const { provider, connection } = paneTarget;
    setFormError(null);
    setFieldErrors({});
    startConnect.mutate(
      {
        provider: provider.id,
        method,
        ...(Object.keys(setup).length > 0 && { setup }),
        ...(connection && { connectionId: connection.id }),
      },
      {
        onSuccess: ({ url, requestId }) => {
          if (requestId === undefined) return;
          waitingFor.current = provider;
          waitingConnect.start({ requestId, url });
        },
        onError: failure,
      },
    );
  };

  const leave = () => {
    if (leaving === null || disconnect.isPending) return;
    const row = leaving;
    const name = providers.data?.find((p) => p.id === row.provider)?.displayName ?? row.provider;
    setRefusal(null);
    disconnect.mutate(
      { connectionId: row.id },
      {
        onSuccess: () => {
          setLeaving(null);
          toast.show({ tone: 'ok', title: `Disconnected ${name}.` });
        },
        onError: (e) => {
          const runs = runsInProgressOf(e);
          if (runs !== undefined) setRefusal({ runsInProgress: runs });
          else {
            setLeaving(null);
            toast.show(toastFromError(e));
          }
        },
      },
    );
  };

  const writingWebhook = saveWebhook.isPending || createWebhook.isPending || removeWebhook.isPending;
  const resetWebhook = () => {
    saveWebhook.reset();
    createWebhook.reset();
    removeWebhook.reset();
    setAlreadyDeleted(false);
  };
  const closeWebhook = () => {
    if (writingWebhook) return;
    resetWebhook();
    setConfiguring(null);
  };
  const createManagedWebhook = () => {
    if (configuring === null || writingWebhook) return;
    removeWebhook.reset();
    setAlreadyDeleted(false);
    createWebhook.mutate(
      { connectionId: configuring.id },
      { onSuccess: () => toast.show({ tone: 'ok', title: 'Webhook created.' }) },
    );
  };
  const removeManagedWebhook = (webhookId: string) => {
    if (writingWebhook) return;
    const current = webhookConfig.data?.managed?.webhooks.find((w) => w.id === webhookId)?.current === true;
    createWebhook.reset();
    setAlreadyDeleted(false);
    removeWebhook.mutate(
      { webhookId },
      {
        onSuccess: () =>
          toast.show({
            tone: 'ok',
            title:
              current && health.data?.mode !== 'none'
                ? 'Webhook removed. The board is on Polling.'
                : 'Webhook removed.',
          }),
        // Gone at the provider already: no error and no success toast; the status is read again on settle.
        onError: (e) => setAlreadyDeleted(e instanceof ApiError && e.status === 404),
      },
    );
  };
  const saveWebhookSecret = (secret: string) => {
    if (configuring === null || writingWebhook) return;
    const row = configuring;
    const name = providers.data?.find((p) => p.id === row.provider)?.displayName ?? row.provider;
    saveWebhook.mutate(
      { connectionId: row.id, secret },
      {
        onSuccess: () => {
          setConfiguring(null);
          saveWebhook.reset();
          toast.show({ tone: 'ok', title: `Webhook configured for ${name}.` });
        },
      },
    );
  };
  const configuringProvider =
    configuring === null ? undefined : providers.data?.find((p) => p.id === configuring.provider);
  const managedSetup = configuringProvider?.webhookSetup?.managed;

  // A reconnect opens on the saved method's fields; with none saved (or one the plugin dropped) on the first method.
  const savedMethod = paneTarget?.connection?.method?.id;
  const initialMethod =
    paneTarget?.connection === undefined || paneTarget.provider === null
      ? undefined
      : paneTarget.provider.connect.some((m) => m.id === savedMethod)
        ? savedMethod
        : paneTarget.provider.connect[0]?.id;

  const connectPane: ConnectPaneProps | undefined =
    paneTarget === null
      ? undefined
      : {
          mode: paneTarget.mode,
          providers: (paneTarget.mode === 'add' ? addable : undefined) ?? providers.data ?? [],
          provider: paneTarget.provider,
          onPick: (id) => goTo({ add: id }, true),
          ...(paneTarget.mode === 'add' && { onBack: () => goTo({ add: 'new' }, true) }),
          ...(paneTarget.connection && { connectionId: paneTarget.connection.id }),
          saving,
          fieldErrors,
          formError,
          onSubmit: submit,
          onStart: redirect,
          onClose: () => {
            stopWaiting();
            close();
          },
          ...(waitingConnect.waiting && { waiting: waitingConnect.waiting }),
          onChooseAccount: waitingConnect.choose,
          onStopWaiting: stopWaiting,
          ...(formError !== null && { error: formError.kind }),
          ...(initialMethod !== undefined && { initialMethod }),
          // New credentials remove a managed webhook: say so while this connection has one (BR-36).
          ...(paneTarget.connection?.webhook.configured === true &&
            paneTarget.provider?.webhookSetup?.managed !== undefined && {
              webhookConfigured: true,
              boardHasNoTrigger: health.data?.mode === 'none',
            }),
        };

  // One pane at a time: the plugin choices, an agent's form or a connector's form. The last one opened is the one in
  // the address; if the address names several, the choices come first, then the agent form.
  let pane: ConnectorsPane | undefined;
  if (choicesOpen) {
    pane = {
      kind: 'picker',
      onClose: () => {
        goTo({}, true);
        opener.current?.focus();
      },
      picker: {
        state: plugins.data !== undefined ? 'ready' : plugins.isError ? 'error' : 'loading',
        agents: plugins.data?.agents ?? [],
        connectors: plugins.data?.connectors ?? [],
        canAddAgent,
        canAddConnector: canManage,
        onChange: (choice) => goTo({ add: choice.id }, true),
        onRetry: () => void plugins.refetch(),
      },
    };
  } else if (agentPane !== undefined) {
    pane = {
      kind: 'agent',
      content: <AgentPane key={`${agentPane.mode}-${agentPane.agent?.id ?? 'new'}`} {...agentPane} />,
    };
  } else if (connectPane !== undefined) {
    pane = { kind: 'connect', props: connectPane };
  }

  const base = `/o/${encodeURIComponent(org)}/p/${encodeURIComponent(projectId)}`;
  const connectionsHref = `${base}/desk/connections`;
  const leavingProvider = leaving === null ? undefined : providers.data?.find((p) => p.id === leaving.provider);

  return (
    <>
      {returned !== undefined && ready && (
        <ReturnBanner
          outcome={
            search.connected !== undefined ? 'connected' : search.connectPending !== undefined ? 'pending' : 'failed'
          }
          name={returnedName ?? returned}
          requestId={search.requestId}
          backHref={connectionsHref}
        />
      )}
      <ProjectConnections
        banner={warning && <SetupWarningBanner warning={warning} />}
        state={state}
        agents={agentRows}
        providers={providers.data ?? []}
        connections={connections.data ?? []}
        kinds={new Set(on)}
        onToggleKind={toggle}
        failed={listFailed}
        canAdd={canAdd}
        canManageAgents={mayUpdateAgents}
        canManageConnections={canManage}
        canMapUsers={canMapUsers}
        requestId={requestIdOf(failed?.error) ?? undefined}
        mappingCounts={mappingCounts}
        disabledProviders={
          enabledConnectors &&
          new Set((connections.data ?? []).filter((c) => !enabledConnectors.has(c.provider)).map((c) => c.provider))
        }
        unavailableAgentIds={unavailableAgentIds}
        testingAgentId={tester.testingId}
        onEditAgent={(row: AgentRowView) => {
          remember();
          goTo({ edit: row.id }, false);
        }}
        onTestAgent={rowActions.actions.onTest}
        onSetDefaultAgent={rowActions.actions.onSetDefault}
        onDeleteAgent={rowActions.actions.onDelete}
        onRetry={() => {
          if (providers.isError) void providers.refetch();
          if (connections.isError) void connections.refetch();
          if (agents.isError) void agents.refetch();
        }}
        onAdd={() => {
          remember();
          goTo({ add: 'new' }, false);
        }}
        onReconnect={(id) => {
          remember();
          goTo({ reconnect: id }, false);
        }}
        onConfigureWebhook={(id) => {
          const connection = connections.data?.find((c) => c.id === id);
          if (!connection) return;
          resetWebhook();
          setConfiguring(connection);
        }}
        onDisconnect={(id) => {
          const connection = connections.data?.find((c) => c.id === id);
          if (!connection) return;
          setRefusal(null);
          // The failed state says to close and try again: opening the dialog reads the webhook mode again.
          if (health.isError) void health.refetch();
          setLeaving(connection);
        }}
        providerUsersHref={(id) => `${connectionsHref}/${encodeURIComponent(id)}/people`}
        navigate={(href) => router.history.push(href)}
        pane={pane}
      >
        {rowActions.deleteDialog && <DeleteAgentDialog {...rowActions.deleteDialog} />}
        {configuring !== null && (
          <WebhookConfigDialog
            open
            provider={configuringProvider?.displayName ?? configuring.provider}
            config={webhookConfig.data}
            loading={webhookConfig.isPending}
            loadError={webhookConfig.isError}
            saving={saveWebhook.isPending}
            saveError={saveWebhook.isError}
            onSave={saveWebhookSecret}
            onClose={closeWebhook}
            onRetry={() => void webhookConfig.refetch()}
            now={now}
            // The provider's own data picks the managed flow, never its id.
            {...(managedSetup !== undefined && {
              onCreate: createManagedWebhook,
              onRemove: removeManagedWebhook,
              boardHasNoTrigger: health.data?.mode === 'none',
              creating: createWebhook.isPending,
              removing: removeWebhook.isPending,
              alreadyDeleted,
              removeError: removeWebhook.isError && !alreadyDeleted,
              ...(createWebhook.isError && { createError: createWebhookFailureOf(createWebhook.error) }),
              boardHref: projectPaths(org, projectId).sources,
              ...(managedSetup.messages !== undefined && { messages: managedSetup.messages }),
            })}
          />
        )}
        {leaving !== null && (
          <DisconnectDialog
            open
            mode="disconnect"
            provider={leavingProvider?.displayName ?? leaving.provider}
            serves={leaving.usedBy}
            webhookNote={
              (leaving.usedBy.board && health.data?.mode === 'webhook') ||
              (leaving.usedBy.code && health.data?.code?.mode === 'webhook')
            }
            {...(leavingProvider?.webhookSetup?.managed !== undefined && { managedWebhook: true })}
            {...(webhookCheck !== undefined && { webhookCheck })}
            busy={disconnect.isPending}
            {...(refusal !== null && {
              refusal: { runsInProgress: refusal.runsInProgress, runsHref: `${base}/runs` },
            })}
            onConfirm={leave}
            onCancel={() => {
              if (!disconnect.isPending) setLeaving(null);
            }}
          />
        )}
      </ProjectConnections>
    </>
  );
}

function ReturnBanner({
  outcome,
  name,
  requestId,
  backHref,
}: {
  outcome: 'connected' | 'pending' | 'failed';
  name: string;
  requestId: string | undefined;
  backHref: string;
}) {
  if (outcome === 'pending') {
    return (
      <Banner tone="late" icon={<Icon name="info" size={16} />} live="polite" title={`${name} waits for an approval`}>
        An owner of the {name} account has to approve the request. If the tab where you started is still waiting, leave
        it open: it connects by itself. Otherwise connect {name} again here once they have.
      </Banner>
    );
  }
  return outcome === 'failed' ? (
    <Banner
      tone="err"
      icon={<Icon name="warning" size={16} />}
      live="assertive"
      title={`${name} was not connected`}
      actions={
        <Button size="sm" href={backHref}>
          Back to Connections
        </Button>
      }
    >
      The install was cancelled or {name} refused it. Nothing was changed. If another tab is still waiting for {name},
      go back to the details there and continue again.
      {requestId !== undefined && <> Request ID: {requestId}</>}
    </Banner>
  ) : (
    <Banner tone="ok" icon={<Icon name="check" size={16} />} live="polite" title={`Connected ${name}.`} />
  );
}
