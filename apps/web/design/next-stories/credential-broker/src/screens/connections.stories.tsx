import { isValidElement, type ReactElement, type ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import type { ProjectConnectionItemDto, ProviderDto } from '@agentdesk/contracts';
import { agentRowViews } from '../mocks';
import { agentPluginDtos } from '../mocks/dto/plugins';
import { AgentPane } from '../components/AgentPane';
import { toModelList } from '@/components/ModelPicker';
import {
  agentKindViews,
  agentKindViewsSignInRefused,
  agentPaneAgents,
  agentRowViewsSignInRefused,
  providerPickerOptions,
} from '../mocks';
import { agentModelsFixtures } from '@/mocks/dto/agentModels';
import { PLUGIN_KINDS, type PluginKind } from '../components/ProjectPluginList';
import { AppShell } from '../components';
import type { ConnectPaneProps } from '../components/ConnectPane';
import { DisconnectDialog, type DisconnectDialogProps } from '@/components/DisconnectDialog';
import { WebhookConfigDialog, type WebhookConfigDialogProps } from '@/components/WebhookConfigDialog';
import { connectionShowcase, projectConnectionItems } from '../mocks/dto/connections';
import {
  gitlabIssuedSecret,
  githubTokenOnly,
  providerFixtures,
  runsRefusedMethods,
  trelloManaged,
} from '../mocks/dto/providers';
import type { ProjectPluginPickerProps } from '@/components/ProjectPluginPicker';
import { ProjectConnections, type ConnectorsPane, type ProjectConnectionsProps } from './ProjectConnections';
import { ProviderReturn } from '@/screens/ProviderReturn';
import { ProjectShellFrame } from '@/screens/projectShellFrame';
import { viewport } from '@/screens/viewports';

const noop = () => undefined;
const REQUEST_ID = 'req_01JD7Q3M8V2K';
const RUNS_HREF = '/o/harbor-labs/p/invoicer-api/runs';

const meta = {
  title: 'Next/credential-broker/Screens/Connections',
  parameters: { layout: 'fullscreen' },
  globals: viewport(1440, 900),
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const { githubBoth, githubRepositoryOnly, githubNotUsed, jiraBoardOnly, trelloUnavailable } = projectConnectionItems;
const jiraNeedsReconnect: ProjectConnectionItemDto = {
  ...connectionShowcase.jiraNeedsReconnect,
  usedBy: { code: false, board: true },
};
const pick = (id: string): ProviderDto => {
  const found = providerFixtures.find((p) => p.id === id);
  if (!found) throw new Error(`no provider fixture ${id}`);
  return found;
};
const github = pick('github');
const jira = pick('jira');
const plugins = ['github', 'gitlab', 'jira', 'trello'].map(pick);
const pluginsWithoutTrello = plugins.filter((p) => p.id !== 'trello');

/** The project's shell, as the Connections route draws it. */
function Frame({ height = 900, children }: { height?: number; children: ReactNode }) {
  return (
    <ProjectShellFrame page={null} height={height} crumbs={[{ label: 'Connections' }]}>
      {children}
    </ProjectShellFrame>
  );
}

const allKinds = new Set<PluginKind>(PLUGIN_KINDS);
const agents = agentRowViews.slice(0, 2);
const kindsOf = (...k: PluginKind[]) => new Set<PluginKind>(k);

/** The layer over the page is a dialog (an element), a pane beside the list, or the connect pane's props. */
const page = (
  over: Partial<ProjectConnectionsProps> = {},
  layer?: ReactElement | ConnectorsPane | ConnectPaneProps,
) => (
  <Frame>
    <ProjectConnections
      state="ready"
      agents={agents}
      providers={plugins}
      connections={[githubRepositoryOnly, jiraBoardOnly]}
      kinds={allKinds}
      onToggleKind={noop}
      canAdd
      canManageAgents
      canManageConnections
      canMapUsers
      onAdd={noop}
      onEditAgent={noop}
      onTestAgent={noop}
      onSetDefaultAgent={noop}
      onDeleteAgent={noop}
      onReconnect={noop}
      onDisconnect={noop}
      providerUsersHref={(id) => `/o/harbor-labs/p/invoicer-api/desk/connections/${id}/people`}
      onRetry={noop}
      {...(layer !== undefined &&
        !isValidElement(layer) && { pane: 'kind' in layer ? layer : { kind: 'connect' as const, props: layer } })}
      {...over}
    >
      {isValidElement(layer) ? layer : undefined}
    </ProjectConnections>
  </Frame>
);

const pickerPane = (over: Partial<ProjectPluginPickerProps> = {}): ConnectorsPane => ({
  kind: 'picker',
  onClose: noop,
  picker: {
    state: 'ready',
    agents: agentPluginDtos,
    connectors: plugins,
    canAddAgent: true,
    canAddConnector: true,
    onChange: noop,
    onRetry: noop,
    ...over,
  },
});

const agentProviders = [
  ...providerPickerOptions.runnable.map((o) => ({ kind: o.kind, label: o.label, logo: o.logo, available: true })),
  ...providerPickerOptions.comingSoon.map((o) => ({ kind: o.id, label: o.label, logo: o.logo, available: false })),
];
/** The agent form of the picked agent plugin, or of a row (Edit): AgentPane inside the pane slot, as the route does. */
const agentPane = (mode: 'add' | 'edit' = 'add'): ConnectorsPane => ({
  kind: 'agent',
  content: (
    <AgentPane
      mode={mode}
      {...(mode === 'add' && { preselectedProvider: 'claude', onBack: noop })}
      kinds={agentKindViews}
      providers={agentProviders}
      {...(mode === 'edit' && agentPaneAgents[0] !== undefined && { agent: agentPaneAgents[0] })}
      modelList={toModelList(
        {
          status: 'success',
          data: { source: 'builtin', reason: 'no_credential', models: agentModelsFixtures.unreachable.models },
        },
        null,
      )}
      onClose={noop}
    />
  ),
});

/** The pane's props: Add on the chosen plugin by default; `provider: null` is the plugin choices. */
const connectDialog = (over: Partial<ConnectPaneProps> = {}): ConnectPaneProps => ({
  mode: 'add',
  providers: plugins,
  provider: jira,
  onPick: noop,
  onBack: noop,
  saving: false,
  fieldErrors: {},
  formError: null,
  onSubmit: noop,
  onStart: noop,
  onClose: noop,
  ...over,
});
const appDialog = (over: Partial<ConnectPaneProps> = {}) =>
  connectDialog({ provider: github, initialMethod: 'app', ...over });
/** Reconnect: the pane opens on the saved method's fields, with no Back. */
const reconnectPane = (over: Partial<ConnectPaneProps> = {}) =>
  connectDialog({ mode: 'reconnect', onBack: undefined, ...over });
const appTyped = { appId: '1234567', slug: 'harbor-labs-desk' };
const jiraTyped = { site: 'https://harbor-labs.atlassian.net', email: 'kim.hale@harborlabs.dev' };
const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\n';

const disconnect = (over: Partial<DisconnectDialogProps> = {}) => (
  <DisconnectDialog
    open
    mode="disconnect"
    provider="GitHub"
    serves={{ code: true, board: true }}
    webhookNote={false}
    busy={false}
    onConfirm={noop}
    onCancel={noop}
    {...over}
  />
);

export const ProjectConnectionsPage: Story = {
  name: 'Connections: one list of agents, repositories and boards, Add connector',
  render: () => page(),
};
export const ProjectConnectionsLoading: Story = {
  name: 'Connections, loading',
  render: () => page({ state: 'loading' }),
};
export const ProjectConnectionsEmpty: Story = {
  name: 'Connections, none yet',
  render: () => page({ agents: [], connections: [] }),
};
export const ProjectConnectionsError: Story = {
  name: 'Connections, failed to load',
  render: () => page({ state: 'error', requestId: REQUEST_ID }),
};
export const ProjectConnectionsFilterAgent: Story = {
  name: 'Connections, filter: Agent only',
  render: () => page({ kinds: kindsOf('agent') }),
};
export const ProjectConnectionsFilterAgentAndBoard: Story = {
  name: 'Connections, filter: Agent and Board together (combined rows)',
  render: () =>
    page({ kinds: kindsOf('agent', 'board'), connections: [githubRepositoryOnly, githubBoth, jiraBoardOnly] }),
};
export const ProjectConnectionsFilterRepository: Story = {
  name: 'Connections, filter: Repository only',
  render: () => page({ kinds: kindsOf('repo'), connections: [jiraBoardOnly, githubBoth, githubRepositoryOnly] }),
};
export const ProjectConnectionsFilterBoard: Story = {
  name: 'Connections, filter: Board only (a repository-and-board connection stays)',
  render: () => page({ kinds: kindsOf('board'), connections: [githubBoth, jiraBoardOnly] }),
};
export const ProjectConnectionsEmptyAfterFilter: Story = {
  name: 'Connections, filter: Agent with no agents yet',
  render: () => page({ agents: [], kinds: kindsOf('agent') }),
};
export const ProjectConnectionsAgentsFailed: Story = {
  name: 'Connections, agents failed to load: the connections still show, with Retry',
  render: () => page({ agents: undefined, failed: 'agents', requestId: REQUEST_ID }),
};
export const ProjectConnectionsConnectionsFailed: Story = {
  name: 'Connections, repositories and boards failed to load: the agents still show, with Retry',
  render: () => page({ connections: [], failed: 'connections', requestId: REQUEST_ID }),
};
export const ProjectConnectionsNeedsReconnect: Story = {
  name: 'Connections, one needs reconnect',
  render: () => page({ connections: [githubRepositoryOnly, jiraNeedsReconnect] }),
};

const trelloManagedNeedsReconnect: ProjectConnectionItemDto = {
  ...connectionShowcase.trelloUnavailable,
  provider: trelloManaged.id,
  health: 'needs_reconnect',
  usedBy: { code: false, board: true },
};

export const ProjectConnectionsManagedNeedsReconnect: Story = {
  name: 'Connections, a managed provider needs reconnect',
  render: () =>
    page({ providers: [...plugins, trelloManaged], connections: [githubRepositoryOnly, trelloManagedNeedsReconnect] }),
};

export const ProjectConnectionsManagedProvider: Story = {
  name: 'Connections, a managed provider connected',
  render: () =>
    page({
      providers: [...plugins, trelloManaged],
      connections: [
        githubRepositoryOnly,
        {
          ...trelloManagedNeedsReconnect,
          health: 'working',
          webhook: { available: true, configured: false, configuredAt: null },
        },
      ],
    }),
};
export const ProjectConnectionsAgentUnavailable: Story = {
  name: 'Connections, an agent plugin turned off: Unavailable, View only',
  render: () => page({ unavailableAgentIds: new Set(agents.slice(0, 1).map((a) => a.id)) }),
};
export const ProjectConnectionsUnavailable: Story = {
  name: 'Connections, plugin removed: Unavailable, initials in the tile',
  render: () => page({ connections: [githubRepositoryOnly, trelloUnavailable], providers: pluginsWithoutTrello }),
};
export const ProjectConnectionsNotUsed: Story = {
  name: 'Connections, a plugin the project does not use yet',
  render: () => page({ connections: [githubNotUsed, jiraBoardOnly] }),
};
export const ProjectConnectionsRowMenu: Story = {
  name: 'Connections, row menu: Reconnect, Provider users, Disconnect',
  render: () => page({ connections: [githubBoth, jiraBoardOnly], openMenuConnectionId: githubBoth.id }),
};
export const ProjectConnectionsConnectMethod: Story = {
  name: 'Add connection, GitHub: choose how',
  render: () => page({}, connectDialog({ provider: github })),
};
export const ProjectConnectionsConnectFields: Story = {
  name: 'Connect GitHub, the App fields the plugin declares',
  render: () => page({}, appDialog()),
};
export const ProjectConnectionsConnectFilePicked: Story = {
  name: 'Connect GitHub, private key picked: only the file name shows',
  render: () => page({}, appDialog({ initialFields: appTyped })),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.upload(
      canvas.getByLabelText('Private key'),
      new File([pem], 'harbor-labs-desk.private-key.pem', { type: 'text/plain' }),
    );
    await expect(await canvas.findByText('harbor-labs-desk.private-key.pem')).toBeInTheDocument();
  },
};
export const ProjectConnectionsConnectFieldErrors: Story = {
  name: 'Connect GitHub, field errors in the plugin words',
  render: () =>
    page(
      {},
      appDialog({
        fieldErrors: {
          appId: 'Enter the numeric App ID.',
          slug: 'Enter the App slug.',
          privateKey: 'Choose the private key file (.pem) for this App.',
        },
      }),
    ),
};
export const ProjectConnectionsConnectKeyMismatch: Story = {
  name: 'Connect GitHub, the key does not match: the file is cleared, App ID and slug stay',
  render: () =>
    page({}, appDialog({ initialFields: appTyped, fieldErrors: { slug: 'This slug does not match the App ID.' } })),
};
export const ProjectConnectionsConnectRedirecting: Story = {
  name: 'Connect GitHub, on the way to GitHub',
  render: () => page({}, appDialog({ initialFields: appTyped, saving: true })),
};
export const ProjectConnectionsConnectFormError: Story = {
  name: 'Connect Jira, failed: the text stays, the secret is cleared',
  render: () => page({}, connectDialog({ formError: { requestId: REQUEST_ID }, initialFields: jiraTyped })),
};
export const ProjectConnectionsReconnectFields: Story = {
  name: 'Reconnect GitHub, the same fields, non-secret fields empty',
  render: () => page({}, reconnectPane({ provider: github, initialMethod: 'app' })),
};
export const ProjectConnectionsReturnError: Story = {
  name: 'Back from the provider, not finished: Back to Connections',
  decorators: [
    (S) => (
      <AppShell height={900} topBar={null}>
        <S />
      </AppShell>
    ),
  ],
  render: () => (
    <ProviderReturn
      state={{ kind: 'failed', requestId: REQUEST_ID }}
      what="connection"
      restartHref="/o/harbor-labs/p/invoicer-api/desk/connections"
      restartLabel="Back to Connections"
    />
  ),
};
export const ProjectConnectionsDisconnect: Story = {
  name: 'Disconnect, the plugin serves the repository and the board',
  render: () => page({ connections: [githubBoth, jiraBoardOnly] }, disconnect()),
};
export const ProjectConnectionsDisconnectRepository: Story = {
  name: 'Disconnect, the plugin serves the repository',
  render: () => page({}, disconnect({ serves: { code: true, board: false } })),
};
export const ProjectConnectionsDisconnectBoard: Story = {
  name: 'Disconnect, the plugin serves the board',
  render: () => page({}, disconnect({ provider: 'Jira', serves: { code: false, board: true } })),
};
export const ProjectConnectionsDisconnectNotUsed: Story = {
  name: 'Disconnect, the plugin is not used',
  render: () =>
    page({ connections: [githubNotUsed, jiraBoardOnly] }, disconnect({ serves: { code: false, board: false } })),
};
export const ProjectConnectionsDisconnecting: Story = {
  name: 'Disconnecting: the dialog is busy',
  render: () => page({}, disconnect({ busy: true })),
};
export const ProjectConnectionsDisconnectRefused: Story = {
  name: 'Disconnect refused: runs are in progress',
  render: () => page({}, disconnect({ refusal: { runsInProgress: 3, runsHref: RUNS_HREF } })),
};
const phonePage = (pane?: ConnectorsPane) => (
  <div style={{ width: 390, height: 844 }}>
    <ProjectShellFrame page={null} height={844} crumbs={[{ label: 'Connections' }]}>
      <ProjectConnections
        state="ready"
        agents={agents}
        providers={plugins}
        connections={[githubRepositoryOnly, jiraNeedsReconnect]}
        kinds={allKinds}
        onToggleKind={noop}
        canAdd
        canManageAgents
        canManageConnections
        canMapUsers
        onAdd={noop}
        onEditAgent={noop}
        onTestAgent={noop}
        onSetDefaultAgent={noop}
        onDeleteAgent={noop}
        onReconnect={noop}
        onDisconnect={noop}
        providerUsersHref={(id) => `/o/harbor-labs/p/invoicer-api/desk/connections/${id}/people`}
        onRetry={noop}
        pane={pane}
      />
    </ProjectShellFrame>
  </div>
);
export const ProjectConnectionsPhone: Story = {
  name: 'Phone: connectors as cards, filter bar above the rows',
  globals: viewport(390, 844),
  render: () => phonePage(),
};
export const ProjectConnectionsPhonePane: Story = {
  name: 'Phone: the Add connector pane replaces the list',
  globals: viewport(390, 844),
  render: () => phonePage(pickerPane()),
};
export const ProjectConnectionsAddPicker: Story = {
  name: 'Add connector, every enabled plugin of every type, no login plugin',
  render: () => page({}, pickerPane()),
};
export const ProjectConnectionsAddPickerLoading: Story = {
  name: 'Add connector, plugins loading',
  render: () => page({}, pickerPane({ state: 'loading' })),
};
export const ProjectConnectionsAddPickerError: Story = {
  name: 'Add connector, plugins failed to load',
  render: () => page({}, pickerPane({ state: 'error' })),
};
export const ProjectConnectionsAddPickerNone: Story = {
  name: 'Add connector, no plugin enabled',
  render: () => page({}, pickerPane({ agents: [], connectors: [] })),
};
export const ProjectConnectionsAddPickerConnectorsOnly: Story = {
  name: 'Add connector, a member who may connect repositories and boards only',
  render: () => page({ agents: undefined, canManageAgents: false }, pickerPane({ canAddAgent: false })),
};
export const ProjectConnectionsAddAgentForm: Story = {
  name: 'Add connector, an agent plugin picked: the agent form with the provider preselected',
  render: () => page({}, agentPane('add')),
};
export const ProjectConnectionsEditAgentForm: Story = {
  name: 'Agent row, Edit: the same form, one pane at a time',
  render: () => page({}, agentPane('edit')),
};
export const ProjectConnectionsLogos: Story = {
  name: 'Connections, plugins with their real logos',
  render: () =>
    page({
      providers: plugins,
      connections: [githubRepositoryOnly, jiraBoardOnly, projectConnectionItems.gitlabBotWorking],
    }),
};
export const ProjectConnectionsReadOnly: Story = {
  name: 'Connections, a member without agent:read: connections only, no Agent chip, no Add connector, no row actions',
  render: () =>
    page({ agents: undefined, canAdd: false, canManageAgents: false, canManageConnections: false, canMapUsers: false }),
};
export const ProjectConnectionsEmptyReadOnly: Story = {
  name: 'Connections, none yet, a member: no Add connector',
  render: () =>
    page({ agents: undefined, connections: [], canAdd: false, canManageAgents: false, canManageConnections: false }),
};

const gitlab = pick('gitlab');
const { gitlabBotWorking, gitlabPersonalWorking, gitlabNeedsReconnect } = projectConnectionItems;
const gitlabDialog = (over: Partial<ConnectPaneProps> = {}) => connectDialog({ provider: gitlab, ...over });
/** The one message a method shows under its token field, as the plugin declares it. */
const tokenMessage = (methodId: 'bot' | 'pat'): string => {
  const method = gitlab.connect.find((m) => m.id === methodId);
  const message = method?.kind === 'form' ? method.fields[0]?.messages?.invalid : undefined;
  if (message === undefined) throw new Error(`no token message for ${methodId}`);
  return message;
};

export const ProjectConnectionsGitLabMethod: Story = {
  name: 'Connect GitLab, choose how',
  render: () => page({}, gitlabDialog()),
};
export const ProjectConnectionsGitLabBotFields: Story = {
  name: 'Connect GitLab, bot account fields',
  render: () => page({}, gitlabDialog({ initialMethod: 'bot' })),
};
export const ProjectConnectionsGitLabPersonalFields: Story = {
  name: 'Connect GitLab, personal access token fields',
  render: () => page({}, gitlabDialog({ initialMethod: 'pat' })),
};
export const ProjectConnectionsGitLabBotError: Story = {
  name: 'Connect GitLab, bot token refused',
  render: () => page({}, gitlabDialog({ initialMethod: 'bot', fieldErrors: { token: tokenMessage('bot') } })),
};
export const ProjectConnectionsGitLabPersonalError: Story = {
  name: 'Connect GitLab, personal access token refused',
  render: () => page({}, gitlabDialog({ initialMethod: 'pat', fieldErrors: { token: tokenMessage('pat') } })),
};
export const ProjectConnectionsGitLabSaving: Story = {
  name: 'Connect GitLab, connecting',
  render: () => page({}, gitlabDialog({ initialMethod: 'bot', saving: true })),
};
export const ProjectConnectionsGitLabUnavailable: Story = {
  name: 'Connect GitLab, GitLab did not answer',
  render: () => page({}, gitlabDialog({ initialMethod: 'bot', error: 'unavailable' })),
};
export const ProjectConnectionsGitLabOtherAccount: Story = {
  name: 'Reconnect GitLab, the token is of another account',
  render: () =>
    page(
      { connections: [gitlabNeedsReconnect] },
      gitlabDialog({
        mode: 'reconnect',
        onBack: undefined,
        initialMethod: 'bot',
        formError: { requestId: REQUEST_ID },
      }),
    ),
};
export const ProjectConnectionsGitLabConnected: Story = {
  name: 'Connections, GitLab bot and personal connected',
  render: () => page({ connections: [gitlabBotWorking, gitlabPersonalWorking], onConfigureWebhook: noop }),
};
export const ProjectConnectionsGitLabNeedsReconnect: Story = {
  name: 'Connections, GitLab needs reconnect',
  render: () => page({ connections: [gitlabNeedsReconnect], onConfigureWebhook: noop }),
};

const gitlabWebhookUrl = `https://agentdesk.example.test/webhooks/gitlab/harbor-labs/${gitlabBotWorking.id}`;
const gitlabWebhook = (over: Partial<WebhookConfigDialogProps> = {}) => {
  const setup = gitlab.webhookSetup;
  if (!setup) throw new Error('the GitLab fixture declares no webhook setup');
  return (
    <WebhookConfigDialog
      open
      provider={gitlab.displayName}
      config={{
        url: gitlabWebhookUrl,
        values: [{ label: 'Webhook URL', value: gitlabWebhookUrl }, ...setup.values],
        steps: setup.steps,
        usesSecret: setup.usesSecret,
        issuedSecret: gitlabIssuedSecret,
        configured: false,
        configuredAt: null,
        lastEventAt: null,
      }}
      loading={false}
      loadError={false}
      saving={false}
      saveError={false}
      onSave={noop}
      onClose={noop}
      onRetry={noop}
      {...over}
    />
  );
};
const webhookPage = (over: Partial<WebhookConfigDialogProps> = {}) =>
  page({ connections: [gitlabBotWorking], onConfigureWebhook: noop }, gitlabWebhook(over));

export const ProjectConnectionsGitLabWebhook: Story = {
  name: 'Configure webhook, GitLab signing token and steps',
  render: () => webhookPage(),
};
export const ProjectConnectionsGitLabWebhookLoading: Story = {
  name: 'Configure webhook, GitLab, loading',
  render: () => webhookPage({ config: undefined, loading: true }),
};
export const ProjectConnectionsGitLabWebhookError: Story = {
  name: 'Configure webhook, GitLab, failed to load',
  render: () => webhookPage({ config: undefined, loadError: true }),
};

const jiraUnavailable: ProjectConnectionItemDto = { ...jiraBoardOnly, health: 'unavailable' };
const jiraWebhookUrl = `https://agentdesk.example.test/webhooks/jira/harbor-labs/${jiraBoardOnly.id}`;
const jiraWebhook = (over: Partial<WebhookConfigDialogProps> = {}) => {
  const setup = jira.webhookSetup;
  if (!setup) throw new Error('the Jira fixture declares no webhook setup');
  return (
    <WebhookConfigDialog
      open
      provider={jira.displayName}
      config={{
        url: jiraWebhookUrl,
        values: [{ label: 'Webhook URL', value: jiraWebhookUrl }, ...setup.values],
        steps: setup.steps,
        usesSecret: setup.usesSecret,
        configured: false,
        configuredAt: null,
        lastEventAt: null,
      }}
      loading={false}
      loadError={false}
      saving={false}
      saveError={false}
      onSave={noop}
      onClose={noop}
      onRetry={noop}
      {...over}
    />
  );
};

export const ProjectConnectionsJiraWorking: Story = {
  name: 'Connections, Jira working, Configure webhook in the row menu',
  render: () =>
    page({ connections: [jiraBoardOnly], onConfigureWebhook: noop, openMenuConnectionId: jiraBoardOnly.id }),
};
export const ProjectConnectionsJiraUnavailable: Story = {
  name: 'Connections, Jira unavailable: did not answer, will check again',
  render: () => page({ connections: [jiraUnavailable], onConfigureWebhook: noop }),
};
export const ProjectConnectionsJiraNeedsReconnect: Story = {
  name: 'Connections, Jira needs reconnect',
  render: () => page({ connections: [jiraNeedsReconnect], onConfigureWebhook: noop }),
};
export const ProjectConnectionsJiraConnectHelp: Story = {
  name: 'Connect Jira, help on each field and the API token link',
  render: () => page({}, connectDialog()),
};
export const ProjectConnectionsJiraConnectRefusedField: Story = {
  name: 'Connect Jira, refused: message on the API token field',
  render: () =>
    page(
      {},
      connectDialog({
        initialFields: jiraTyped,
        refusedField: 'apiToken',
        fieldErrors: { apiToken: 'Jira refused the email or token. Check both; Jira does not say which one is wrong.' },
      }),
    ),
};
export const ProjectConnectionsJiraConnectRefusedBanner: Story = {
  name: 'Connect Jira, 403 or lockout: banner for the whole form',
  render: () => page({}, connectDialog({ initialFields: jiraTyped, error: 'refused', formError: { requestId: null } })),
};
export const ProjectConnectionsJiraConnectUnreachable: Story = {
  name: 'Connect Jira, did not answer',
  render: () =>
    page({}, connectDialog({ initialFields: jiraTyped, error: 'unavailable', formError: { requestId: REQUEST_ID } })),
};
export const ProjectConnectionsJiraWebhook: Story = {
  name: 'Configure webhook, Jira: URL, event, JQL hint, secret',
  render: () => page({ connections: [jiraBoardOnly], onConfigureWebhook: noop }, jiraWebhook()),
};
export const ProjectConnectionsJiraWebhookLoading: Story = {
  name: 'Configure webhook, Jira, loading',
  render: () =>
    page({ connections: [jiraBoardOnly], onConfigureWebhook: noop }, jiraWebhook({ config: undefined, loading: true })),
};
export const ProjectConnectionsJiraWebhookError: Story = {
  name: 'Configure webhook, Jira, failed to load',
  render: () =>
    page(
      { connections: [jiraBoardOnly], onConfigureWebhook: noop },
      jiraWebhook({ config: undefined, loadError: true }),
    ),
};

// Credential broker: a production deployment whose runs can't use personal tokens or agent sign-in files.
const codexAgent = agentPaneAgents.find((a) => a.name === 'Codex');
if (!codexAgent) throw new Error('no agent fixture named Codex');
const refusedAgents = agentRowViewsSignInRefused.filter((a) => a.name === 'Codex' || a.name === 'Claude - Personal');

/** F10, F11: a GitLab connection made with a personal token and a Codex agent with a sign-in file: "Runs can't use this". */
export const ProjectConnectionsRunsRefused: Story = {
  name: "Connections, runs can't use a personal token or a sign-in file",
  render: () =>
    page({
      agents: refusedAgents,
      connections: [gitlabPersonalWorking, jiraBoardOnly],
      runsRefusedConnectionIds: new Set([gitlabPersonalWorking.id]),
    }),
};
/** F10: Add GitHub: the personal access token method disabled with the reason, the App picked. */
export const ProjectConnectionsConnectMethodRefused: Story = {
  name: 'Connections, connect: personal token method refused',
  render: () => page({}, connectDialog({ provider: github, refusedMethods: runsRefusedMethods })),
};
/** F10: the plugin's only method is refused: the method step anyway, with the reason, Continue disabled. */
export const ProjectConnectionsConnectOnlyMethodRefused: Story = {
  name: 'Connections, connect: the only method refused',
  render: () => page({}, connectDialog({ provider: githubTokenOnly, refusedMethods: runsRefusedMethods })),
};
/** F10: Reconnect a personal-token connection: the method step, the saved method disabled, Bot account picked. */
export const ProjectConnectionsReconnectRefusedMethod: Story = {
  name: 'Connections, reconnect: the saved personal token method refused',
  render: () =>
    page(
      {
        connections: [gitlabPersonalWorking, jiraBoardOnly],
        runsRefusedConnectionIds: new Set([gitlabPersonalWorking.id]),
      },
      reconnectPane({
        provider: gitlab,
        connectionId: gitlabPersonalWorking.id,
        initialMethod: 'pat',
        refusedMethods: runsRefusedMethods,
      }),
    ),
};
const refusedAgentPane = (mode: 'add' | 'edit'): ConnectorsPane => ({
  kind: 'agent',
  content: (
    <AgentPane
      mode={mode}
      {...(mode === 'add' ? { preselectedProvider: 'codex', onBack: noop } : { agent: codexAgent })}
      kinds={agentKindViewsSignInRefused}
      providers={agentProviders}
      modelList={toModelList(
        {
          status: 'success',
          data: { source: 'builtin', reason: 'no_credential', models: agentModelsFixtures.unreachable.models },
        },
        null,
      )}
      onClose={noop}
    />
  ),
});
/** F11: Add Codex: the sign-in file is a disabled Authentication option with the reason. */
export const ProjectConnectionsAgentSignInRefused: Story = {
  name: 'Connections, add agent: sign-in file refused',
  render: () => page({ agents: refusedAgents }, refusedAgentPane('add')),
};
/** F11: a saved Codex agent with a sign-in file: the saved credential and the row say "Runs can't use this". */
export const ProjectConnectionsAgentSavedRefused: Story = {
  name: "Connections, edit agent: saved sign-in file runs can't use",
  render: () => page({ agents: refusedAgents }, refusedAgentPane('edit')),
};
